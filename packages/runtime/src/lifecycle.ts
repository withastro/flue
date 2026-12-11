import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import type { JsonObject } from '@earendil-works/pi-durable';
import * as v from 'valibot';
import {
	DeliveredSignalMessageSchema,
	entriesBetween,
	FlueMessageEntry,
	FlueResponseEntry,
	liveRunStart,
	renderSignal,
} from './entries.ts';
import type { RenderHost } from './render.ts';
import { requireAgentFrame } from './render.ts';
import type { SandboxFactory } from './sandbox.ts';
import { checkStateSize, PointWrites, type StateWrite, writeEffects } from './state.ts';
import type {
	AgentAppendMessage,
	AgentDeclarations,
	AgentFinishContext,
	AgentStartContext,
	ResponseFinishContext,
	ResponseMetadataCallback,
	ResponseStartContext,
} from './types.ts';
import { errorMessage, isPlainObject, isRecord, isThenable } from './util.ts';

/**
 * The lifecycle hooks (`useAgentStart`, `useAgentFinish`) and the
 * response-boundary hooks (`useResponseStart`, `useResponseFinish`): their
 * `append` validation, their runners, and the two points of the response
 * lifecycle that run them (a message's admission and each yield). Response metadata and data parts (`useDataWriter`)
 * decorate the agent's response for clients and never reach the model;
 * `ctx.append` adds signal text the model reads. All of it is write-only and
 * non-reactive: nothing here re-runs the agent.
 */

/** Validate one `ctx.append` argument; throws with field-level detail. */
function assertAppendMessage(message: unknown): AgentAppendMessage {
	if (isRecord(message) && message.kind === 'user') {
		throw new Error(
			'[flue] append() only appends kind: "signal" messages into the running response. A kind: "user" message is real new input — send it with the dispatcher from useDispatch() instead.',
		);
	}
	const parsed = v.safeParse(DeliveredSignalMessageSchema, message);
	if (!parsed.success) {
		throw new Error(
			`[flue] append() message is invalid: ${parsed.issues.map((issue) => issue.message.replace(/\.$/, '')).join('; ')}.`,
		);
	}
	return parsed.output;
}

/**
 * Run one boundary's hooks in declaration order and deep-merge their returned
 * metadata. Each callback's context is built at call time over the metadata
 * accumulated so far (`initialMetadata`, then earlier hooks' contributions in
 * order) — so a later hook can compute over an earlier hook's keys with no
 * stale capture. Returns only what the hooks contributed (`undefined` when
 * none did); the caller owns recording it.
 *
 * Fail-fast on purpose: a callback throw propagates, wrapped with the hook
 * name for context, and a returned promise is the same failure (boundary
 * hooks are synchronous observers). A `useResponseStart` failure rejects the
 * delivery; a `useResponseFinish` failure is Pi's `onYield` throw, reported
 * while the answer settles without the yield's writes, metadata, or signals.
 */
function runResponseMetadataHooks<TCtx>(
	hookName: 'useResponseStart' | 'useResponseFinish',
	callbacks: readonly ResponseMetadataCallback<TCtx>[],
	createContext: (metadata: Record<string, unknown>) => TCtx,
	initialMetadata: Record<string, unknown>,
): Record<string, unknown> | undefined {
	let current = initialMetadata;
	let contributed: Record<string, unknown> | undefined;
	for (const [index, callback] of callbacks.entries()) {
		let result: ReturnType<ResponseMetadataCallback<TCtx>>;
		try {
			result = callback(createContext(current));
		} catch (error) {
			throw new Error(
				`[flue] A ${hookName} callback (hook #${index} in declaration order) threw: ${errorMessage(error)}`,
				{ cause: error },
			);
		}
		if (result === undefined || result === null) continue;
		if (typeof result !== 'object') {
			throw new Error(
				`[flue] A ${hookName} callback must return a plain object of metadata (or nothing) — got ${typeof result}.`,
			);
		}
		if (isThenable(result)) {
			throw new Error(
				`[flue] A ${hookName} callback (hook #${index} in declaration order) returned a promise. Response boundary hooks are synchronous observers of the response envelope — return the metadata object directly. Move async work into useAgentStart/useAgentFinish (awaited lifecycle hooks) or tools.`,
			);
		}
		if (Array.isArray(result)) {
			throw new Error(
				`[flue] A ${hookName} callback must return a plain object of metadata (or nothing) — got an array.`,
			);
		}
		current = deepMergeMetadata(current, result);
		contributed = deepMergeMetadata(contributed ?? {}, result);
	}
	return contributed && Object.keys(contributed).length > 0 ? contributed : undefined;
}

/**
 * Deep-merge metadata objects: later values win, `undefined` is skipped,
 * plain objects merge recursively, and prototype-polluting keys are dropped.
 * Always returns a fresh object — inputs are never mutated.
 */
