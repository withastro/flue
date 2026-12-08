/**
 * One agent instance's HTTP surface, served by whatever hosts the instance
 * (the Node process, or the instance's Durable Object). Paths are relative
 * to the instance URL (`<mount>/<id>`):
 *
 * - `POST /` — deliver a message; 202 with the dispatch receipt
 * - `GET /` — `text/event-stream`: Pi's `Conversation.watch()`, the
 *   conversation's `ConversationView` as a `view` event first, then one `ops`
 *   event of Chord operations per commit; otherwise the view as JSON
 * - `GET /entries` — Pi's `Conversation.entries()`: one page of the
 *   conversation's entries, `{ items, next? }`, bounded by
 *   `minEntryId`/`maxEntryId` and continued by `cursor`
 * - `GET /submissions/:id` — the settled reply, or 202 with Pi's live
 *   status (`queued` or `placed`) while pending;
 *   `?wait=<seconds>` holds the request up to 30 s for settlement
 * - `POST /submissions/:id/abort` — Pi's `abortSubmission`: withdraw a
 *   still-queued input; `{ result }`
 * - `POST /abort` — abort the running work and queued deliveries
 *
 * Every response carries the `flue-protocol` header. The request's own
 * `flue-protocol` header is ignored: a client that sends one checks the
 * response's, and clients that send none (curl, older SDKs) stay served.
 *
 * The file also holds the process's configured runtime, through which
 * transports reach instances, the instance id helpers, and the in-process
 * clients `init()` and `dispatch()` return and use.
 */

import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { isBase, type Op } from '@earendil-works/chord/delta';
import type { JsonValue } from '@earendil-works/chord/json';
import {
	type ConversationView,
	type Cursor,
	type EntryId,
	type EntryQuery,
	StorageRequestError,
	type SubmissionId,
} from '@earendil-works/pi-durable';
import {
	createFlueClient,
	type DispatchReceipt,
	type DispatchRequest,
	FLUE_PROTOCOL_VERSION,
	type FlueClient,
	type RequestOptions,
} from '@flue/sdk';
import { ulid } from 'ulidx';
import { parseDeliveredInput } from './entries.ts';
import {
	AgentInstanceNotFoundError,
	InvalidJsonError,
	InvalidRequestError,
	MethodNotAllowedError,
	PayloadTooLargeError,
	RouteNotFoundError,
	toHttpResponse,
	UnsupportedMediaTypeError,
} from './errors.ts';
import { type AgentSet, agentNameOf, registeredAgentName } from './identity.ts';
import type { FlueInstance } from './instance.ts';
import type { Agent } from './types.ts';
import { errorMessage, isRecord, settleOrAbort } from './util.ts';

/**
 * The synthetic origin of requests carried into an instance's surface;
 * never fetched.
 */
export const INSTANCE_ORIGIN = 'https://flue.instance';

const MAX_WAIT_SECONDS = 30;
/** Entries `GET /entries` returns without a `limit`, and the most it returns. */
const DEFAULT_ENTRY_LIMIT = 50;
const MAX_ENTRY_LIMIT = 200;
const HEARTBEAT_MS = 15_000;

/** How the handler reaches the instance: opened on demand, existence checked without creating it. */
interface InstanceHandle {
	id: string;
	open(): Promise<FlueInstance>;
	exists(): Promise<boolean>;
	/** Abort the instance's work, including a creating send in admission, without creating it. */
	abort(): Promise<boolean>;
}

/**
 * An SDK client for the instance `agentName`/`id` whose requests go straight
 * into its HTTP surface through `handle`, in process: no network hop, and
 * failures are the `FlueApiError`s an HTTP caller gets. Its URL is an
 * opaque `flue-internal://<agentName>/<id>` identifier, never fetched.
 */
export function inProcessClient(
	agentName: string,
	id: string,
	handle: (request: Request, tail: string) => Promise<Response>,
): FlueClient {
	const url = new URL(`flue-internal://${encodeURIComponent(agentName)}/${encodeURIComponent(id)}`)
		.href;
	return createFlueClient({
		url,
		fetch: async (input, requestInit) => {
			// The path below the instance URL, with its query.
			const rest = String(input).slice(url.length);
			const query = rest.indexOf('?');
			const tail = query === -1 ? rest : rest.slice(0, query);
			const signal = requestInit?.signal ?? undefined;
			signal?.throwIfAborted();
			const response = handle(new Request(`${INSTANCE_ORIGIN}${rest}`, requestInit), tail);
			// Reject with the signal's reason when it aborts first, as `fetch` does.
			return settleOrAbort(response, signal);
		},
	});
}

