/**
 * Flue's Cloudflare worker configuration — the `flueWorkerConfig()`
 * customizer the user passes to the sibling `@cloudflare/vite-plugin`:
 *
 * ```ts
 * // vite.config.ts
 * import { cloudflare } from '@cloudflare/vite-plugin';
 * import { flue, flueWorkerConfig } from '@flue/vite';
 * export default defineConfig({
 *   plugins: [flue(), cloudflare({ config: flueWorkerConfig() })],
 * });
 * ```
 *
 * The sibling plugin owns the Cloudflare config end to end: it loads the
 * user's `cloudflare.config.ts` (evaluated for the active mode), passes the
 * loaded config through this customizer, validates the result, and records
 * it in the Build Output. Flue never reads or writes a config file, and the
 * user's `cloudflare.config.ts` imports nothing from Flue. The customizer
 * contributes only what Flue derives at config-resolution time:
 *
 *   - `worker.entrypoint` → `virtual:flue/worker`, the generated Worker
 *     entry served by the `flue()` plugin (left alone when the user set
 *     their own entrypoint);
 *   - one live `worker.exports` entry (`durable-object`, `sqlite`) per
 *     scanned `'use agent'` agent class, so adding an agent needs no config;
 *   - the `nodejs_compat` compatibility flag (unioned in);
 *   - validation of a user-set `compatibilityDate` against Flue's floor.
 *
 * The generated Worker entry reaches each agent's namespace through the
 * Worker's own `exports` (`cloudflare:workers`), so no `env` binding is
 * contributed. A user `exports` entry for a generated class wins, which is
 * how a container attaches to an agent's Durable Object; it must stay a live
 * SQLite Durable Object. Retiring an agent class (`state: 'deleted'` or
 * `'renamed'`) is a user-authored entry for a class Flue no longer
 * generates. Everything else passes through untouched.
 *
 * As an auxiliary Worker (the Flue app reached from another entry Worker),
 * `flueWorkerConfig(worker)` takes that Worker's inline config and returns
 * the auxiliary-Worker config provider with the same contributions:
 *
 * ```ts
 * cloudflare({
 *   auxiliaryWorkers: [
 *     { config: flueWorkerConfig({ name: 'agents', compatibilityDate: '2026-12-01' }) },
 *   ],
 * })
 * ```
 *
 * Linkage: `vite.config.ts` is re-evaluated per Vite config resolution, so
 * `flue()` and `flueWorkerConfig()` are fresh instances each resolution.
 * `flue()` registers its state synchronously at creation;
 * `flueWorkerConfig()` captures that state at creation. The customizer runs
 * inside the sibling's `config` hook — after flue's, which is why `flue()`
 * must precede `cloudflare()` in the plugin array — and reads the completed
 * agent scan from the captured state. Because each customizer is bound to
 * its own `flue()` instance, concurrent Vite servers in one process never
 * cross-talk.
 */
import { stackless } from './diagnostics.ts';

// ─── Constants ──────────────────────────────────────────────────────────────

const MIN_COMPATIBILITY_DATE = '2026-04-01';

/** Compatibility flag Flue requires for pi-ai's process.env-based API key lookup. */
const REQUIRED_COMPAT_FLAG = 'nodejs_compat';

/** The virtual Worker entry `worker.entrypoint` points at (served by the flue() plugin). */
export const VIRTUAL_WORKER_ENTRY = 'virtual:flue/worker';

/** States of a Durable Object `exports` entry whose class keeps a live namespace. */
const LIVE_EXPORT_STATES = new Set([undefined, 'created', 'expecting-transfer']);

// ─── State linkage ──────────────────────────────────────────────────────────

/**
 * The narrow view of `flue()`'s plugin state the customizer needs. The
 * `flue()` config hook keeps these current; the customizer reads them and
 * reports back through `customizerInvoked`.
 */
export interface FlueWorkerConfigSource {
	/** True once flue()'s `config` hook has resolved the project for this resolution. */
	configReady: boolean;
	/** Preview serves built artifacts; the customizer must not touch the config. */
	isPreview: boolean;
	/** The scanned per-agent Durable Object class names. */
	readonly agentClassNames: readonly string[];
	/** Set by the customizer so `configResolved` can diagnose missing wiring. */
	customizerInvoked: boolean;
	/**
	 * Set by the customizer: the classes the effective `worker.exports`
	 * declares as live Durable Objects, for the generated Worker entry's check
	 * of the Durable Object classes `cloudflare.ts` exports.
	 */
	durableObjectExportNames: readonly string[];
}

