import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { cloneJsonSerializable } from './json.ts';

/**
 * The memo surface steps record into: Pi Durable's per-task `memo`, as found
 * on `ToolExecutionApi`, `TaskRuntime`, and `HookApi`. Reading returns the
 * stored value or `undefined`; storing keeps the first candidate written under
 * a name and returns that durable winner.
 */
export interface MemoApi {
	memo<T extends JsonValue>(name: string, context: Context): Promise<T | undefined>;
	memo<T extends JsonValue>(name: string, candidate: T, context: Context): Promise<T>;
}

/** Options for {@link createSteps}. */
export interface StepsOptions {
	/**
	 * Prepended to every step name to form its memo name. Pi shares one memo
	 * namespace between a task, its hooks, and Pi itself, so the prefix keeps
	 * steps apart from other memos. Defaults to `'step:'`.
	 */
	readonly prefix?: string;
}

/** Run-once steps over one task's memos. */
export interface Steps {
	/**
	 * Run `fn` once per `name` and record what it returns. When the task runs
	 * again, for example a `replay: 'safe'` tool call rerun after a crash, a
	 * step that already finished returns its recorded value without calling
	 * `fn`.
	 *
	 * Values must be JSON-serializable and should stay small: store large
	 * artifacts elsewhere and record a pointer. The value is JSON-cloned, so a
	 * first run and a replay return the same shape. A step that returns
	 * `undefined` is recorded too. When two runs race, both get the value
	 * recorded first.
	 *
	 * Names identify the logical work: derive them deterministically
	 * (`upsert:${id}`). Reusing a name within one `Steps` throws.
	 *
	 * A step is recorded exactly once and executed at least once: a crash
	 * between `fn` finishing and the record landing runs `fn` again on the
	 * next run. Make the effect idempotent, keyed on a stable id such as the
	 * task id. When `fn` throws, nothing is recorded and the error propagates.
	 */
	do<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
}

/**
 * Create run-once steps over `api`'s memos for the task running in `context`.
 * Create one `Steps` per task invocation:
 *
 * ```ts
 * async execute(args, api, context) {
 *   const step = createSteps(api, context);
 *   const tenant = await step.do('create-tenant', () => billing.createTenant(args.customerId));
 *   ...
 * }
 * ```
 */
export function createSteps(api: MemoApi, context: Context, options: StepsOptions = {}): Steps {
	const prefix = options.prefix ?? 'step:';
	const used = new Set<string>();
	return {
		async do(name, fn) {
			claimName(name, used);
			const key = prefix + name;
			const recorded = await api.memo<Recorded>(key, context);
			if (recorded !== undefined) return recorded.value as never;
			const returned = await fn();
			// Pi's memo cannot store `undefined`, so every record is an object.
			const value =
				returned === undefined
					? undefined
					: (cloneJsonSerializable(returned, `step "${name}" value`) as JsonValue);
			const kept = await api.memo<Recorded>(key, value === undefined ? {} : { value }, context);
			return kept.value as never;
		},
	};
}

type Recorded = { value?: JsonValue };

/**
 * A reused name would alias two steps onto one memo, which only surfaces as
 * wrong values on a replay.
 */
function claimName(name: unknown, used: Set<string>): void {
	if (typeof name !== 'string' || name.trim().length === 0) {
		throw new Error('[pi-durable-steps] step.do() requires a non-empty step name.');
	}
	if (used.has(name)) {
		throw new Error(
			`[pi-durable-steps] step.do("${name}") ran twice. Step names identify the logical ` +
				'work for replay: derive a distinct name per step (e.g. "item:" + id).',
		);
	}
	used.add(name);
}