export async function handleInstanceRequest(
	target: InstanceHandle,
	request: Request,
	tail: string,
): Promise<Response> {
	const response = await route(target, request, tail);
	response.headers.set('flue-protocol', String(FLUE_PROTOCOL_VERSION));
	return response;
}

/**
 * Render an error a request to the instance failed with, before it reached
 * `handleInstanceRequest`, as that handler would.
 */
export function instanceErrorResponse(error: unknown, request: Request): Response {
	const response = toHttpResponse(error, { request });
	response.headers.set('flue-protocol', String(FLUE_PROTOCOL_VERSION));
	return response;
}

async function route(target: InstanceHandle, request: Request, tail: string): Promise<Response> {
	try {
		const segments = tail.split('/').filter((segment) => segment !== '');
		if (segments.length === 0) {
			if (request.method === 'POST') return await deliver(target, request);
			if (request.method === 'GET') return await observe(await existing(target), request);
			throw new MethodNotAllowedError({ method: request.method, allowed: ['GET', 'POST'] });
		}
		if (segments.length === 1 && segments[0] === 'entries') {
			if (request.method !== 'GET') {
				throw new MethodNotAllowedError({ method: request.method, allowed: ['GET'] });
			}
			return await entries(await existing(target), request);
		}
		if (segments.length === 1 && segments[0] === 'abort') {
			if (request.method !== 'POST') {
				throw new MethodNotAllowedError({ method: request.method, allowed: ['POST'] });
			}
			return Response.json({ aborted: await target.abort() });
		}
		if (segments.length === 2 && segments[0] === 'submissions') {
			if (request.method !== 'GET') {
				throw new MethodNotAllowedError({ method: request.method, allowed: ['GET'] });
			}
			return await submission(
				await existing(target),
				parseSubmissionId(segments[1] ?? ''),
				request,
			);
		}
		if (segments.length === 3 && segments[0] === 'submissions' && segments[2] === 'abort') {
			if (request.method !== 'POST') {
				throw new MethodNotAllowedError({ method: request.method, allowed: ['POST'] });
			}
			const instance = await existing(target);
			const result = await instance.abortSubmission(parseSubmissionId(segments[1] ?? ''));
			return Response.json({ result });
		}
		throw new RouteNotFoundError({ method: request.method, path: new URL(request.url).pathname });
	} catch (error) {
		return toHttpResponse(error, { request });
	}
}

/** The `:id` path segment: Pi's submission id, a positive integer. */
function parseSubmissionId(segment: string): SubmissionId {
	const id = /^[1-9]\d*$/.test(segment) ? Number(segment) : Number.NaN;
	if (!Number.isSafeInteger(id)) {
		throw new InvalidRequestError({ reason: `"${segment}" is not a submission id.` });
	}
	return id as SubmissionId;
}

async function existing(target: InstanceHandle): Promise<FlueInstance> {
	if (!(await target.exists())) throw new AgentInstanceNotFoundError({ id: target.id });
	return target.open();
}

async function deliver(target: InstanceHandle, request: Request): Promise<Response> {
	const { message, ...options } = parseDeliveredInput(await parseJsonBody(request));
	const instance = await target.open();
	const receipt = await instance.submit(message, options);
	return Response.json(receipt, { status: 202 });
}

async function submission(
	instance: FlueInstance,
	submissionId: SubmissionId,
	request: Request,
): Promise<Response> {
	const wait = Number(new URL(request.url).searchParams.get('wait') ?? 0);
	if (Number.isFinite(wait) && wait > 0) {
		const timeout = AbortSignal.timeout(Math.min(wait, MAX_WAIT_SECONDS) * 1000);
		try {
			return Response.json(
				await instance.read(submissionId, AbortSignal.any([timeout, request.signal])),
			);
		} catch (error) {
			// A lapsed wait, or a caller that stopped waiting, answers with the current state.
			if (!timeout.aborted && !request.signal.aborted) throw error;
		}
	}
	const current = await instance.peek(submissionId);
	const pending = current.status === 'queued' || current.status === 'placed';
	return Response.json(current, { status: pending ? 202 : 200 });
}

