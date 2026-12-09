/**
 * Models: the runtime's pi-ai `Models` instance, consumed by `resolveModel` and
 * the Pi Harness (`piModels`), the built-in provider set, and the
 * `useModel` hook that declares an agent's model.
 */

import {
	type Api,
	createModels,
	type Model,
	type Models,
	type ModelThinkingLevel,
	type MutableModels,
	type Provider,
} from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { requireRenderFrame } from './render.ts';
import type { UseModelOptions } from './types.ts';
import { assertKnownKeys, isRecord } from './util.ts';

// ─── Models instance ────────────────────────────────────────────────────────

/**
 * Module-scoped pi-ai Models instance, populated at module init by `app.ts`
 * and generated server entries. Provider auth (API keys, OAuth) resolves
 * through each provider's own `auth` declaration — env vars on Node, and on
 * Cloudflare via `nodejs_compat`'s `process.env`.
 */
let models: MutableModels = createModels();

/**
 * Register a pi-ai `Provider` with the runtime, keyed by its `id`. A later
 * call with the same `id` replaces the earlier provider.
 */
export function setProvider(provider: Provider): void {
	models.setProvider(provider);
}

/** Whether a provider ID has already been registered. */
export function hasProvider(providerId: string): boolean {
	return models.getProvider(providerId) !== undefined;
}

/**
 * Register a built-in provider from its
 * `@earendil-works/pi-ai/providers/<id>` module namespace. Generated entries
 * call this: picking the factory out of the namespace keeps pi's exact export
 * names (`anthropicProvider`, `azureProvider`, …) out of
 * generated code, so pi's naming can't drift out from under it. Skips IDs
 * that are already registered so `app.ts` overrides win regardless of module
 * evaluation order.
 */
export function registerBuiltinProviderModule(id: string, moduleNamespace: object): void {
	if (hasProvider(id)) return;
	const factories = Object.entries(moduleNamespace).filter(
		([name, value]) => name.endsWith('Provider') && typeof value === 'function',
	);
	const factory = factories.length === 1 ? factories[0] : undefined;
	if (!factory) {
		const found = factories.map(([name]) => name).join(', ');
		throw new Error(
			`[flue] "@earendil-works/pi-ai/providers/${id}" is not a single-provider module: ` +
				`expected exactly one exported \`*Provider\` factory, found ${factories.length === 0 ? 'none' : found}. ` +
				`Check the \`providers\` entry "${id}" in your flue() config.`,
		);
	}
	const provider = (factory[1] as () => Provider)();
	if (provider?.id !== id) {
		throw new Error(
			`[flue] "@earendil-works/pi-ai/providers/${id}" registered provider ID ` +
				`"${provider?.id}" instead of "${id}". Check the \`providers\` entry in your flue() config.`,
		);
	}
	setProvider(provider);
}

// ─── Dynamic model IDs ──────────────────────────────────────────────────────

/**
 * Providers that serve model IDs beyond their declared `models` list opt in
 * by carrying this template. `resolveModel` synthesizes a zero-metadata Model
 * from it when the ID isn't declared — Workers AI regularly ships model IDs
 * pi-ai's catalog doesn't know yet, and the binding accepts arbitrary IDs.
 */
export const DYNAMIC_MODEL_TEMPLATE = Symbol.for('flue.dynamicModelTemplate');

interface DynamicModelTemplate {
	api: Api;
	baseUrl: string;
	compat?: Model<Api>['compat'];
}

type ProviderWithDynamicModels = Provider & {
	[DYNAMIC_MODEL_TEMPLATE]?: DynamicModelTemplate;
};

/**
 * Marker carried by every model synthesized from a dynamic model template.
 *
 * pi-ai's `Model` type has no "unknown metadata" state: `cost` must remain a
 * zero table (its `calculateCost` dereferences it unconditionally — omitting
 * it would crash every stream call), and `contextWindow`/`maxTokens` are `0`,
 * which `shouldCompact` already treats as "unknown". Use {@link isDynamicModel}
 * to tell "free" apart from "not yet known" when reading cost or budgeting.
 */
export const DYNAMIC_MODEL_MARKER = Symbol.for('flue.dynamicModelMarker');

/** True when `model` was synthesized from a dynamic model template. */
export function isDynamicModel(model: Model<Api>): boolean {
	return (model as Model<Api> & { [DYNAMIC_MODEL_MARKER]?: true })[DYNAMIC_MODEL_MARKER] === true;
}

/** One-time per process: the template escape hatch was used. */
let warnedAboutDynamicModelSynthesis = false;
function warnDynamicModelSynthesis(providerId: string, modelId: string): void {
	if (warnedAboutDynamicModelSynthesis) return;
	warnedAboutDynamicModelSynthesis = true;
	console.warn(
		`[flue] Model "${providerId}/${modelId}" is not in the provider's catalog and was ` +
			`synthesized from a dynamic model template. Its cost reads as $0 and it has no known ` +
			`context window.`,
	);
}

