import { AsyncLocalStorage } from 'node:async_hooks';
import { copyJson, type JsonValue } from '@earendil-works/chord/json';
import type { Tx } from '@earendil-works/pi-durable';
import { FlueInstanceDoc, jsonByteLength } from './entries.ts';
import { formatIssues } from './errors.ts';
import { isRendering, requireAgentFrame } from './render.ts';
import type { StandardSchemaV1 } from './standard-schema.ts';
import type {
	DeliveredMessage,
	DeliveredMessageInput,
	DispatchReceipt,
	DispatchRequest,
} from './types.ts';
import {
	assertKnownKeys,
	assertNonEmptyString,
	isRecord,
	isStandardSchema,
	isValibotSchema,
	parseSchemaSync,
	toDefinedJson,
} from './util.ts';

/**
 * Read the instance's creation data: the `initialData` sent with the delivery
 * that created the instance, recorded once. Throws outside a root agent
 * render.
 *
 * ```ts
 * export function Triage() {
 *   const data = useInitialData<v.InferOutput<typeof Triage.initialData>>();
 *   return `Triage GitHub issue #${data.issue} end-to-end.`;
 * }
 * Triage.initialData = v.object({ issue: v.pipe(v.number(), v.integer()) });
 * ```
 */
export function useInitialData<T = unknown>(): T {
	const frame = requireAgentFrame(
		'useInitialData',
		'A delegate has no creation data of its own; close over a value to share it.',
	);
	return frame.state.initialData as T;
}

/**
 * Read the most recent message delivered to the root conversation. Throws in
 * a subagent render, and in a render with no delivered message behind it.
 */
export function useDelivery(): DeliveredMessage {
	const frame = requireAgentFrame(
		'useDelivery',
		'Delegates have no delivery of their own; a delegate reads its input from the task prompt the parent wrote.',
	);
	const { delivery } = frame.state;
	if (!delivery) {
		throw new Error(
			'[flue] useDelivery() found no delivered message behind this render. Every agent response starts from a delivered message.',
		);
	}
	return delivery;
}

/**
 * Get a dispatcher bound to this agent instance, with the same admission as
 * `dispatch()`. The dispatcher throws during render and from a
 * `useAgentStart` callback.
 */
export function useDispatch(): (
	request: DeliveredMessageInput | Omit<DispatchRequest, 'initialData'>,
) => Promise<DispatchReceipt> {
	const frame = requireAgentFrame(
		'useDispatch',
		'A delegate has no instance of its own to dispatch to — return what it produced as its task result instead.',
	);
	const { dispatch } = frame.state;
	return async (
		request: DeliveredMessageInput | Omit<DispatchRequest, 'initialData'>,
	): Promise<DispatchReceipt> => {
		if (isRendering()) {
			throw new Error(
				'[flue] The useDispatch() dispatcher was called during render. Renders are pure reads — dispatch from tool `run` functions and lifecycle callbacks (`useAgentStart`, `useAgentFinish`).',
			);
		}
		// A dispatch request carries its message under `message`; a message alone does not.
		const isRequest = typeof request === 'object' && request !== null && 'message' in request;
		if (isRequest && 'initialData' in request) {
			throw new Error(
				'[flue] The useDispatch() dispatcher takes no `initialData`: it delivers to this instance, which already exists. Creation data belongs on the dispatch that creates an instance.',
			);
		}
		return dispatch(request);
	};
}

/**
 * Durable JSON state scoped to the agent instance: returns the committed value
 * as of this render and a setter. Write from tool `run` functions and
 * lifecycle callbacks; the setter throws during render.
 */
