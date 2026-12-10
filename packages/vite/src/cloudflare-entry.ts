/**
 * Generator for the Cloudflare Worker entry, served as the
 * `virtual:flue/worker` module (the Worker's `entrypoint`, contributed by
 * `flueWorkerConfig()`). The sibling `@cloudflare/vite-plugin` resolves the
 * entrypoint through Vite's plugin pipeline in both dev and build, so no file is
 * written to disk; bare imports (`agents`, `@flue/runtime/*`) in the
 * generated code resolve against the user's project root. The module is
 * generated per project rather than shipped as a bootstrap inside
 * `@flue/vite` because its content is project-specific: it imports the
 * user's `app.ts` (and optional `cloudflare.ts`) plus every scanned
 * `'use agent'` module. It is deliberately thin: the per-agent Durable
 * Object class and the Worker-side runtime are real, tested code in
 * `@flue/runtime` (`createFlueAgentClass`, `createCloudflareRuntime`); the
 * generated module joins the scanned `'use agent'` set to those factories
 * and injects the `agents` package, which stays out of the runtime's own
 * import graph.
 */
import * as path from 'node:path';
import { escapePath } from 'tinyglobby';
import type { AgentScanResult } from './agent-scan.ts';

export interface GenerateCloudflareEntryOptions {
	/** Absolute path of the user's `app.*` entry. */
	readonly appEntry: string;
	/** Absolute path of the user's `cloudflare.*` entry, if any. */
	readonly cloudflareEntry: string | undefined;
	/** The scanned `'use agent'` module set. */
	readonly agents: readonly AgentScanResult[];
	/**
	 * The configured provider IDs, or `undefined` for the all-built-ins
	 * default. The list is exhaustive: the `cloudflare` Workers AI binding
	 * provider is emitted only when the list is omitted or names it.
	 */
	readonly providers: readonly string[] | undefined;
	/**
	 * The classes the effective `worker.exports` declares as live Durable
	 * Objects (from flueWorkerConfig()). A Durable Object class `cloudflare.ts`
	 * exports must be one of them; omitted means none is declared.
	 */
	readonly declaredDurableObjects?: readonly string[];
}

/** Posix-normalize a path for embedding in generated import specifiers. */
function importPath(filePath: string): string {
	return JSON.stringify(filePath.replace(/\\/g, '/'));
}

export interface CloudflareEntryOptimizeDepsOptions extends GenerateCloudflareEntryOptions {
	/** The Vite project root, which `optimizeDeps.entries` globs resolve against. */
	readonly root: string;
	/**
	 * Whether `@flue/runtime` is a `node_modules` install. A workspace-linked
	 * runtime is served as source, so pre-bundling its subpaths would split it
	 * into two copies.
	 */
	readonly runtimeInstalled: boolean;
	/**
	 * Whether `agents` resolves from the project root; otherwise the entry
	 * imports `@flue/vite`'s own copy (see cloudflare-agents-resolver.ts).
	 */
	readonly projectReachesAgents: boolean;
}

/**
 * Dependency-optimizer options for the Worker environment whose `main` is
 * the virtual entry. Vite scans only entry files that exist on disk, so it
 * never reads the generated module: without these, every dependency is
 * discovered while the Worker loads, and each batch re-optimizes and
 * reloads. `entries` hands the scanner the real files the generated entry
 * imports; `include` covers the bare imports only the generated code makes.
 */
export function cloudflareEntryOptimizeDeps(options: CloudflareEntryOptimizeDepsOptions): {
	entries: string[];
	include: string[];
} {
	const { root, appEntry, cloudflareEntry, agents, providers } = options;
	const files = new Set([
		appEntry,
		...(cloudflareEntry ? [cloudflareEntry] : []),
		...agents.map((agent) => agent.filePath),
	]);
	const entries = [...files].map((file) =>
		escapePath(path.relative(root, file).replace(/\\/g, '/')),
	);

	const agentsPrefix = options.projectReachesAgents ? '' : '@flue/vite > ';
	const include = [`${agentsPrefix}agents`, `${agentsPrefix}agents/harness/pi`];
	if (options.runtimeInstalled) {
		include.push('@flue/runtime', '@flue/runtime/internal', '@flue/runtime/cloudflare/internal');
		if (providers === undefined || providers.includes('cloudflare')) {
			include.push('@flue/runtime/cloudflare');
		}
		for (const id of new Set(providers ?? [])) {
			if (id === 'cloudflare') continue;
			include.push(`@flue/runtime > @earendil-works/pi-ai/providers/${id}`);
		}
	}
	return { entries, include };
}