/** A fresh Models instance and a re-armed dynamic-model warning. Test-only. */
export function resetProvidersForTests(): void {
	models = createModels();
	warnedAboutDynamicModelSynthesis = false;
}

/**
 * Zero-metadata Model literal for ids no catalog knows. Carries the
 * {@link DYNAMIC_MODEL_MARKER} so consumers can tell "free" (real zero-cost
 * models) from "unknown" (synthesized) metadata.
 */
function zeroMetadataModel(
	providerId: string,
	modelId: string,
	template: DynamicModelTemplate,
): Model<Api> {
	const model: Model<Api> = {
		id: modelId,
		name: modelId,
		api: template.api,
		provider: providerId,
		baseUrl: template.baseUrl,
		...(template.compat ? { compat: template.compat } : {}),
		reasoning: false,
		input: ['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		// `shouldCompact` treats `contextWindow <= 0` as unknown.
		contextWindow: 0,
		maxTokens: 0,
	};
	(model as Model<Api> & { [DYNAMIC_MODEL_MARKER]: true })[DYNAMIC_MODEL_MARKER] = true;
	return model;
}

// ─── Model resolution ───────────────────────────────────────────────────────

/**
 * Flue's model lookup (catalog, then dynamic templates) behind Pi's `Models`: Pi
 * looks the conversation's model up by provider and id at every request.
 * A Proxy rather than a wrapper object: `Models` has over a dozen methods,
 * and only `getModel` changes.
 */
export function piModels(): Models {
	return new Proxy(models, {
		get(target, property) {
			if (property === 'getModel') {
				return (provider: string, modelId: string): Model<Api> | undefined =>
					target.getModel(provider, modelId) ?? findModel(provider, modelId);
			}
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	}) as Models;
}

/**
 * The model `modelId` names on a registered provider: its catalog entry, or
 * one synthesized from the provider's dynamic model template. `undefined`
 * when the provider is not registered, `modelId` is empty, or neither
 * source has it.
 */
function findModel(providerId: string, modelId: string): Model<Api> | undefined {
	const provider = models.getProvider(providerId);
	if (!provider || modelId === '') return undefined;
	const found = models.getModel(providerId, modelId);
	if (found) return found;
	const template = (provider as ProviderWithDynamicModels)[DYNAMIC_MODEL_TEMPLATE];
	if (!template) return undefined;
	warnDynamicModelSynthesis(providerId, modelId);
	return zeroMetadataModel(providerId, modelId, template);
}

/** The `{ provider, modelId }` reference Pi stores for a model. */
export function modelRef(model: Model<Api>): { provider: string; modelId: string } {
	return { provider: model.provider, modelId: model.id };
}

/**
 * Resolve a `provider-id/model-id` model specifier to a pi-ai Model against
 * the runtime's registered providers.
 */
export function resolveModel(modelSpecifier: string): Model<Api> {
	const slash = modelSpecifier.indexOf('/');
	if (slash === -1) {
		throw new Error(
			`[flue] Invalid model specifier "${modelSpecifier}". ` +
				`Use the "provider-id/model-id" format (e.g. "anthropic/claude-haiku-4-5").`,
		);
	}
	const providerId = modelSpecifier.slice(0, slash);
	const modelId = modelSpecifier.slice(slash + 1);

	if (!models.getProvider(providerId)) {
		const registered = models
			.getProviders()
			.map((registered) => registered.id)
			.sort();
		throw new Error(
			`[flue] Unknown provider "${providerId}" in model specifier "${modelSpecifier}". ` +
				(registered.length > 0
					? `Registered providers: ${registered.join(', ')}. `
					: 'No providers are registered. ') +
				`Register it with setProvider() at module top level: in app.ts for the server (vite dev/build), ` +
				`or in the agent module (or a module it imports) for flue run, which never loads app.ts. ` +
				`For a built-in provider in a server build, list it in the \`providers\` option of the flue() Vite plugin.`,
		);
	}
	if (modelId === '') {
		throw new Error(
			`[flue] Invalid model specifier "${modelSpecifier}". ` +
				`Provider "${providerId}" is registered, but no model ID was given. ` +
				`Use "${providerId}/<model-id>".`,
		);
	}

	const resolved = findModel(providerId, modelId);
	if (resolved) return resolved;

	const suggestion = separatorMatch(providerId, modelId);
	throw new Error(
		`[flue] Unknown model ID "${modelId}" for provider "${providerId}". ` +
			(suggestion ? `Did you mean "${suggestion}"? ` : '') +
			`Declared model IDs: ${listModelIds(providerId)}.`,
	);
}

/**
 * The one declared model ID that matches `modelId` when `-` and `.` count
 * as the same separator (`claude-sonnet-4.6` for `claude-sonnet-4-6`), or
 * `undefined` when none or several do.
 */
function separatorMatch(providerId: string, modelId: string): string | undefined {
	const normalize = (id: string) => id.replaceAll('.', '-');
	const wanted = normalize(modelId);
	const matches = models
		.getModels(providerId)
		.filter((model) => normalize(model.id) === wanted)
		.map((model) => model.id);
	return matches.length === 1 ? matches[0] : undefined;
}

function listModelIds(providerId: string): string {
	const ids = models.getModels(providerId).map((model) => model.id);
	if (ids.length === 0) return '(none)';
	const shown = ids.slice(0, 8).join(', ');
	return ids.length > 8 ? `${shown}, … (${ids.length} total)` : shown;
}

// ─── Built-in providers ─────────────────────────────────────────────────────

// The default provider set: every pi-ai built-in. Generated entries with a
// configured `providers` list import the listed factories instead and never
// call this function.

/**
 * Register every pi-ai built-in provider, skipping IDs that are already
 * registered so user `setProvider()` calls win regardless of ordering.
 */
export function registerDefaultProviders(): void {
	for (const provider of builtinProviders()) {
		if (!hasProvider(provider.id)) setProvider(provider);
	}
}

// ─── useModel ───────────────────────────────────────────────────────────────

const MODEL_OPTION_FIELDS = new Set(['thinkingLevel', 'compaction', 'stream', 'retry', 'maxTurns']);
/** The `useModel` options that are Pi Harness settings of the whole instance, so a delegate cannot set them. */
const HARNESS_SETTING_FIELDS = ['compaction', 'stream', 'retry'] as const;

/**
 * Declare the agent's model, `useModel('anthropic/claude-sonnet-4-6')`, and
 * its tuning. Required in a root agent render, and callable at most once per
 * render.
 */
export function useModel(model: string, options: UseModelOptions = {}): void {
	const frame = requireRenderFrame('useModel');
	if (frame.model !== undefined) {
		throw new Error(
			'[flue] useModel() was called twice in one render. An agent has one model; call useModel() exactly once (compute the specifier before the call if it depends on state).',
		);
	}
	if (typeof model !== 'string' || model.trim().length === 0) {
		throw new Error(
			"[flue] useModel() requires a model specifier string, like 'anthropic/claude-sonnet-4-6'.",
		);
	}
	if (!isRecord(options as unknown)) {
		throw new Error('[flue] useModel() options must be an object.');
	}
	assertKnownKeys(options, MODEL_OPTION_FIELDS, 'useModel() options');
	if (frame.kind === 'subagent') {
		const instanceWide = HARNESS_SETTING_FIELDS.filter((field) => options[field] !== undefined);
		if (instanceWide.length > 0) {
			throw new Error(
				`[flue] useModel() in a subagent render cannot set ${instanceWide.join(', ')}: these are settings of the whole instance. Declare them on the root agent's useModel().`,
			);
		}
	}
	assertThinkingLevel(options.thinkingLevel, 'useModel() options');
	assertCompaction(options.compaction, 'useModel() options');
	assertSettingsObject(options.stream, 'stream', 'useModel() options');
	assertSettingsObject(options.retry, 'retry', 'useModel() options');
	assertMaxTurns(options.maxTurns, 'useModel() options');
	frame.model = { ...options, specifier: model };
}

// ─── Field validation ─────────────────────────────────────────────────────

const VALID_THINKING_LEVELS = {
	off: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
} as const satisfies Record<ModelThinkingLevel, true>;

function assertThinkingLevel(value: ModelThinkingLevel | undefined, label: string): void {
	if (value !== undefined && !Object.hasOwn(VALID_THINKING_LEVELS, value)) {
		throw new Error(
			`[flue] ${label} thinkingLevel must be one of: ${Object.keys(VALID_THINKING_LEVELS).join(', ')}.`,
		);
	}
}

/** A plain object of Pi settings fields: `stream` options or `retry` policy fields. */
function assertSettingsObject(value: unknown, field: string, label: string): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		throw new Error(`[flue] ${label} ${field} must be an object.`);
	}
}

/** A positive integer, as Pi's `configure({ maxTurns })` accepts. */
function assertMaxTurns(value: unknown, label: string): void {
	if (value === undefined) return;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		throw new Error(`[flue] ${label} maxTurns must be a positive integer.`);
	}
}

/** `false`, or a plain object Pi merges over its compaction policy defaults. */
function assertCompaction(definition: UseModelOptions['compaction'], label: string): void {
	if (definition === undefined || definition === false) {
		return;
	}
	if (!isRecord(definition)) {
		throw new Error(`[flue] ${label} compaction must be a compaction policy object or \`false\`.`);
	}
}
