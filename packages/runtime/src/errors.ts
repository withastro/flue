/**
 * Flue's error classes and the HTTP error renderer. When to use a structured
 * `FlueError` versus a plain `[flue]` `Error` is in AGENTS.md ("Errors").
 *
 * Every message has two audiences:
 *
 *   - `message`  One caller-safe sentence. Always on the wire.
 *   - `details`  Longer caller-safe prose about the request and how to fix
 *                it. Always on the wire, so it never names siblings, paths,
 *                framework internals, or source-level fixes.
 *   - `dev`      Developer guidance (alternatives, layout, source fixes).
 *                On the wire only in local development.
 *
 * Both `details` and `dev` are required; `''` means nothing to say for that
 * audience. When in doubt, put information in `dev`.
 *
 * Each class owns its snake_case `type` (and, for HTTP errors, its `status`),
 * and its constructor takes only the structured data it builds `message`,
 * `details`, and `dev` from, so call sites never write their own phrasing.
 */

import { ulid } from 'ulidx';
import type { ValidationIssue } from './types.ts';
import { errorMessage } from './util.ts';

// ─── Helpers ────────────────────────────────────────────────────────────────

// The `[flue]` message prefix marks a failure a developer should see: a plain
// `Error` thrown for authoring misuse or a broken invariant. An error thrown
// for the model to read (a tool call's failure text) has no prefix, and a
// `FlueError` carries its own `type` instead.

/**
 * Format a list of items for inclusion in error details. Empty lists render
 * as the supplied fallback (default `(none)`), so messages read naturally
 * regardless of whether anything is registered.
 */
function formatList<T>(items: readonly T[], fallback = '(none)'): string {
	if (items.length === 0) return fallback;
	return items.map((item) => `"${String(item)}"`).join(', ');
}

// ─── Base classes ───────────────────────────────────────────────────────────

interface FlueErrorOptions {
	/**
	 * Stable, machine-readable identifier (snake_case). Set once per subclass.
	 * Callers don't pass this — the subclass constructor does.
	 */
	type: string;
	/**
	 * One-sentence summary of what went wrong. Caller-safe — always rendered
	 * on the wire.
	 */
	message: string;
	/**
	 * Caller-audience longer-form explanation. Always rendered on the wire.
	 *
	 * Must be safe to expose to any HTTP client, including third-party or
	 * hostile callers. Do NOT include sibling enumeration, filesystem paths,
	 * framework-internal mechanics, or source-code fix instructions — those
	 * belong in `dev`.
	 *
	 * Required: pass `''` only when there's genuinely nothing more to say to
	 * the caller. The required-but-possibly-empty shape is intentional — it
	 * forces a deliberate decision rather than a thoughtless omission.
	 */
	details: string;
	/**
	 * Developer-audience longer-form explanation. Rendered on the wire ONLY
	 * when the generated runtime is configured for local development.
	 *
	 * Use this for everything that helps the developer running the service
	 * but shouldn't reach a public caller: available alternatives, filesystem
	 * paths, framework guidance, source-code fix instructions, configuration
	 * hints.
	 *
	 * Required: pass `''` only when there's genuinely nothing dev-specific
	 * to add (e.g. a malformed-JSON error has nothing to say to the dev that
	 * isn't already in `details`).
	 */
	dev: string;
	/**
	 * Optional structured machine-readable data. Use only when downstream
	 * tooling genuinely benefits — most errors should leave this unset.
	 */
	meta?: Record<string, unknown>;
	/**
	 * The underlying error, when wrapping. Logged server-side; never sent
	 * over the wire.
	 */
	cause?: unknown;
}

/**
 * Base class of Flue's typed errors. Narrow with `instanceof` on a subclass
 * or on the stable `type` field; message strings are not API.
 */
export class FlueError extends Error {
	readonly type: string;
	readonly details: string;
	readonly dev: string;
	readonly meta: Record<string, unknown> | undefined;
	override readonly cause: unknown;

	constructor(options: FlueErrorOptions) {
		super(options.message);
		this.name = 'FlueError';
		this.type = options.type;
		this.details = options.details;
		this.dev = options.dev;
		this.meta = options.meta;
		this.cause = options.cause;
	}
}