function deepMergeMetadata(
	base: Record<string, unknown>,
	next: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(next)) {
		if (value === undefined) continue;
		if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
		const current = merged[key];
		merged[key] =
			isPlainObject(current) && isPlainObject(value) ? deepMergeMetadata(current, value) : value;
	}
	return merged;
}

/**
 * What one lifecycle point (a message's admission, or a yield) produced:
 * its callbacks' state writes and data parts, their appended signals, and
 * the boundary hooks' metadata. The point commits the batch whole, or
 * discards it when any of its callbacks throws.
 */
export interface EffectBatch {
	/** State writes waiting for the point's commit. */
	readonly state: StateWrite[];
	/** The latest value of each data part, by name. */
	readonly data: Record<string, JsonValue>;
	readonly signals: AgentAppendMessage[];
	readonly metadata: Record<string, unknown> | undefined;
}

/** What a lifecycle point reads of the instance: its log and its sandbox. */
type HookHost = Pick<RenderHost, 'log' | 'hookSandbox'>;

/** What a yield reads of the instance besides a point's: the run it answers, and the root it commits to. */
type YieldHost = HookHost & Pick<RenderHost, 'harness' | 'root' | 'maxRecordBytes'>;

/**
 * Run one lifecycle point's callbacks (`useAgentStart` or `useAgentFinish`)
 * in declaration order, each awaited, all writing to one sink. Each
 * callback's context is the shared lifecycle surface plus `extra`, and its
 * sandbox is the one `sandboxFactory` creates for the instance. A
 * throw propagates, and the point's writes and signals go with it.
 */
async function runPoint<TExtra extends object>(
	host: HookHost,
	sandboxFactory: SandboxFactory | undefined,
	callbacks: readonly ((ctx: AgentStartContext & TExtra) => void | Promise<void>)[],
	context: Context,
	extra: TExtra,
): Promise<Omit<EffectBatch, 'metadata'>> {
	const writes = new PointWrites();
	const signals: AgentAppendMessage[] = [];
	if (callbacks.length > 0) {
		const sandbox = await host.hookSandbox(sandboxFactory);
		await writes.run(async () => {
			for (const callback of callbacks) {
				await callback({
					...extra,
					append: (message) => {
						signals.push(assertAppendMessage(message));
					},
					get sandbox() {
						return sandbox();
					},
					context,
					log: host.log,
				});
			}
		});
	}
	return { state: writes.state, data: writes.data, signals };
}

/**
 * The start of a response: a delivered message is being admitted. Run the
 * render's `useAgentStart` callbacks, then its `useResponseStart` hooks,
 * and return the point's batch, whose metadata is the start metadata
 * (`undefined` when no hook contributed). A throw rejects the send.
 */
export async function runAgentStart(
	host: HookHost,
	declarations: AgentDeclarations,
	sandbox: SandboxFactory | undefined,
	context: Context,
): Promise<EffectBatch> {
	const point = await runPoint(host, sandbox, declarations.agentStarts, context, {});
	const metadata = runResponseMetadataHooks(
		'useResponseStart',
		declarations.responseStarts,
		(current) => ({ metadata: current, log: host.log }),
		{},
	);
	return { ...point, metadata };
}

/**
 * The agent yielded an answer on the root conversation: `useAgentFinish`
 * may continue the run with appended signals, and `useResponseFinish`
 * decorates the answer. Pi decides at its answer commit whether a
 * continuation applies, so every yield writes its answer's `flue.response`
 * entry (the start metadata of the run's inputs merged with the finish
 * metadata, and the finish callbacks' data parts) and the final answer's
 * metadata is the response's. The point's state writes and that entry
 * commit together; Pi appends the answer right after its `onYield` hook
 * returns, so the entry directly precedes the answer it belongs to. A throw
 * commits none of the point's batch, and Pi reports it while the answer
 * settles without continuing.
 */
export async function onAgentYield(
	host: YieldHost,
	declarations: AgentDeclarations,
	sandbox: SandboxFactory | undefined,
	answer: AssistantMessage,
	context: Context,
): Promise<{ kind: 'continue'; continue: string } | undefined> {
	const { messages, startMetadata } = await yieldedResponse(host, answer, context);
	const response = { messages };
	const point = await runPoint(host, sandbox, declarations.agentFinishes, context, { response });
	const finished = runResponseMetadataHooks(
		'useResponseFinish',
		declarations.responseFinishes,
		(current) => ({ metadata: current, response, log: host.log }),
		startMetadata,
	);
	const batch = { ...point, metadata: deepMergeMetadata(startMetadata, finished ?? {}) };
	await commitYield(host, batch, context);
	if (batch.signals.length === 0) return undefined;
	return { kind: 'continue', continue: batch.signals.map(renderSignal).join('\n\n') };
}

