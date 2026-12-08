import { applyImmutable, type Op } from '@earendil-works/chord/delta';
import type { ConversationView, Cursor, EntryRecord, Page } from '@earendil-works/pi-durable';
import { parseEventStream } from './sse.ts';
import type {
	AgentReply,
	DeliveredMessageInput,
	DispatchReceipt,
	DispatchRequest,
	EntriesRequest,
	RequestOptions,
} from './types.ts';

/** Static headers or a function that resolves headers for each request. */
export type RequestHeaders =
	Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);

export interface CreateFlueClientOptions {
	/**
	 * URL of one agent instance: wherever the application mounts the agent's
	 * routes plus the instance id (`https://host/agents/triage/123`). A
	 * relative URL resolves against the browser origin.
	 */
	url: string;
	/** Custom HTTP implementation; defaults to the global `fetch`. */
	fetch?: typeof fetch;
	/** Headers merged into each request. */
	headers?: RequestHeaders;
	/** Bearer token sent as `Authorization`. */
	token?: string;
}

/** A client for one agent instance. */
export interface FlueClient {
	/**
	 * The resolved instance URL, without a trailing slash. On an `init()`
	 * client, an opaque `flue-internal://<Agent>/<id>` identifier instead,
	 * never fetched.
	 */
	readonly url: string;
	/** The instance id: the URL's last path segment. */
	readonly id: string;
	/**
	 * Deliver a message; resolves once the instance admitted it, without
	 * waiting for the reply. Takes the message alone, or the dispatch request
	 * carrying it with `initialData` and a `requestId`. Aborting `signal`
	 * cancels the request.
	 */
	dispatch(
		request: DeliveredMessageInput | DispatchRequest,
		options?: RequestOptions,
	): Promise<DispatchReceipt>;
	/**
	 * The submission's reply, waiting for it to settle whatever its `status`.
	 * Takes a dispatch receipt or the bare (numeric) submission id. Settlement is
	 * durable: a submission that settled long ago resolves at once.
	 * Aborting `signal` stops only this read; the submission keeps running.
	 */
	read(target: DispatchReceipt | number, options?: RequestOptions): Promise<AgentReply>;
	/**
	 * Pi's `abortSubmission`: withdraw one submission that is still queued. It
	 * does not stop a running response; `abort()` does.
	 */
	abortSubmission(
		target: DispatchReceipt | number,
		options?: RequestOptions,
	): Promise<'aborted' | 'already_placed' | 'settled'>;
	/** Abort the running work and queued deliveries; `aborted` is `false` when there was none. */
	abort(options?: RequestOptions): Promise<{ aborted: boolean }>;
	/** The conversation's current Pi `ConversationView`. */
	view(options?: RequestOptions): Promise<ConversationView>;
	/**
	 * Pi's `Conversation.watch()` over HTTP: the conversation's view, then the
	 * view after each commit, re-attaching when the connection drops.
	 * Iteration ends when `signal` aborts.
	 */
	watch(options?: RequestOptions): AsyncIterable<ConversationView>;
	/**
	 * Pi's `Conversation.entries()` over HTTP: one page of the conversation's
	 * entries. Pass a page's `next` back as `cursor` to continue.
	 */
	entries(request?: EntriesRequest, options?: RequestOptions): Promise<Page<EntryRecord, Cursor>>;
}

/** A failed request: the response status and the runtime's error envelope. */
export class FlueApiError extends Error {
	readonly status: number;
	/** The parsed response body, or its text when it was not JSON. */
	readonly body: unknown;
	/** The envelope's machine-readable error type (`agent_instance_not_found`, ...). */
	readonly type: string | undefined;
	/** Server-side log correlation ref, when the runtime logged the failure. */
	readonly ref: string | undefined;

	constructor(status: number, body: unknown, headerRef?: string) {
		const envelope = envelopeOf(body);
		const ref = envelope?.ref ?? headerRef;
		super(
			envelope?.message
				? `${envelope.message}${ref ? ` (ref ${ref})` : ''}`
				: `Request failed with status ${status}`,
		);
		this.name = 'FlueApiError';
		this.status = status;
		this.body = body;
		this.type = envelope?.type;
		this.ref = ref;
	}
}