interface FlueHttpErrorOptions extends FlueErrorOptions {
	/** HTTP status code (4xx or 5xx). */
	status: number;
	/** Additional response headers (e.g. `Allow` for 405). */
	headers?: Record<string, string>;
}

/**
 * Base class for HTTP-layer errors. Adds `status` and optional `headers`.
 * Subclasses set these in the `super({...})` call so the call site doesn't
 * have to think about HTTP semantics.
 */
class FlueHttpError extends FlueError {
	readonly status: number;
	readonly headers: Record<string, string> | undefined;

	constructor(options: FlueHttpErrorOptions) {
		super(options);
		this.name = 'FlueHttpError';
		this.status = options.status;
		this.headers = options.headers;
	}
}

// ─── HTTP-layer error vocabulary ────────────────────────────────────────────

export class RuntimeUnavailableError extends FlueHttpError {
	constructor({ state, dev = '' }: { state: 'loading' | 'draining' | 'failed'; dev?: string }) {
		super({
			type: 'runtime_unavailable',
			message: 'The runtime is temporarily unavailable.',
			details: 'Retry the request shortly.',
			// Local dev servers pass the underlying load failure here, so the
			// requester sees WHY the runtime is unavailable, not just that it is.
			dev,
			status: 503,
			headers: { 'Retry-After': '1' },
			meta: { state },
		});
		this.name = 'RuntimeUnavailableError';
		this.state = state;
	}

	/** Why the runtime cannot serve the request. */
	readonly state: 'loading' | 'draining' | 'failed';
}

export class MethodNotAllowedError extends FlueHttpError {
	constructor({ method, allowed }: { method: string; allowed: readonly string[] }) {
		super({
			type: 'method_not_allowed',
			message: `HTTP method ${method} is not allowed on this endpoint.`,
			details: `This endpoint accepts ${formatList(allowed)} only.`,
			dev: '',
			status: 405,
			headers: { Allow: allowed.join(', ') },
		});
		this.name = 'MethodNotAllowedError';
	}
}

export class UnsupportedMediaTypeError extends FlueHttpError {
	constructor({ received }: { received: string | null }) {
		const detailLines: string[] = [];
		if (received) {
			detailLines.push(`Received Content-Type: "${received}".`);
		} else {
			detailLines.push(`No Content-Type header was sent.`);
		}
		detailLines.push(
			`Send the request body as JSON with the header "Content-Type: application/json", ` +
				`or omit the body entirely (and the Content-Type header) if the request doesn't have a payload.`,
		);
		super({
			type: 'unsupported_media_type',
			message: `Request body must be sent as application/json.`,
			details: detailLines.join('\n'),
			dev: '',
			status: 415,
		});
		this.name = 'UnsupportedMediaTypeError';
	}
}

export class InvalidJsonError extends FlueHttpError {
	constructor({ parseError }: { parseError: string }) {
		super({
			type: 'invalid_json',
			message: `Request body is not valid JSON.`,
			// `parseError` here describes the caller's own input (e.g. "Expected
			// property name at position 1") and is safe to expose. It's about
			// what the caller sent, not about server internals.
			details:
				`The JSON parser reported: ${parseError}\n` +
				`Verify the body is well-formed JSON, or omit the body entirely if the request doesn't have a payload.`,
			dev: '',
			status: 400,
		});
		this.name = 'InvalidJsonError';
	}
}

/**
 * A request body over the limit the endpoint reads, rejected before it is
 * buffered whole; or a delivery whose stored record would be over the
 * storage's limit on one record, rejected before anything is stored.
 */
export class PayloadTooLargeError extends FlueHttpError {
	constructor({ limit, details }: { limit: number; details?: string }) {
		super({
			type: 'payload_too_large',
			message: 'Request body is too large.',
			details: details ?? `The request body must be at most ${limit} bytes.`,
			dev: '',
			status: 413,
			meta: { limit },
		});
		this.name = 'PayloadTooLargeError';
		this.limit = limit;
	}

	/** The largest body, or stored record, in bytes, the endpoint takes. */
	readonly limit: number;
}