export function usePersistentState<T>(name: string, defaultValue: T): [T, StateSetter<T>];
export function usePersistentState<T = unknown>(
	name: string,
): [T | undefined, StateSetter<T, T | undefined>];
export function usePersistentState(
	name: string,
	defaultValue?: unknown,
): [unknown, StateSetter<unknown>] {
	const frame = requireAgentFrame(
		'usePersistentState',
		'Durable state is scoped to the agent instance; a delegate runs in a conversation owned by its task call, with no state channel. Pass what the delegate needs through the task prompt instead.',
	);
	assertNonEmptyString(name, 'usePersistentState(name, defaultValue?) name');
	if (frame.stateNames.has(name)) {
		throw new Error(
			`[flue] Duplicate usePersistentState name "${name}" in one render. State names identify a value across renders and must be unique.`,
		);
	}
	frame.stateNames.add(name);

	const { snapshot } = frame.state;
	// The committed value is the replicated document's own revision: hand
	// user code a copy, so mutating it cannot change committed state.
	const value = Object.hasOwn(snapshot, name) ? copyJson(snapshot[name]) : defaultValue;

	const label = `State "${name}"`;
	const unset = 'cannot be set to undefined. State values are JSON; there is no unset.';
	const setValue: StateSetter<unknown> = (next) => {
		if (isRendering()) {
			throw new Error(
				`[flue] State "${name}" was written during render. Renders are pure reads of instance state — write from tool run functions or other runtime callbacks, and use the default value for the initial value.`,
			);
		}
		if (typeof next === 'function') {
			// Resolved at commit against the committed value; the boxed `current`
			// keeps persisted null/false from falling back to the default.
			const updater = next as (previous: unknown) => unknown;
			currentSink(label).writeState(name, (current) =>
				toDefinedJson(updater(current ? current.value : defaultValue), label, unset),
			);
			return;
		}
		const normalized = toDefinedJson(next, label, unset);
		currentSink(label).writeState(name, () => normalized);
	};
	return [value, setValue];
}

/** Writes `T`; an updater reads `P`, which is `T | undefined` before a name's first write when there is no default. */
export type StateSetter<T, P = T> = (value: T | ((previous: P) => T)) => void;

/**
 * Declare a named data part for clients and get a write-only function for it.
 * The model never sees data parts. Write from tool `run` functions and
 * lifecycle callbacks; the writer throws during render.
 */
export function useDataWriter<TSchema extends StandardSchemaV1>(
	name: string,
	options: { schema: TSchema },
): (data: StandardSchemaV1.InferInput<TSchema>) => void;
export function useDataWriter(name: string): (data: unknown) => void;
export function useDataWriter(
	name: string,
	options: { schema?: StandardSchemaV1 } = {},
): (data: unknown) => void {
	const frame = requireAgentFrame(
		'useDataWriter',
		"Data parts stream to the agent's public conversation; a delegate runs in a conversation owned by its task call, and only its final answer returns. Return what the delegate produced as its task result instead.",
	);
	assertNonEmptyString(name, 'useDataWriter(name, options?) name');
	const { schema } = assertUseDataWriterOptions(options);
	if (frame.dataPartNames.has(name)) {
		throw new Error(
			`[flue] Duplicate useDataWriter name "${name}" in one render. Data part names identify a part within the run and must be unique.`,
		);
	}
	frame.dataPartNames.add(name);

	return (data: unknown) => {
		if (isRendering()) {
			throw new Error(
				`[flue] Data part "${name}" was written during render. Renders are pure reads — write from tool run functions and other callbacks that run while the agent is responding.`,
			);
		}
		if (schema) {
			const parsed = parseSchemaSync(schema, data, `Data part "${name}" schema`);
			if (!parsed.success) {
				throw new Error(
					`[flue] Data part "${name}" write does not match its schema: ${formatIssues(parsed.issues)}.`,
				);
			}
			data = parsed.output;
		}
		const label = `Data part "${name}"`;
		const normalized = toDefinedJson(
			data,
			label,
			'cannot be written as undefined. Data parts are JSON values.',
		);
		currentSink(label).writeData(name, normalized);
	};
}

const DATA_WRITER_OPTION_FIELDS = new Set(['schema']);

