/**
 * The Node application bootstrap, loaded through the Vite graph as
 * `virtual:flue/server`.
 *
 * This is the CLI's generated-entry template
 * (packages/cli/src/lib/build-plugin-node.ts `generateRuntimeEntryPoint`)
 * ported to a real, testable module. Instead of codegen splices it consumes
 * Flue's virtual modules: the user's app (`virtual:flue/app`), the optional
 * storage (`virtual:flue/db`), and the scanned `'use agent'` set
 * (`virtual:flue/agents`).
 *
 * The registered agent set comes from the scan — `createAgentRouter()`
 * mounts in app.ts are pure routers over it. There is no handler registry on
 * this surface: mounting is the dispatch.
 */
import { scannedAgents } from 'virtual:flue/agents';
import userApp from 'virtual:flue/app';
import userStorage from 'virtual:flue/db';
// Registers the configured (or default) provider set; user `setProvider()`
// calls in app.ts win over it regardless of evaluation order.
import 'virtual:flue/providers';
import type { Agent, FlueStorage } from '@flue/runtime';
import type { FlueAgentRegistration } from '@flue/runtime/internal';
import { assembleNodeAgentRuntime } from '@flue/runtime/internal';
import { memory, sqlite } from '@flue/runtime/node';
import { serve } from '@hono/node-server';
import type {
	FlueNodeServer,
	LoadedFlueNodeApplication,
	LoadFlueNodeApplicationOptions,
	StartFlueNodeServerOptions,
} from '../types.ts';

export type {
	FlueNodeServer,
	LoadedFlueNodeApplication,
	LoadFlueNodeApplicationOptions,
	StartFlueNodeServerOptions,
} from '../types.ts';

/** Build the name-keyed registration records from the scanned agent set. */
function createAgentRegistrations(): FlueAgentRegistration[] {
	return scannedAgents.map(({ agentName, agent }) => ({
		agentName,
		agent: agent as Agent,
	}));
}

export async function loadFlueNodeApplication(
	options: LoadFlueNodeApplicationOptions = {},
): Promise<LoadedFlueNodeApplication> {
	const runtimeEnv = options.env ?? process.env;
	const isLocalMode = options.local === true;

	// ─── Persistence ──────────────────────────────────────────────
	// db.ts's storage, or the Node default: in memory, process lifetime.
	// Under local dev, FLUE_DEV_STORAGE_DIR points the default at a
	// directory so conversations survive reloads (the dev server resets it
	// on each cold start); ignored outside local mode.
	const storage: FlueStorage =
		userStorage !== undefined
			? (userStorage as FlueStorage)
			: isLocalMode && runtimeEnv.FLUE_DEV_STORAGE_DIR
				? sqlite(runtimeEnv.FLUE_DEV_STORAGE_DIR)
				: memory();

	// ─── Runtime assembly ─────────────────────────────────────────
	// The scan IS the registration: every 'use agent' module joins the app,
	// replacing any previous registration wholesale (reload-safe). The
	// runtime is seeded before app.ts serves, so routers mounted during its
	// evaluation read the configuration when requests arrive. Instances open
	// on first contact; nothing touches storage at boot.
	const runtime = assembleNodeAgentRuntime({
		agents: createAgentRegistrations(),
		storage,
		devMode: isLocalMode,
	});

	// ─── App composition ──────────────────────────────────────────
	// The user's app.ts default export owns the entire request pipeline.
	const flueApp = userApp;
	if (!flueApp || typeof flueApp.fetch !== 'function') {
		await runtime.close();
		throw new Error(
			'[flue] app.ts default export must be a Hono app or an object with a fetch(request) method.',
		);
	}

	return {
		fetch: (request: Request, env?: unknown) => flueApp.fetch(request, env),
		// Closing an instance interrupts its running work without settling it;
		// the work resumes when the instance's storage is next opened.
		stop: () => runtime.close(),
	} satisfies LoadedFlueNodeApplication;
}

export async function startFlueNodeServer(
	options: StartFlueNodeServerOptions = {},
): Promise<FlueNodeServer> {
	const application = await loadFlueNodeApplication(options);
	const port = options.port ?? 3000;
	let resolveReady!: () => void;
	let rejectReady!: (error: unknown) => void;
	const ready = new Promise<void>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});
	const server = serve(
		{
			fetch: application.fetch,
			port,
			...(options.hostname ? { hostname: options.hostname } : {}),
			serverOptions: { requestTimeout: 0 },
		},
		() => {
			if (!options.quiet) console.log(`[flue] Server listening on http://localhost:${port}`);
			options.onReady?.();
			resolveReady();
		},
	) as import('node:http').Server;
	const onServerError = (error: Error) => rejectReady(error);
	const onAbort = () => {
		server.closeAllConnections();
		server.close();
		rejectReady(options.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
	};
	server.once('error', onServerError);
	options.signal?.addEventListener('abort', onAbort, { once: true });
	if (options.signal?.aborted) onAbort();
	try {
		await ready;
	} catch (error) {
		server.closeAllConnections();
		server.close();
		await application.stop();
		throw error;
	} finally {
		server.off('error', onServerError);
		options.signal?.removeEventListener('abort', onAbort);
	}
	let stopping: Promise<void> | undefined;
	return {
		async stop() {
			if (stopping) return stopping;
			stopping = (async () => {
				const errors: unknown[] = [];
				const httpClosed = new Promise<void>((resolve) =>
					server.close((error) => {
						if (error) errors.push(error);
						resolve();
					}),
				);
				try {
					await application.stop();
				} catch (error) {
					errors.push(error);
				}
				server.closeAllConnections();
				await httpClosed;
				if (errors.length === 1) throw errors[0];
				if (errors.length > 1)
					throw new AggregateError(errors, '[flue] Node server shutdown failed.');
			})();
			return stopping;
		},
		closeSync() {
			server.closeAllConnections();
			server.close();
		},
	};
}