/**
 * Version of the instance HTTP surface, sent and checked as the
 * `flue-protocol` header. It changes only with a breaking wire change.
 */
export const FLUE_PROTOCOL_VERSION = 1;

/**
 * A response from a server speaking a different version of the HTTP
 * protocol than this client. Upgrade `@flue/sdk` and the server's Flue
 * together.
 */
export class FlueProtocolError extends Error {
	/** The protocol version this client speaks. */
	readonly expected: number;
	/** The response's `flue-protocol` header. */
	readonly received: string;

	constructor(received: string) {
		super(
			`The server speaks Flue protocol version ${received}, but this client speaks version ${FLUE_PROTOCOL_VERSION}. Upgrade @flue/sdk and the server together.`,
		);
		this.name = 'FlueProtocolError';
		this.expected = FLUE_PROTOCOL_VERSION;
		this.received = received;
	}
}

const WAIT_SECONDS = 30;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;

export function createFlueClient(options: CreateFlueClientOptions): FlueClient {
	const url = resolveUrl(options.url).replace(/\/+$/, '');
	// The global fetch must be called with `globalThis` as its receiver.
	const fetchImpl = options.fetch ?? fetch.bind(globalThis);

	async function request(
		path: string,
		init: { method?: string; body?: unknown; accept?: string; signal?: AbortSignal },
	): Promise<Response> {
		const headers: Record<string, string> = {
			accept: init.accept ?? 'application/json',
			...(typeof options.headers === 'function' ? await options.headers() : options.headers),
			'flue-protocol': String(FLUE_PROTOCOL_VERSION),
		};
		if (options.token) headers.authorization = `Bearer ${options.token}`;
		if (init.body !== undefined) headers['content-type'] = 'application/json';
		const response = await fetchImpl(`${url}${path}`, {
			method: init.method ?? 'GET',
			headers,
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
			signal: init.signal,
		});
		// Responses the application answers before the agent router (auth
		// middleware, a proxy) carry no version and pass through.
		const version = response.headers.get('flue-protocol');
		if (version !== null && version !== String(FLUE_PROTOCOL_VERSION)) {
			await response.body?.cancel().catch(() => {});
			throw new FlueProtocolError(version);
		}
		return response;
	}

	async function json<T>(
		path: string,
		init: { method?: string; body?: unknown; signal?: AbortSignal },
	): Promise<T> {
		const response = await request(path, init);
		if (!response.ok) throw await apiError(response);
		return (await response.json()) as T;
	}

	return {
		url,
		id: instanceId(url),
		dispatch(input, requestOptions = {}) {
			return json<DispatchReceipt>('', {
				method: 'POST',
				body: dispatchRequest(input),
				signal: requestOptions.signal,
			});
		},
		async read(target, requestOptions = {}) {
			const path = `/submissions/${submissionIdOf(target, 'read')}?wait=${WAIT_SECONDS}`;
			// The server holds one request for at most `WAIT_SECONDS`; a pending
			// reply (202) is waited for again.
			for (;;) {
				const response = await request(path, { signal: requestOptions.signal });
				if (!response.ok) throw await apiError(response);
				if (response.status !== 202) return (await response.json()) as AgentReply;
				await response.body?.cancel().catch(() => {});
			}
		},
		async abortSubmission(target, requestOptions = {}) {
			const { result } = await json<{ result: 'aborted' | 'already_placed' | 'settled' }>(
				`/submissions/${submissionIdOf(target, 'abortSubmission')}/abort`,
				{ method: 'POST', signal: requestOptions.signal },
			);
			return result;
		},
		abort(requestOptions = {}) {
			return json<{ aborted: boolean }>('/abort', {
				method: 'POST',
				signal: requestOptions.signal,
			});
		},
		view(requestOptions = {}) {
			return json<ConversationView>('', { signal: requestOptions.signal });
		},
		entries(entriesRequest = {}, requestOptions = {}) {
			const params = new URLSearchParams();
			const { cursor, ...bounds } = entriesRequest;
			for (const [name, value] of Object.entries(bounds)) {
				if (value !== undefined) params.set(name, String(value));
			}
			if (cursor !== undefined) params.set('cursor', JSON.stringify(cursor));
			const search = params.toString();
			return json<Page<EntryRecord, Cursor>>(search === '' ? '/entries' : `/entries?${search}`, {
				signal: requestOptions.signal,
			});
		},
		async *watch(requestOptions = {}) {
			const signal = requestOptions.signal;
			let delay = RECONNECT_MIN_MS;
			for (;;) {
				let response: Response;
				try {
					response = await request('', { accept: 'text/event-stream', signal });
				} catch (error) {
					// An abort ends iteration, a network failure re-attaches; anything else is the caller's.
					if (signal?.aborted) return;
					if (!isNetworkError(error)) throw error;
					await sleep(delay, signal);
					delay = Math.min(delay * 2, RECONNECT_MAX_MS);
					continue;
				}
				if (isUnavailable(response.status)) {
					// A restarting server or its proxy: re-attach like a network failure.
					await response.body?.cancel().catch(() => {});
					await sleep(delay, signal);
					delay = Math.min(delay * 2, RECONNECT_MAX_MS);
					continue;
				}
				if (!response.ok) throw await apiError(response);
				if (!response.body) throw new Error('[flue] event stream response has no body');
				try {
					let view: ConversationView | undefined;
					for await (const frame of parseEventStream(response.body)) {
						if (frame.event === 'view') {
							delay = RECONNECT_MIN_MS;
							view = JSON.parse(frame.data) as ConversationView;
							yield view;
						} else if (frame.event === 'ops' && view !== undefined) {
							view = applyImmutable(view, JSON.parse(frame.data) as Op[]);
							yield view;
						}
					}
				} catch (error) {
					if (signal?.aborted) return;
					if (!isNetworkError(error)) throw error;
				}
				// The stream ended or dropped: re-attach for the current view.
				if (signal?.aborted) return;
				await sleep(delay, signal);
				if (signal?.aborted) return;
				delay = Math.min(delay * 2, RECONNECT_MAX_MS);
			}
		},
	};
}