export class RouteNotFoundError extends FlueHttpError {
	constructor({ method, path }: { method: string; path: string }) {
		super({
			type: 'route_not_found',
			message: `No route matches ${method} ${path}.`,
			// Thrown for any unmatched path, so the guidance stays generic and
			// we do NOT enumerate registered routes.
			details: `Verify the request method and path are correct.`,
			dev: '',
			status: 404,
		});
		this.name = 'RouteNotFoundError';
	}
}

export class InvalidRequestError extends FlueHttpError {
	constructor({ reason }: { reason: string }) {
		super({
			type: 'invalid_request',
			message: `Request is malformed.`,
			// `reason` is provided by the caller's own input (URL shape,
			// segment validation, etc.) and is caller-safe by construction.
			details: reason,
			dev: '',
			status: 400,
		});
		this.name = 'InvalidRequestError';
	}
}

/**
 * A read addressed to an instance that does not exist: no message has been
 * admitted at this id, so there is nothing to read.
 */
export class AgentInstanceNotFoundError extends FlueHttpError {
	constructor({ id }: { id: string }) {
		super({
			type: 'agent_instance_not_found',
			message: `Agent instance "${id}" was not found.`,
			details:
				'No instance with this id exists. The id may be wrong, or no message has been sent to it yet.',
			dev: '',
			status: 404,
		});
		this.name = 'AgentInstanceNotFoundError';
	}
}

/** A submission id that names no submission on this instance. */
export class SubmissionNotFoundError extends FlueHttpError {
	constructor({ submissionId }: { submissionId: number }) {
		super({
			type: 'submission_not_found',
			message: `Submission "${submissionId}" was not found.`,
			details: 'No submission with this id exists on this agent instance.',
			dev: '',
			status: 404,
			meta: { submissionId },
		});
		this.name = 'SubmissionNotFoundError';
		this.submissionId = submissionId;
	}

	/** The submission id the request named. */
	readonly submissionId: number;
}

/**
 * A required MCP server (`useMcpConnection()` without `optional: true`)
 * failed to connect or to list its tools, so the delivery is rejected
 * before the model runs. `cause` is the transport or discovery failure.
 * The server URL stays out of the wire envelope: it names infrastructure
 * the caller has no business seeing, and may carry credentials.
 */
export class McpConnectionError extends FlueHttpError {
	constructor({ server, url, cause }: { server: string; url: string; cause: unknown }) {
		super({
			type: 'mcp_connection_failed',
			message: `MCP server "${server}" is unavailable.`,
			details: 'A tool server the agent requires could not be reached. Retry later.',
			dev:
				`Connecting to ${url} failed: ${errorMessage(cause)}. ` +
				'Mark the connection `optional: true` to run the agent without it.',
			status: 502,
			meta: { server },
			cause,
		});
		this.name = 'McpConnectionError';
		this.server = server;
		this.url = url;
	}

	/** The connection definition's `name`. */
	readonly server: string;
	/** The server URL the connection was made to. */
	readonly url: string;
}

/**
 * The agent's render failed, so the instance cannot run it: the agent
 * function threw, or it declared no model or one Pi cannot resolve.
 * Raised at admission, where the delivery is rejected, and when opening an
 * instance with live work, which must resume with the agent's instructions
 * and tools. `cause` is the render's error. Not an HTTP error class: it renders
 * as a 500 and is logged with its cause, since a failing render is a code bug.
 */
export class AgentRenderFailedError extends FlueError {
	constructor({
		agent,
		instance,
		phase,
		cause,
	}: {
		agent: string;
		instance: string;
		phase: 'open' | 'admission';
		cause: unknown;
	}) {
		super({
			type: 'agent_render_failed',
			message:
				phase === 'open'
					? `Agent "${agent}" could not render, so instance "${instance}" cannot open.`
					: `Agent "${agent}" could not render, so the delivery was not admitted.`,
			details:
				phase === 'open'
					? 'The instance has interrupted work, which resumes once the agent renders again.'
					: '',
			dev: `The render failed: ${errorMessage(cause)}`,
			meta: { agent, instance, phase },
			cause,
		});
		this.name = 'AgentRenderFailedError';
		this.agent = agent;
		this.instance = instance;
		this.phase = phase;
	}

	/** The agent's name. */
	readonly agent: string;
	/** The instance id. */
	readonly instance: string;
	/** Where the render failed: opening an instance with live work, or admitting a delivery. */
	readonly phase: 'open' | 'admission';
}