function assertUseDataWriterOptions(options: unknown): { schema?: StandardSchemaV1 } {
	if (!isRecord(options)) {
		throw new Error('[flue] useDataWriter() options must be an object.');
	}
	assertKnownKeys(options, DATA_WRITER_OPTION_FIELDS, 'useDataWriter() options');
	const { schema } = options;
	if (schema === undefined) return {};
	if (!isStandardSchema(schema)) {
		throw new Error(
			'[flue] useDataWriter() options.schema must be a Standard Schema (Valibot, Zod, ArkType, ...).',
		);
	}
	// Writes are synchronous, so an async schema could never validate one. A
	// Valibot schema says so up front; any other schema fails its first write.
	if (isValibotSchema(schema) && schema.async) {
		throw new Error('[flue] useDataWriter() options.schema must validate synchronously.');
	}
	return { schema };
}

/** Turns the committed value (absent before the first write) into the value to write. */
type StateResolver = (current: { value: unknown } | undefined) => unknown;

/** One `usePersistentState` write, resolved against the committed value when it commits. */
export interface StateWrite {
	name: string;
	resolve: StateResolver;
}

/**
 * Where the writes of the work running now go: a running tool call (see
 * {@link LiveCall}) or a running lifecycle point (see {@link PointWrites}).
 * Setters and data writers find it through {@link writeSink} at write time,
 * so a setter captured in an earlier render writes to whatever is running
 * now.
 */
interface WriteSink {
	/** Whether its work is running; a write after that throws. */
	readonly open: boolean;
	writeState(name: string, resolve: StateResolver): void;
	writeData(name: string, data: JsonValue): void;
}

/** The sink of the tool call or lifecycle point the current async context belongs to. */
const writeSink = new AsyncLocalStorage<WriteSink>();

/** The open sink a write goes to; throws when no tool run or lifecycle point is running. */
function currentSink(label: string): WriteSink {
	const sink = writeSink.getStore();
	if (sink?.open) return sink;
	throw new Error(
		`[flue] ${label} was written outside a tool run or lifecycle callback. A write after its tool returned or its lifecycle point's callbacks settled has nothing to commit it: finish the work inside the tool's run or the callback.`,
	);
}

/**
 * The writes of one lifecycle point (a message's admission, or a yield):
 * every callback the point runs writes here, and the point commits all of
 * them or none.
 */
export class PointWrites implements WriteSink {
	readonly state: StateWrite[] = [];
	/** The latest value of each data part the point wrote, by name. */
	readonly data: Record<string, JsonValue> = {};
	open = true;

	writeState(name: string, resolve: StateResolver): void {
		this.state.push({ name, resolve });
	}

	writeData(name: string, data: JsonValue): void {
		this.data[name] = data;
	}

	/** Run the point's callbacks with this as their write sink; a write after they settle throws. */
	async run(run: () => Promise<void>): Promise<void> {
		try {
			await writeSink.run(this, run);
		} finally {
			this.open = false;
		}
	}
}

/**
 * Write pending state into a commit. Writes apply in write order, each
 * resolved against the committed value with the earlier writes applied, so
 * updaters from parallel tool calls compose. A write that resolves to a
 * value structurally equal to the committed one changes nothing: Pi's draft
 * diff emits no operation for it. A write whose updater throws fails the
 * commit, or, given `onError`, is skipped and reported there.
 */
export async function writeEffects(
	pending: StateWrite[],
	tx: Tx,
	onError?: (error: unknown) => void,
): Promise<void> {
	const writes = pending.splice(0);
	if (writes.length > 0) {
		const state = await tx.doc(FlueInstanceDoc);
		for (const write of writes) {
			const current = Object.hasOwn(state.values, write.name)
				? { value: copyJson(state.values[write.name]) }
				: undefined;
			let next: unknown;
			try {
				next = write.resolve(current);
			} catch (error) {
				if (!onError) throw error;
				onError(error);
				continue;
			}
			state.values[write.name] = next as JsonValue;
		}
	}
}

/**
 * Refuse a commit whose instance document would be over `maxBytes`, the
 * host's limit on one stored record. Every change to the document stores it
 * whole (its state values and creation data together), and a throw inside
 * the commit leaves storage untouched, so nothing of it is saved and the
 * instance stays as it was. No limit, no check.
 */