async function observe(instance: FlueInstance, request: Request): Promise<Response> {
	const accept = request.headers.get('accept') ?? '';
	if (!accept.includes('text/event-stream')) {
		const watch = await instance.root.watch(BACKGROUND_CONTEXT);
		const view = watch.value;
		await watch.stop();
		return Response.json(publicView(view));
	}
	const context = withAbortSignal(request.signal, BACKGROUND_CONTEXT);
	const watch = await instance.root.watch(context);
	const encoder = new TextEncoder();
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	/** Resolves the listener waiting for the client to read. */
	let drained: (() => void) | undefined;
	const drain = () => {
		drained?.();
		drained = undefined;
	};
	request.signal.addEventListener('abort', drain, { once: true });
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const send = (event: string, data: unknown) => {
				controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
			};
			send('view', publicView(watch.value));
			watch.start(async (call) => {
				// Pi's failures end the watch; it never sends a `failed` call.
				if (call.kind !== 'value') return;
				const { value: view, ops } = call;
				// An overflow replaces undelivered frames with the whole current view.
				if (isBase(ops)) send('view', publicView(view));
				else {
					const sent = publicOps(ops);
					if (sent.length > 0) send('ops', sent);
				}
				// Frames wait in the watch while the client is not reading, so a
				// client that falls far enough behind gets the current view instead.
				while ((controller.desiredSize ?? 1) <= 0 && !request.signal.aborted) {
					await new Promise<void>((resolve) => {
						drained = resolve;
					});
				}
			});
			heartbeat = setInterval(
				() => controller.enqueue(encoder.encode(': keepalive\n\n')),
				HEARTBEAT_MS,
			);
			void watch.closed.then(() => {
				clearInterval(heartbeat);
				drain();
				try {
					controller.close();
				} catch {
					// Already closed by the client.
				}
			});
		},
		pull() {
			drain();
		},
		async cancel() {
			clearInterval(heartbeat);
			drain();
			await watch.stop();
		},
	});
	return new Response(body, {
		headers: {
			'content-type': 'text/event-stream',
			'cache-control': 'no-cache',
			connection: 'keep-alive',
		},
	});
}

/**
 * One page of the root conversation's entries, through Pi's
 * `Conversation.entries()`: the query parameters are its `EntryQuery`,
 * `limit`, and `cursor`, and the body is its `Page` as Pi returns it.
 */
async function entries(instance: FlueInstance, request: Request): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const limit = params.has('limit')
		? integerParam(params, 'limit', 1, MAX_ENTRY_LIMIT)
		: DEFAULT_ENTRY_LIMIT;
	const order = params.get('order');
	if (order !== null && order !== 'ascending' && order !== 'descending') {
		throw new InvalidRequestError({ reason: '"order" must be "ascending" or "descending".' });
	}
	const query: Omit<EntryQuery, 'conversationId'> = {
		...(params.has('minEntryId')
			? { minEntryId: integerParam(params, 'minEntryId', 0) as EntryId }
			: {}),
		...(params.has('maxEntryId')
			? { maxEntryId: integerParam(params, 'maxEntryId', 0) as EntryId }
			: {}),
		...(order === null ? {} : { order }),
	};
	const cursor = params.has('cursor') ? cursorParam(params.get('cursor') ?? '') : undefined;
	const context = withAbortSignal(request.signal, BACKGROUND_CONTEXT);
	try {
		return Response.json(await instance.root.entries(query, limit, cursor, context));
	} catch (error) {
		// A cursor that is not one of this scan's, or a query its order contradicts.
		if (error instanceof StorageRequestError) {
			throw new InvalidRequestError({ reason: error.message });
		}
		throw error;
	}
}

/** The integer query parameter `name`, within `min` and `max`. */
function integerParam(params: URLSearchParams, name: string, min: number, max?: number): number {
	const text = params.get(name) ?? '';
	const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
		const range = max === undefined ? `at least ${min}` : `from ${min} to ${max}`;
		throw new InvalidRequestError({ reason: `"${name}" must be an integer ${range}.` });
	}
	return value;
}