/** Commit a yield's batch: its state writes and its `flue.response` entry, in one root commit; Pi's answer commit cannot carry them. */
async function commitYield(host: YieldHost, batch: EffectBatch, context: Context): Promise<void> {
	const recorded =
		batch.metadata && Object.keys(batch.metadata).length > 0
			? (batch.metadata as JsonObject)
			: undefined;
	const hasData = Object.keys(batch.data).length > 0;
	const response = {
		...(recorded ? { metadata: recorded } : {}),
		...(hasData ? { data: batch.data } : {}),
	};
	const hasResponse = recorded !== undefined || hasData;
	if (!hasResponse && batch.state.length === 0) return;
	const writesState = batch.state.length > 0;
	await host.root.commit(async (tx) => {
		await writeEffects(batch.state, tx);
		if (writesState) await checkStateSize(tx, host.maxRecordBytes);
		if (hasResponse) await tx.appendEntry(FlueResponseEntry, host.root.id, { data: response });
	}, context);
}

/**
 * The run the agent is yielding `answer` for (not yet appended): its Pi
 * messages from the run's first input on, `answer` last, and the
 * `useResponseStart` metadata of the `flue.message` entries among them,
 * merged in input order. Every input the run placed lies in that range, and
 * its continuations are plain Pi user entries.
 */
async function yieldedResponse(
	host: YieldHost,
	answer: AssistantMessage,
	context: Context,
): Promise<{ messages: Message[]; startMetadata: Record<string, unknown> }> {
	const first = await liveRunStart(host.harness, host.root, context);
	const messages: Message[] = [];
	let startMetadata: Record<string, unknown> = {};
	if (first !== undefined) {
		for (const entry of await entriesBetween(host.root, { from: first }, context)) {
			messages.push(...((entry.model ?? []) as Message[]));
			const recorded = FlueMessageEntry.is(entry) ? entry.data.startMetadata : undefined;
			if (recorded) startMetadata = deepMergeMetadata(startMetadata, recorded);
		}
	}
	messages.push(answer);
	return { messages, startMetadata };
}

/**
 * Run a callback each time a message is delivered, during admission and
 * before the message reaches the model. `ctx.append` adds a signal to the
 * delivered message; a throw rejects the delivery.
 */
export function useAgentStart(run: (ctx: AgentStartContext) => void | Promise<void>): void {
	const frame = requireAgentFrame(
		'useAgentStart',
		'Lifecycle hooks run as messages reach the root conversation; a delegate runs a task — do its up-front work in the task itself.',
	);
	if (typeof run !== 'function') {
		throw new Error('[flue] useAgentStart(run) takes a callback as its only argument.');
	}
	frame.agentStarts.push(run);
}

/**
 * Run a callback each time the model yields a final answer. `ctx.append`
 * sends the model back to work within the same response.
 */
export function useAgentFinish(run: (ctx: AgentFinishContext) => void | Promise<void>): void {
	const frame = requireAgentFrame(
		'useAgentFinish',
		"useAgentFinish() runs from the root conversation's onYield hook; a delegate's contract is its task result — validate it in the parent.",
	);
	if (typeof run !== 'function') {
		throw new Error('[flue] useAgentFinish(run) takes a callback as its only argument.');
	}
	frame.agentFinishes.push(run);
}

/**
 * Record response metadata when a message is delivered. The returned object
 * deep-merges into the metadata clients see on the response's final answer.
 *
 * ```ts
 * function useResponseTiming() {
 *   useResponseStart(() => ({ startedAt: Date.now() }));
 *   useResponseFinish(({ metadata }) => ({
 *     elapsedMs: Date.now() - (metadata.startedAt as number),
 *   }));
 * }
 * ```
 */
export function useResponseStart(run: ResponseMetadataCallback<ResponseStartContext>): void {
	const frame = requireAgentFrame(
		'useResponseStart',
		"Response metadata decorates the agent's public conversation; a delegate runs in a conversation owned by its task call, and only its final answer returns.",
	);
	if (typeof run !== 'function') {
		throw new Error('[flue] useResponseStart(run) takes a callback as its only argument.');
	}
	frame.responseStarts.push(run);
}

/**
 * Record response metadata when the model yields an answer. The returned
 * object deep-merges into the metadata clients see on that answer.
 */
export function useResponseFinish(run: ResponseMetadataCallback<ResponseFinishContext>): void {
	const frame = requireAgentFrame(
		'useResponseFinish',
		"Response metadata decorates the agent's public conversation; a delegate runs in a conversation owned by its task call, and only its final answer returns.",
	);
	if (typeof run !== 'function') {
		throw new Error('[flue] useResponseFinish(run) takes a callback as its only argument.');
	}
	frame.responseFinishes.push(run);
}