export async function checkStateSize(tx: Tx, maxBytes: number | undefined): Promise<void> {
	if (maxBytes === undefined) return;
	const bytes = jsonByteLength(await tx.doc(FlueInstanceDoc));
	if (bytes > maxBytes) {
		const error = new Error(
			`[flue] State not saved: the instance's persistent state would be ${bytes} bytes, over the ${maxBytes}-byte limit on one stored record. ` +
				'All usePersistentState values and the creation data are stored together; keep large data elsewhere and store a reference.',
		);
		stateSizeErrors.add(error);
		throw error;
	}
}

/** The errors {@link checkStateSize} throws. */
const stateSizeErrors = new WeakSet<Error>();

/** Whether `error` is a state write {@link checkStateSize} refused. */
export function isStateSizeError(error: unknown): error is Error {
	return error instanceof Error && stateSizeErrors.has(error);
}

type Committer = (change: (tx: Tx) => Promise<void>) => Promise<void>;

/**
 * The writes one tool call makes while its `run` runs. State writes gather
 * until the call settles, or until a `memo` store asks for them first, and
 * then commit in write order through the call's own commit; a write whose
 * updater throws is skipped, and the call fails with it. Writes that would
 * put the instance document over the host's record limit commit none of
 * them, and the call fails with that. Data writes are the
 * call's Pi `details`, `{ data: { [name]: latest } }`: Pi throttles and
 * stores them in the call's live slot, and its result carries the last
 * value. Neither reaches the model.
 */
export class LiveCall implements WriteSink {
	readonly state: StateWrite[] = [];
	/** Whether the call's `run` is running; a write from it after that throws. */
	open = true;
	readonly #commit: Committer;
	readonly #maxRecordBytes: number | undefined;
	/** Absent for a delegate's call: its details stay in the delegate's conversation, which clients never see. */
	readonly #reportDetails: ((details: { data: Record<string, JsonValue> }) => void) | undefined;
	readonly #data: Record<string, JsonValue> = {};
	/** The commit in flight, so parallel `memo` stores commit the writes in order. */
	#tail: Promise<void> = Promise.resolve();

	constructor(
		commit: Committer,
		reportDetails: ((details: { data: Record<string, JsonValue> }) => void) | undefined,
		maxRecordBytes?: number,
	) {
		this.#commit = commit;
		this.#reportDetails = reportDetails;
		this.#maxRecordBytes = maxRecordBytes;
	}

	writeState(name: string, resolve: StateResolver): void {
		this.state.push({ name, resolve });
	}

	/** Report the latest value of every name the call wrote as its details. */
	writeData(name: string, data: JsonValue): void {
		if (!this.#reportDetails) {
			throw new Error(
				`[flue] Data part "${name}" was written from a delegate's tool call. Data parts stream to the agent's public conversation, and a delegate's calls run in a conversation owned by its task call: return what the delegate produced as its task result instead.`,
			);
		}
		this.#data[name] = data;
		this.#reportDetails({ data: this.#data });
	}

	/**
	 * Commit the state writes pending now, after the commit in flight, and
	 * wait for it; rejects with a failed commit or with the first updater
	 * that threw, once the other writes committed.
	 */
	settle(): Promise<void> {
		const settled = this.#tail.then(async () => {
			if (this.state.length === 0) return;
			let failure: { error: unknown } | undefined;
			await this.#commit(async (tx) => {
				await writeEffects(this.state, tx, (error) => {
					failure ??= { error };
				});
				await checkStateSize(tx, this.#maxRecordBytes);
			});
			if (failure) throw failure.error;
		});
		this.#tail = settled.catch(() => {});
		return settled;
	}

	/** The call's `run` settled: commit what it wrote; rejects like `settle`. */
	close(): Promise<void> {
		this.open = false;
		return this.settle();
	}

	/** Run the call's `run` with the call as its write sink. */
	run<T>(run: () => T): T {
		return writeSink.run(this, run);
	}
}