let latestSource: FlueWorkerConfigSource | undefined;

/** Called synchronously by `flue()` at plugin creation. */
export function registerFlueWorkerConfigSource(source: FlueWorkerConfigSource): void {
	latestSource = source;
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Flue's config customizer, compatible with the sibling plugin's
 * `cloudflare({ config })` option: it receives the loaded `CloudflareConfig`
 * and returns it with Flue's contributions. Typed structurally because
 * `@flue/vite` deliberately has no dependency on `@cloudflare/vite-plugin`.
 */
export type FlueWorkerConfigCustomizer = <TConfig extends object>(config: TConfig) => TConfig;

/**
 * Flue's auxiliary-Worker config provider, compatible with the sibling
 * plugin's `auxiliaryWorkers[].config` option.
 */
export type FlueAuxiliaryWorkerConfig<TWorker extends object> = () => TWorker;

/**
 * Create the config customizer for the `flue()` instance created in the same
 * `vite.config.ts` evaluation. Must be called after `flue()`. With a Worker
 * config, returns the provider for a Flue app that runs as an auxiliary
 * Worker instead.
 */
export function flueWorkerConfig(): FlueWorkerConfigCustomizer;
export function flueWorkerConfig<TWorker extends object>(
	worker: TWorker,
): FlueAuxiliaryWorkerConfig<TWorker>;
export function flueWorkerConfig(
	worker?: object,
): FlueWorkerConfigCustomizer | FlueAuxiliaryWorkerConfig<object> {
	// One-shot capture: consuming the slot means a flueWorkerConfig() created
	// before its flue() always hits the clear error below — even in a warm
	// process where a previous resolution's registration would otherwise
	// linger in the module scope and be captured silently.
	const source = latestSource;
	latestSource = undefined;
	if (!source) {
		throw stackless(
			new Error(
				'[flue] flueWorkerConfig() was called before flue(). Create the flue() plugin first ' +
					'in the same Vite config:\n\n' +
					'  plugins: [flue(), cloudflare({ config: flueWorkerConfig() })]\n',
			),
		);
	}
	const customize = (workerConfig: Record<string, unknown>): Record<string, unknown> => {
		source.customizerInvoked = true;
		// Preview serves the already-built Worker output; its config is the
		// recorded deploy config and must pass through untouched.
		if (source.isPreview) return workerConfig;
		if (!source.configReady) {
			// The linked flue() never took the Cloudflare config path in this
			// resolution — its hook hasn't run yet (plugin ordering), or it
			// configured the Node target (explicit `target: 'node'`, or the
			// cloudflare() plugin was not visible as a plain plugins entry).
			throw stackless(
				new Error(
					'[flue] flueWorkerConfig() ran before flue() configured the Cloudflare target. ' +
						'Ensure flue() precedes cloudflare() as plain entries of the same `plugins` array ' +
						"(not wrapped in a Promise or added by another plugin), and that flue's `target` " +
						"is not forced to 'node':\n\n" +
						'  plugins: [flue(), cloudflare({ config: flueWorkerConfig() })]\n',
				),
			);
		}
		const applied = applyFlueWorkerConfig(workerConfig, source.agentClassNames);
		source.durableObjectExportNames = liveDurableObjectExportNames(applied.exports);
		return applied;
	};
	if (worker !== undefined) {
		return () => customize(worker as Record<string, unknown>);
	}
	return <TConfig extends object>(config: TConfig): TConfig => {
		const loaded = config as Record<string, unknown>;
		const loadedWorker = (loaded.worker ?? {}) as Record<string, unknown>;
		return { ...loaded, worker: customize(loadedWorker) } as TConfig;
	};
}

/**
 * Diagnostic shared with the plugin's own ordering checks: the customizer
 * runs inside the sibling's `config` hook, so flue's hook (project
 * resolution + agent scan) must have run first.
 */
export function cloudflareOrderingError(): Error {
	return stackless(
		new Error(
			'[flue] flue() must come before cloudflare() in the Vite plugins array. ' +
				'The Cloudflare plugin invokes flueWorkerConfig() while Vite resolves the config, and ' +
				'flue() must have scanned the project first. Reorder:\n\n' +
				'  plugins: [flue(), cloudflare({ config: flueWorkerConfig() })]\n',
		),
	);
}

// ─── Customizer body ────────────────────────────────────────────────────────

/**
 * Return the Worker config with Flue's contributions. The sibling evaluates
 * `cloudflare.config.ts` for the active mode before invoking the customizer,
 * so this always sees the effective config for the mode being built or
 * served. Nested objects are copied, never mutated: the loaded config is the
 * sibling's.
 */
function applyFlueWorkerConfig(
	worker: Record<string, unknown>,
	agentClassNames: readonly string[],
): Record<string, unknown> {
	validateCompatibilityDate(worker.compatibilityDate);

	const flags = Array.isArray(worker.compatibilityFlags)
		? (worker.compatibilityFlags as unknown[]).filter((f): f is string => typeof f === 'string')
		: [];
	if (!flags.includes(REQUIRED_COMPAT_FLAG)) flags.push(REQUIRED_COMPAT_FLAG);

	const userExports =
		typeof worker.exports === 'object' && worker.exports !== null
			? (worker.exports as Record<string, unknown>)
			: {};
	const generatedExports: Record<string, unknown> = {};
	for (const className of agentClassNames) {
		const userEntry = userExports[className];
		if (userEntry !== undefined) {
			validateUserAgentExport(className, userEntry);
			continue;
		}
		generatedExports[className] = { type: 'durable-object', storage: 'sqlite' };
	}

	// name and compatibilityDate stay the user's: Flue only enforces the floor.
	return {
		...worker,
		// A user-set entrypoint is respected: it owns the Worker entry and
		// re-exports the generated module (`export * from 'virtual:flue/worker'`
		// for the agent classes) while composing its own default handler.
		entrypoint: worker.entrypoint ?? VIRTUAL_WORKER_ENTRY,
		compatibilityFlags: flags,
		exports: { ...generatedExports, ...userExports },
	};
}

/** The `exports` entries that declare a live Durable Object namespace. */
function liveDurableObjectExportNames(exports: unknown): string[] {
	if (typeof exports !== 'object' || exports === null) return [];
	return Object.entries(exports as Record<string, unknown>)
		.filter(([, entry]) => {
			const record = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<
				string,
				unknown
			>;
			return record.type === 'durable-object' && LIVE_EXPORT_STATES.has(record.state as string);
		})
		.map(([name]) => name);
}

/**
 * Enforce Flue's compatibility-date floor on a user-set value. We're
 * intentionally strict rather than silently bumping the date — the failure
 * modes of an old date (missing SQLite Durable Object support, nodejs_compat
 * v2, AsyncLocalStorage, the Worker's own `exports`) produce confusing
 * runtime errors, and a user pins a date deliberately. The date's format is
 * the sibling's schema to validate.
 */
function validateCompatibilityDate(date: unknown): void {
	if (typeof date !== 'string' || date >= MIN_COMPATIBILITY_DATE) return;
	throw stackless(
		new Error(
			`[flue] Your cloudflare.config.ts "compatibilityDate" is "${date}". ` +
				`Flue requires at least "${MIN_COMPATIBILITY_DATE}" for SQLite-backed Durable Object support, nodejs_compat v2, and AsyncLocalStorage. ` +
				`Bump the date (set it to today unless you have a specific reason).`,
		),
	);
}

/**
 * A user entry for a class Flue generates replaces the generated entry (to
 * attach a container), so it must still declare the live SQLite Durable
 * Object the generated Worker exports. Retiring the class (`deleted`,
 * `renamed`, `transferred`) contradicts the generated Worker, which keeps
 * exporting it for as long as its agent exists.
 */
function validateUserAgentExport(className: string, entry: unknown): void {
	const record = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<
		string,
		unknown
	>;
	if (record.type !== 'durable-object' || !LIVE_EXPORT_STATES.has(record.state as string)) {
		const state = typeof record.state === 'string' ? ` (state "${record.state}")` : '';
		throw stackless(
			new Error(
				`[flue] cloudflare.config.ts declares worker.exports.${className}${state}, but ${className} is the Durable Object class of an agent in this project. ` +
					'Only remove or rename the class in exports after removing or renaming its agent; ' +
					`to customize the class, declare it live: exports.durableObject({ storage: 'sqlite', ... }).`,
			),
		);
	}
	if (record.storage !== 'sqlite') {
		throw stackless(
			new Error(
				`[flue] cloudflare.config.ts declares worker.exports.${className} with storage "${String(record.storage)}". ` +
					"Agent Durable Objects keep their conversations in SQLite; use storage: 'sqlite'.",
			),
		);
	}
}