/**
 * A router, `init()`, or `dispatch()` addressed an agent the configured
 * runtime does not serve. Not an HTTP error class: it renders as a 500 and is
 * logged, since the app reaching an agent it did not register is a code bug.
 */
export class AgentNotRegisteredError extends FlueError {
	constructor({ agent }: { agent: string }) {
		super({
			type: 'agent_not_registered',
			message: `Agent "${agent}" is not registered in this application.`,
			details: '',
			dev:
				`Agent "${agent}" is not registered in this app. Export it from a 'use agent' module ` +
				'(or pass it to start()).',
			meta: { agent },
		});
		this.name = 'AgentNotRegisteredError';
		this.agent = agent;
	}

	/** The agent's name. */
	readonly agent: string;
}

// ─── Sandbox error vocabulary ───────────────────────────────────────────────

/**
 * A sandbox call was in flight when the sandbox died, so it can never
 * complete. Sandbox adapters raise it from their death detection.
 */
export class SandboxDiedError extends FlueError {
	constructor({ operation, reason }: { operation: string; reason: 'stopped' | 'probe_silent' }) {
		super({
			type: 'sandbox_died',
			message:
				reason === 'stopped'
					? `Sandbox ${operation} failed: the sandbox stopped while the call was in flight.`
					: `Sandbox ${operation} failed: the sandbox state probe went unanswered while the call was in flight, so the sandbox is presumed dead.`,
			details: 'The sandbox is no longer running; the interrupted call did not complete.',
			dev:
				'The sandbox may have been destroyed, evicted, or crashed (e.g. out of memory). ' +
				'Only calls that were in flight when the sandbox died fail this way; whether a ' +
				'subsequent call reaches a fresh environment is provider-specific.',
			meta: { operation, reason },
		});
		this.name = 'SandboxDiedError';
		this.operation = operation;
		this.reason = reason;
	}

	/** The sandbox operation that was in flight. */
	readonly operation: string;
	/** How the death was detected: the provider reported it stopped, or its state probe went unanswered. */
	readonly reason: 'stopped' | 'probe_silent';
}

// ─── Runtime error vocabulary ───────────────────────────────────────────────
//
// Non-HTTP errors thrown while an agent runs: model provider failures, tool
// calls, and `harness.prompt()` results. Programmatic
// consumers distinguish failures with `instanceof` against the classes
// re-exported from the package root. When one of these escapes to the
// HTTP layer, `toHttpResponse` renders its typed envelope with status 500
// instead of an opaque `internal_error`.
//
// Aborted operations are NOT part of this vocabulary — they reject with a
// standard `AbortError` (`DOMException`); see `util.ts`.

/**
 * `harness.prompt()` ended without an answer: Pi settled its input
 * unanswered (the run failed, or the input went stale). `reason` is Pi's
 * settlement reason. An aborted prompt rejects with an `AbortError` instead.
 */
export class PromptFailedError extends FlueError {
	constructor({ reason }: { reason: string }) {
		super({
			type: 'prompt_failed',
			message: `harness.prompt() ended without an answer (${reason}).`,
			details: '',
			dev: '',
			meta: { reason },
		});
		this.name = 'PromptFailedError';
		this.reason = reason;
	}

	/** Pi's settlement reason for the unanswered input. */
	readonly reason: string;
}

/**
 * `harness.prompt({ result })` could not produce the requested value: the
 * model called `give_up` (`reason` is its reason), or ended without calling
 * `finish` after its reminders (`reason` describes the missing call).
 * `assistantText` is the assistant transcript leading up to it.
 */
export class ResultUnavailableError extends FlueError {
	constructor({
		outcome,
		reason,
		assistantText,
	}: {
		outcome: 'gave_up' | 'no_result';
		reason: string;
		assistantText: string;
	}) {
		super({
			type: 'result_unavailable',
			message:
				outcome === 'gave_up'
					? `The model gave up: ${reason}`
					: `harness.prompt() ended without a result. ${reason}`,
			details: '',
			dev: '',
			meta: { outcome, reason },
		});
		this.name = 'ResultUnavailableError';
		this.outcome = outcome;
		this.reason = reason;
		this.assistantText = assistantText;
	}