/** The `cursor` query parameter: a page's `next`, as JSON. */
function cursorParam(text: string): Cursor {
	let cursor: unknown;
	try {
		cursor = JSON.parse(text);
	} catch {
		cursor = undefined;
	}
	if (!isRecord(cursor)) {
		throw new InvalidRequestError({ reason: '"cursor" must be a page\'s `next` cursor, as JSON.' });
	}
	return cursor as Cursor;
}

/**
 * The view without `pi.provider`, the provider session state that stays on
 * the server. Every other mounted document and entry goes out as Pi wrote it.
 */
function publicView(view: ConversationView): ConversationView {
	if (!('pi.provider' in view.docs)) return view;
	const { 'pi.provider': _, ...docs } = view.docs;
	return { ...view, docs };
}

/** A commit's operations without those under `docs['pi.provider']`. */
function publicOps(ops: readonly Op[]): Op[] {
	const sent: Op[] = [];
	for (const op of ops) {
		if (op[0] === 'r') continue;
		const path = op[1];
		if (path[0] === 'docs' && path[1] === 'pi.provider') continue;
		if (op[0] === 's' && op[1].length === 1 && op[1][0] === 'docs') {
			sent.push(['s', op[1], withoutProvider(op[2])]);
			continue;
		}
		sent.push(op);
	}
	return sent;
}

function withoutProvider(docs: JsonValue): JsonValue {
	if (!isRecord(docs)) return docs;
	const { 'pi.provider': _, ...rest } = docs;
	return rest;
}

/**
 * Byte cap on a delivery body: room for a message's whole attachment budget
 * (Pi's 4.5 MiB image limit, in base64) plus megabytes of text, well under
 * what an isolate can buffer and parse.
 */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Parse a request body as JSON. Returns `undefined` when the body is empty.
 *
 * Throws `PayloadTooLargeError` for a body over {@link MAX_BODY_BYTES}, by its
 * `Content-Length` or once that many bytes have been read,
 * `UnsupportedMediaTypeError` if a body is present without `application/json`
 * content-type, and `InvalidJsonError` if the body is unreadable or
 * unparseable.
 */
async function parseJsonBody(request: Request): Promise<unknown> {
	if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
		throw new PayloadTooLargeError({ limit: MAX_BODY_BYTES });
	}
	const text = await readBodyText(request);
	if (text.trim() === '') return undefined;

	const contentType = request.headers.get('content-type');
	if (!contentType?.toLowerCase().includes('application/json')) {
		throw new UnsupportedMediaTypeError({ received: contentType });
	}
	try {
		return JSON.parse(text);
	} catch (err) {
		throw new InvalidJsonError({ parseError: errorMessage(err) });
	}
}

/** The body as text, read until it ends or passes {@link MAX_BODY_BYTES}. */
async function readBodyText(request: Request): Promise<string> {
	if (request.body === null) return '';
	const reader = request.body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	let bytes = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return text + decoder.decode();
			bytes += value.byteLength;
			if (bytes > MAX_BODY_BYTES) {
				await reader.cancel().catch(() => {});
				throw new PayloadTooLargeError({ limit: MAX_BODY_BYTES });
			}
			text += decoder.decode(value, { stream: true });
		}
	} catch (err) {
		if (err instanceof PayloadTooLargeError) throw err;
		throw new InvalidJsonError({ parseError: errorMessage(err) });
	}
}

// ─── Configured runtime ─────────────────────────────────────────────────────

/** One HTTP interaction with an agent instance; `tail` is the path below the instance URL. */
interface InstanceRequest {
	agentName: string;
	id: string;
	request: Request;
	tail: string;
}

/**
 * The process's configured runtime: the application's agent set, and how
 * transports reach agent instances. Every one (the agent routers, `init()`,
 * `dispatch()`) goes through the instance's HTTP surface.
 */
export interface FlueRuntime {
	readonly agents: AgentSet;
	handle(target: InstanceRequest): Promise<Response>;
}

let runtimeConfig: FlueRuntime | undefined;

export function requireRuntime(api: string): FlueRuntime {
	if (!runtimeConfig) {
		throw new Error(
			`[flue] ${api}() was used before the Flue runtime was configured. ` +
				'Inside a Flue-built server this happens automatically; in a standalone ' +
				"script, call start() from '@flue/runtime/node' first.",
		);
	}
	return runtimeConfig;
}