export function generateCloudflareEntry(options: GenerateCloudflareEntryOptions): string {
	const { appEntry, cloudflareEntry, agents, providers } = options;
	const includeBindingProvider = providers === undefined || providers.includes('cloudflare');

	// One import per module file; one entry (and one DO class) per agent.
	const filePaths = [...new Set(agents.map((agent) => agent.filePath))];
	const varByPath = new Map(
		filePaths.map((filePath, index) => [filePath, `__flue_agent_module_${index}__`]),
	);
	const agentVar = (filePath: string) => varByPath.get(filePath) as string;
	const agentAccess = (agent: AgentScanResult) =>
		`${agentVar(agent.filePath)}[${JSON.stringify(agent.exportName)}]`;

	const agentImports = filePaths
		.map((filePath) => `import * as ${agentVar(filePath)} from ${importPath(filePath)};`)
		.join('\n');

	const scannedAgentEntries = agents
		.map(
			(agent) =>
				`\t{ agentName: ${JSON.stringify(agent.agentName)}, agent: ${agentAccess(agent)} },`,
		)
		.join('\n');

	const agentClassEntries = agents
		.map((agent) => `\t${JSON.stringify(agent.agentName)}: ${JSON.stringify(agent.className)},`)
		.join('\n');

	const agentClassExports = agents
		.map((agent) =>
			[
				`export const ${agent.className} = createFlueAgentClass({`,
				`\tAgent,`,
				`\tPiHarness,`,
				`\tagent: ${agentAccess(agent)},`,
				`\tagentName: ${JSON.stringify(agent.agentName)},`,
				`\tclassName: ${JSON.stringify(agent.className)},`,
				`\ttracing: piHarnessTracing,`,
				`});`,
			].join('\n'),
		)
		.join('\n\n');

	const userCloudflareImport = cloudflareEntry
		? `import * as userCloudflareModule from ${importPath(cloudflareEntry)};\nexport * from ${importPath(cloudflareEntry)};`
		: '';
	const userCloudflareValue = cloudflareEntry ? 'userCloudflareModule' : '{}';
	const reservedCloudflareExportNames = agents.map((agent) => agent.className);
	const declaredDurableObjects = options.declaredDurableObjects ?? [];

	return `// Auto-generated by @flue/vite (target: cloudflare). Do not edit.
/* eslint-disable */
// @ts-nocheck
import { DurableObject, env, exports as workerExports } from 'cloudflare:workers';
import { Agent } from 'agents';
import { PiHarness } from 'agents/harness/pi';
import { setProvider } from '@flue/runtime';
import {
	configureErrorRendering,
	configureFlueRuntime,
	hasProvider,
	registerFlueAgents,
} from '@flue/runtime/internal';
import { createCloudflareRuntime, createFlueAgentClass } from '@flue/runtime/cloudflare/internal';
${
	includeBindingProvider
		? "import { cloudflareBindingProvider } from '@flue/runtime/cloudflare';"
		: ''
}
import userApp from ${importPath(appEntry)};
${userCloudflareImport}
${agentImports}
// The configured (or default) built-in provider set.
import 'virtual:flue/providers';
${
	includeBindingProvider
		? `
// ─── Workers AI binding provider ────────────────────────────────────────────
// User \`app.ts\` imports are hoisted above this body, so a user-supplied
// \`setProvider(...)\` with the \`cloudflare\` ID runs first; the guard below
// preserves it. The default routes through Cloudflare's default AI Gateway;
// pass \`gateway\` options to cloudflareBindingProvider to name another.

if (!hasProvider('cloudflare')) {
	setProvider(cloudflareBindingProvider({ binding: env.AI }));
}
`
		: ''
}

// ─── Registration ───────────────────────────────────────────────────────────
// The scan IS the registration: every 'use agent' agent joins the app.
// \`createAgentRouter()\` mounts in app.ts are pure routers over this set,
// which the runtime seed below carries.

const agents = registerFlueAgents([
${scannedAgentEntries}
]);

// ─── cloudflare.ts composition ──────────────────────────────────────────────

const userCloudflare = ${userCloudflareValue};
const reservedCloudflareExportNames = new Set(${JSON.stringify(reservedCloudflareExportNames)});
// The live Durable Object classes cloudflare.config.ts declares in
// worker.exports, embedded when this entry is generated: the Worker's own
// \`exports\` has no namespaces yet while a built Worker evaluates this
// module's top level.
const declaredDurableObjects = new Set(${JSON.stringify(declaredDurableObjects)});
for (const name of Object.keys(userCloudflare)) {
	if (name === 'default') continue;
	if (reservedCloudflareExportNames.has(name)) {
		throw new Error('[flue] cloudflare.ts export "' + name + '" conflicts with a Flue-generated Worker export. Rename the authored export.');
	}
	// A Durable Object class with no worker.exports entry deploys without a
	// namespace: its export is then a bare class, and every call into it
	// fails at runtime.
	const value = userCloudflare[name];
	if (
		typeof value === 'function' &&
		value.prototype instanceof DurableObject &&
		!declaredDurableObjects.has(name)
	) {
		throw new Error('[flue] cloudflare.ts exports the Durable Object class "' + name + '", but cloudflare.config.ts declares no namespace for it. Add it to worker.exports: ' + name + ": exports.durableObject({ storage: 'sqlite' }).");
	}
}
const cloudflareHandlers = 'default' in userCloudflare ? userCloudflare.default : {};
if (typeof cloudflareHandlers !== 'object' || cloudflareHandlers === null || Array.isArray(cloudflareHandlers)) {
	throw new Error('[flue] cloudflare.ts default export must be an object containing non-HTTP Worker handlers.');
}
if ('fetch' in cloudflareHandlers) {
	throw new Error('[flue] cloudflare.ts default export must not define fetch. Use app.ts for custom HTTP handling.');
}
// The agents SDK's PiHarness \`tracing\` option, from cloudflare.ts's \`piHarness\`
// export, passed through to each agent class unchanged.
const piHarnessTracing = userCloudflare.piHarness?.tracing;

// ─── Per-agent Durable Object classes ───────────────────────────────────────
// Each class hosts one agent instance per object (the object's name is the
// instance id) on the agents SDK's PiHarness, which wakes an evicted object
// to finish its work.

${agentClassExports}

// ─── Runtime seed ───────────────────────────────────────────────────────────
// Worker code (app.ts routes, dispatch(), init(), channels, cloudflare.ts
// handlers) reaches an instance through its agent class's namespace on the
// Worker's own exports; flueWorkerConfig() declares each class there, so no
// env binding is needed.

const agentClasses = {
${agentClassEntries}
};

configureErrorRendering({ devMode: import.meta.env.DEV });
configureFlueRuntime(
	createCloudflareRuntime({
		agents,
		namespace(agentName) {
			const namespace = workerExports[agentClasses[agentName]];
			if (!namespace) {
				throw new Error('[flue] Agent "' + agentName + '" has no Durable Object namespace in the exports of this Worker.');
			}
			return namespace;
		},
	}),
);

// ─── App composition ────────────────────────────────────────────────────────
// User-supplied app.ts. Its default export owns the entire request pipeline —
// the worker just verifies a fetch method exists and pipes through.

const flueApp = userApp;
if (!flueApp || typeof flueApp.fetch !== 'function') {
	throw new Error(
		'[flue] app.ts default export must be a Hono app or an object with a fetch(request, env, ctx) method.'
	);
}

export default {
	...cloudflareHandlers,
	fetch(request, env, ctx) {
		return flueApp.fetch(request, env, ctx);
	},
};
`;
}