/** A dispatch request carries its message under `message`; a message alone does not. */
function dispatchRequest(input: DeliveredMessageInput | DispatchRequest): DispatchRequest {
	return typeof input === 'object' && input !== null && 'message' in input
		? input
		: { message: input };
}

function submissionIdOf(target: DispatchReceipt | number, method: string): number {
	const submissionId = typeof target === 'number' ? target : target?.submissionId;
	if (typeof submissionId !== 'number' || !Number.isSafeInteger(submissionId) || submissionId < 1) {
		throw new Error(
			`[flue] ${method}() takes a dispatch receipt or a positive integer submission id.`,
		);
	}
	return submissionId;
}

function instanceId(url: string): string {
	const segment = new URL(url).pathname.split('/').pop() ?? '';
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

function resolveUrl(url: string): string {
	try {
		return new URL(url).href;
	} catch {
		const base = globalThis.location?.href;
		if (base === undefined) {
			throw new Error(`[flue] createFlueClient needs an absolute url outside a browser: ${url}`);
		}
		return new URL(url, base).href;
	}
}

async function apiError(response: Response): Promise<FlueApiError> {
	const text = await response.text();
	let body: unknown = text;
	try {
		body = JSON.parse(text);
	} catch {
		// Not JSON; keep the text.
	}
	return new FlueApiError(
		response.status,
		body,
		response.headers.get('flue-error-ref') ?? undefined,
	);
}

function envelopeOf(body: unknown): { type?: string; message?: string; ref?: string } | undefined {
	if (!body || typeof body !== 'object' || !('error' in body)) return undefined;
	const error = (body as { error?: unknown }).error;
	if (!error || typeof error !== 'object') return undefined;
	const { type, message, ref } = error as Record<string, unknown>;
	return {
		...(typeof type === 'string' ? { type } : {}),
		...(typeof message === 'string' ? { message } : {}),
		...(typeof ref === 'string' ? { ref } : {}),
	};
}

/** A gateway or unavailable status: the server is restarting or overloaded, not refusing. */
function isUnavailable(status: number): boolean {
	return status === 502 || status === 503 || status === 504;
}

/** `fetch` and body reads report network failures as `TypeError`s. */
function isNetworkError(error: unknown): boolean {
	return error instanceof TypeError;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		function onAbort() {
			clearTimeout(timer);
			resolve();
		}
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}