	/** `'gave_up'` when the model called `give_up`, `'no_result'` when it never called `finish`. */
	readonly outcome: 'gave_up' | 'no_result';
	/** The model's `give_up` reason, or a description of the missing `finish` call. */
	readonly reason: string;
	/** The text of every assistant message the call produced, joined with newlines. */
	readonly assistantText: string;
}

/** Render validation issues for a person or a model: `message (at a.b[0])`, joined with `; `. */
export function formatIssues(issues: readonly ValidationIssue[]): string {
	return issues
		.map((issue) =>
			issue.path && issue.path.length > 0
				? `${issue.message} (at ${formatIssuePath(issue.path)})`
				: issue.message,
		)
		.join('; ');
}

function formatIssuePath(path: readonly PropertyKey[]): string {
	return path
		.map((key) => (typeof key === 'number' ? `[${key}]` : `.${String(key)}`))
		.join('')
		.replace(/^\./, '');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ERROR FRAMEWORK UTILITIES
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Wrapped failures are precisely the ones worth diagnosing, so log formatting
 * walks the full `cause` chain — bounded so a pathological (or cyclic) chain
 * can never wedge the renderer.
 */
const CAUSE_CHAIN_DEPTH_LIMIT = 8;

function formatForLog(prefix: string, err: unknown): string {
	const lines: string[] = [];
	if (err instanceof FlueError) {
		// Server-side logs always show every audience's prose. Mode gating
		// only applies to the wire envelope.
		lines.push(`${prefix} [${err.type}] ${err.message}`);
		if (err.details) {
			for (const line of err.details.split('\n')) {
				lines.push(`  ${line}`);
			}
		}
		if (err.dev) {
			for (const line of err.dev.split('\n')) {
				lines.push(`  ${line}`);
			}
		}
	} else if (err instanceof Error) {
		lines.push(`${prefix} ${err.stack ?? err.message}`);
	} else {
		return `${prefix} ${String(err)}`;
	}
	appendCauseChain(lines, err, '  ', 1, new Set([err]));
	return lines.join('\n');
}

/**
 * Append every level of an error's diagnostic tail: the `cause` chain plus
 * `AggregateError` members (the Node bootstrap throws those), each printed as
 * an indented `caused by: <stack ?? message>` block.
 */
function appendCauseChain(
	lines: string[],
	err: unknown,
	indent: string,
	depth: number,
	seen: Set<unknown>,
): void {
	if (!(err instanceof Error)) return;
	const nested: unknown[] = err instanceof AggregateError ? [...err.errors] : [];
	if (err.cause !== undefined) nested.push(err.cause);
	for (const cause of nested) {
		if (seen.has(cause)) {
			lines.push(`${indent}caused by: [circular]`);
			continue;
		}
		if (depth >= CAUSE_CHAIN_DEPTH_LIMIT) {
			lines.push(`${indent}caused by: [depth limit reached]`);
			return;
		}
		seen.add(cause);
		const described = cause instanceof Error ? (cause.stack ?? cause.message) : String(cause);
		const [first = '', ...rest] = described.split('\n');
		lines.push(`${indent}caused by: ${first}`);
		for (const line of rest) {
			lines.push(`${indent}${line}`);
		}
		appendCauseChain(lines, cause, `${indent}  `, depth + 1, seen);
	}
}

function logError(err: unknown, ref: string | undefined, traceparent: string | undefined): void {
	// The renderer is the last line of defense and must never throw:
	// chain walking reads `cause` getters on foreign errors, so the
	// formatted path is guarded with a raw-console fallback.
	try {
		const lines = [formatForLog(ref ? `[flue] [${ref}]` : '[flue]', err)];
		if (traceparent) lines.push(`  traceparent: ${traceparent}`);
		console.error(lines.join('\n'));
	} catch {
		console.error('[flue]', err);
	}
}

/**
 * Wire envelope (HTTP body and SSE error `data:`):
 * `{ error: { type, message, details, dev?, meta?, ref? } }`. `dev` appears
 * only in local development and only when non-empty; `meta` only when the
 * class sets it; `ref` exactly when the renderer logged the error; `cause`
 * never (it is logged).
 */
interface WireEnvelope {
	error: {
		type: string;
		message: string;
		details: string;
		dev?: string;
		meta?: Record<string, unknown>;
		/**
		 * Correlation ref (`err_…`), present exactly when the renderer wrote a
		 * server-side log line carrying the same value ("ref iff logged").
		 * Also mirrored on the `flue-error-ref` response header so body-less
		 * responses (HEAD) and body-swallowing intermediaries keep it.
		 */
		ref?: string;
	};
}

let devMode = false;

export function configureErrorRendering(options: { devMode: boolean }): void {
	devMode = options.devMode;
}

function envelope(err: FlueError, ref?: string): WireEnvelope {
	const out: WireEnvelope = {
		error: {
			type: err.type,
			message: err.message,
			details: err.details,
		},
	};
	// `dev` is included only when the server is in dev mode AND the error
	// class actually populated it. Some errors (MethodNotAllowedError,
	// InvalidJsonError, …) intentionally set `dev: ''` because everything
	// useful is already in `details` — those render the same in dev and
	// prod. So `dev`'s presence on the wire is NOT a reliable mode signal;
	// it just means "this error has dev-only guidance to share."
	if (devMode && err.dev) out.error.dev = err.dev;
	if (err.meta) out.error.meta = err.meta;
	if (ref) out.error.ref = ref;
	return out;
}

/** Per-response factory: each render gets its own envelope to carry its ref. */
function genericInternalEnvelope(ref: string | undefined): WireEnvelope {
	const out: WireEnvelope = {
		error: {
			type: 'internal_error',
			message: 'An internal error occurred.',
			details: 'The server encountered an unexpected error while handling this request.',
		},
	};
	if (ref) out.error.ref = ref;
	return out;
}

/**
 * Log a renderer-owned error under a freshly minted correlation ref, and
 * return the ref so the render stamps the same value on the envelope and the
 * `flue-error-ref` header. A ref is never persisted: it promises a matching
 * log line, and its ULID ordering lets an operator bracket the log window. When the request carries a W3C `traceparent`, it
 * is logged beside the ref (never echoed on the response), joining the log
 * line into the caller's own tracing. Ref minting and traceparent extraction
 * are individually guarded: the renderer must never throw, so a failure in
 * either degrades the log line, never the response.
 */
function logRenderedError(err: unknown, request: Request | undefined): string | undefined {
	let ref: string | undefined;
	try {
		ref = `err_${ulid()}`;
	} catch {
		// Keep rendering; the error still logs, just uncorrelated.
	}
	let traceparent: string | undefined;
	try {
		traceparent = request?.headers.get('traceparent') ?? undefined;
	} catch {
		// Keep rendering; foreign Request/Headers shapes must not break the render.
	}
	logError(err, ref, traceparent);
	return ref;
}

/**
 * Render any thrown value into a `Response` with the canonical Flue error
 * envelope. Unknown / non-Flue errors are logged in full and rendered as a
 * generic 500 with no message leaked. Every logged render carries a fresh
 * `error.ref` (envelope, `flue-error-ref` header, and log-line prefix — the
 * same value in all three places) so callers can point operators at the
 * exact server-side log line; unlogged caller-mistake renders stay ref-free.
 */
export function toHttpResponse(err: unknown, options?: { request?: Request }): Response {
	// Set on every error response so browsers treat it as data.
	const headers: Record<string, string> = {
		'content-type': 'application/json',
		'x-content-type-options': 'nosniff',
		'cross-origin-resource-policy': 'cross-origin',
	};
	let status = 500;
	let ref: string | undefined;
	let body: WireEnvelope;
	if (err instanceof FlueError) {
		const isHttp = err instanceof FlueHttpError;
		if (isHttp) {
			status = err.status;
			if (err.headers) Object.assign(headers, err.headers);
		}
		// Log non-HTTP FlueErrors that bubbled up to the HTTP layer — they
		// weren't constructed with HTTP semantics in mind, so it's worth
		// surfacing them in logs even though we render their message.
		ref = isHttp ? undefined : logRenderedError(err, options?.request);
		body = envelope(err, ref);
	} else {
		// Non-FlueError: log everything, leak nothing beyond the correlation ref.
		ref = logRenderedError(err, options?.request);
		body = genericInternalEnvelope(ref);
	}
	if (ref) headers['flue-error-ref'] = ref;
	return new Response(JSON.stringify(body), { status, headers });
}