/**
 * Not part of the public API — exposed via `@flue/runtime/internal` only
 * because the generated entry imports it from a stable bare specifier.
 */
export function configureFlueRuntime(cfg: FlueRuntime): void {
	runtimeConfig = cfg;
}

/** Leave the process with no configured runtime. */
export function clearFlueRuntime(): void {
	runtimeConfig = undefined;
}

export function getFlueRuntime(): FlueRuntime | undefined {
	return runtimeConfig;
}

/**
 * The name `agent` is addressed by: its registered name in the configured
 * runtime's agent set, else the name the function carries (before the
 * runtime is configured, or for a function the set does not hold).
 */
export function addressedAgentName(agent: unknown, api: string): string {
	return runtimeConfig?.agents.agentNameOf(agent) ?? agentNameOf(agent, api);
}

// ─── Instance ids ───────────────────────────────────────────────────────────

/** Whether `id` can name an agent instance: a string that is not empty after trimming. */
export function isInstanceId(id: unknown): id is string {
	return typeof id === 'string' && id.trim() !== '';
}

/** A fresh instance id, minted when `init()` is called without one. */
export function generateInstanceId(): string {
	return `instance_${ulid()}`;
}

// ─── init() and dispatch() ──────────────────────────────────────────────────

// `init()`: the `@flue/sdk` client for one agent instance, from inside the
// application.
//
// The client is an *address*, not a resource: `init()` creates nothing, and
// the instance itself is created on first contact exactly as it would be for
// any other delivery. It is the same client `createFlueClient()` returns,
// over an in-process transport: each request goes straight into the
// instance's HTTP surface through the configured
// runtime, with no network hop. Failures are the same `FlueApiError`s an
// HTTP caller sees.
//
// Like the top-level `dispatch()`, the client taps the process's one
// configured Flue runtime: it works inside a Flue server (a cron callback in
// app.ts), in a standalone script after `start()` from
// `@flue/runtime/node`, under `flue run`, and inside a deployed Cloudflare
// Worker, including Workflow steps. No in-memory state is load-bearing: if
// the process dies between `dispatch()` and `read()`, the submission
// survives exactly as the configured store persists it, and a later
// `read()` picks up where the lost await stopped.

export interface InitOptions {
	/** The instance id. Omitted, a fresh unique id is minted. */
	id?: string;
}

/**
 * The `FlueClient` for one agent instance, from inside the application. It
 * performs no I/O until a method is called, so `init()` at module scope is
 * safe.
 *
 * ```ts
 * const agent = init(Reporter, { id: `nightly-${date}` });
 * const receipt = await agent.dispatch({ message: 'Produce the nightly report.' });
 * const reply = await agent.read(receipt);
 * ```
 */
export function init(agent: Agent, options: InitOptions = {}): FlueClient {
	const agentName = addressedAgentName(agent, 'init');
	if (options.id !== undefined && !isInstanceId(options.id)) {
		throw new Error('[flue] init() requires a non-empty string instance id when one is given.');
	}
	return clientFor(agent, agentName, options.id ?? generateInstanceId(), 'init');
}

/**
 * The in-process client for instance `id` of `agent`. The runtime and the
 * agent's registration are checked per request, so a client created before
 * the runtime is configured works once it is; failures name `api`.
 */
function clientFor(agent: Agent, agentName: string, id: string, api: string): FlueClient {
	return inProcessClient(agentName, id, (request, tail) => {
		const runtime = requireRuntime(api);
		return runtime.handle({
			agentName: registeredAgentName(runtime.agents, agent, api),
			id,
			request,
			tail,
		});
	});
}

/**
 * Deliver one message to one agent instance, shorthand for
 * `init(agent, { id }).dispatch(request)`. Resolves with the receipt once the
 * instance admits the message, without waiting for the reply.
 */
export async function dispatch(
	agent: Agent,
	request: DispatchRequest & { id: string },
	options?: RequestOptions,
): Promise<DispatchReceipt> {
	const agentName = addressedAgentName(agent, 'dispatch');
	if (!request) throw new Error('[flue] dispatch(agent, request) requires a dispatch request.');
	const { id, ...rest } = request;
	if (!isInstanceId(id)) {
		throw new Error('[flue] dispatch() requires a non-empty instance id.');
	}
	return clientFor(agent, agentName, id, 'dispatch').dispatch(rest, options);
}
