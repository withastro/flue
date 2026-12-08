/**
 * Transport-free execution bootstrap for `flue run <path>`.
 *
 * IMPORTANT — this module is NOT imported by the CLI process. It is loaded
 * through the same non-listening Vite server that loads the user's agent
 * module (see run-local.ts), so that every `@flue/runtime` specifier in the
 * execution graph — this bootstrap's, the agent module's, and the db
 * module's — resolves to exactly ONE on-disk copy of the runtime (the
 * project's install). The runtime keeps module-scoped registries (providers,
 * agent registration, the configured runtime), so a second copy silently
 * splits that state. The CLI ships this file as its own build entry
 * (`dist/run-bootstrap.mjs`) with `@flue/runtime/*` kept external for the
 * same reason.
 *
 * The bootstrap drives the real instance path: the shared
 * `assembleNodeAgentRuntime` assembly (registration, storage, runtime seed),
 * then the in-process `init()` client, whose `dispatch()`, `read()`,
 * `abort()` and `watch()` reach the instance through its HTTP surface as
 * any other client does. No listener is bound and no Hono app or channel is
 * created: the client's requests run in process.
 */

import type { Agent, AgentReply, DeliveredMessageInput, FlueStorage } from '@flue/runtime';
import { FlueApiError, type FlueClient, init } from '@flue/runtime';
import {
	AGENT_NAME_PATTERN,
	type AssembledNodeAgentRuntime,
	assembleNodeAgentRuntime,
	generateInstanceId,
	registerDefaultProviders,
} from '@flue/runtime/internal';
import { sqlite } from '@flue/runtime/node';
import type { ConversationView } from '@flue/sdk';

/** Follows one conversation while a send is answered. */
export interface FlueRunObserver {
	/**
	 * The conversation as it stood before the send, absent when the send
	 * creates the instance.
	 */
	baseline(view: ConversationView | undefined): void;
	/** Each view `watch()` yields while the send is answered, then the view once its reply settled. */
	update(view: ConversationView): void;
}

export interface FlueRunSessionOptions {
	/** Absolute path of the agent module; imported via {@link loadModule}. */
	agentModulePath: string;
	/**
	 * The module's agent export names, produced by scanning its source with
	 * the build scanner's export-shape rule (run-local.ts). Only these exports
	 * are agent candidates, so `flue run` and the build can never disagree
	 * about what is an agent.
	 */
	agentExports: readonly string[];
	/**
	 * Which agent to run, by name (`--name`). Without it the module must
	 * define exactly one agent.
	 */
	agentName?: string;
	/** Absolute path of the project's db entry, when one resolved. */
	dbModulePath?: string;
	/** Display name for the db entry in diagnostics (e.g. `src/db.ts`). */
	dbSource?: string;
	/**
	 * Directory of the default sqlite storage (one file per instance) used
	 * when no db entry resolves. Unlike the dev server's storage it is NEVER
	 * wiped — `--id` continuation across `flue run` invocations depends on it
	 * accumulating history.
	 */
	defaultStorageDir: string;
	/**
	 * Module loader used for the agent and db entries. Supplied by the CLI as
	 * `viteServer.ssrLoadModule` so user modules get the full transform
	 * pipeline (TS, markdown/skill imports) inside the single-runtime graph.
	 */
	loadModule: (path: string) => Promise<Record<string, unknown>>;
}

export interface FlueRunSubmitOptions {
	/** Follows the conversation's views while the send is answered. */
	observer?: FlueRunObserver;
	/** Instance-creation data; the seed, consulted only when this send creates. */
	initialData?: unknown;
	/** Names the message: a repeated key converges on the original submission. */
	requestId?: string;
	/**
	 * Abort intent (SIGINT). Aborting asks the instance to abort its work and
	 * keeps waiting until the aborted reply settles.
	 */
	signal?: AbortSignal;
}

export interface FlueRunSession {
	/** The agent's name: its `agentName` static, else its exported name. */
	readonly agentName: string;
	/** A fresh instance id, `instance_<ULID>`, as `init()` mints one. */
	generateInstanceId(): string;
	/** Submit one message to a conversation and wait for its reply to settle. */
	submit(
		conversationId: string,
		message: DeliveredMessageInput,
		options?: FlueRunSubmitOptions,
	): Promise<AgentReply>;
	/** Close every open instance and release the runtime. */
	close(): Promise<void>;
}

interface RunAgentCandidate {
	/** The agent's name: its durable identity, and what `--name` matches. */
	name: string;
	agent: Agent;
}

/**
 * The module's agents: the source scan (run-local.ts) decides which exports
 * qualify — the build scanner's export-shape rule, so classes and
 * factory-made functions never count — and each agent's name stays a runtime
 * read: the `agentName` static when set, else the exported name (the
 * function's own name for `default`, where 'default' names the slot).
 */
function listModuleAgents(
	agentModule: Record<string, unknown>,
	agentExports: readonly string[],
): RunAgentCandidate[] {
	const candidates: RunAgentCandidate[] = [];
	for (const exportName of agentExports) {
		const value = agentModule[exportName];
		// The evaluated namespace can only disagree with the source scan through
		// exotic runtime mutation; such an export is not a runnable agent.
		if (typeof value !== 'function') continue;
		const agent = value as Agent;
		const exportedName = exportName === 'default' ? (agent.name ?? '') : exportName;
		const name = typeof agent.agentName === 'string' ? agent.agentName : exportedName;
		candidates.push({ name, agent });
	}
	return candidates;
}

/**
 * Pick the agent to run: the module's single agent, or the one `--name`
 * names. Several agents without `--name` fail listing the choices — never a
 * silent guess (no default-export preference, no positional pick), because
 * the choice keys conversation storage.
 */
function selectRunAgent(
	agentModule: Record<string, unknown>,
	agentExports: readonly string[],
	agentName: string | undefined,
	modulePath: string,
): RunAgentCandidate {
	const candidates = listModuleAgents(agentModule, agentExports);
	if (candidates.length === 0) {
		throw new Error(
			`[flue] ${modulePath} exports no agents. Export a capitalized agent function, ` +
				`e.g. \`export function MyAgent() { … }\`.`,
		);
	}
	const names = candidates.map((candidate) => candidate.name).join(', ');
	if (agentName !== undefined) {
		const matches = candidates.filter((candidate) => candidate.name === agentName);
		if (matches.length === 0) {
			throw new Error(
				`[flue] --name ${JSON.stringify(agentName)} does not match an agent of ${modulePath}. ` +
					`Agents: ${names}.`,
			);
		}
		const selected = matches[0];
		if (matches.length > 1 || selected === undefined) {
			throw new Error(
				`[flue] --name ${JSON.stringify(agentName)} matches ${matches.length} agents of ${modulePath}. ` +
					`Give each a distinct \`agentName\`.`,
			);
		}
		return selected;
	}
	const only = candidates[0];
	if (candidates.length > 1 || only === undefined) {
		throw new Error(
			`[flue] ${modulePath} defines ${candidates.length} agents (${names}). ` +
				`Pick one with --name <agent>.`,
		);
	}
	return only;
}

/**
 * Validate the selected agent's name: it keys conversation storage.
 * Function names are trustworthy here: `flue run` never minifies user
 * modules.
 */
function assertRunAgentName(name: string, modulePath: string): string {
	if (!AGENT_NAME_PATTERN.test(name)) {
		throw new Error(
			`[flue] ${JSON.stringify(name)} is not a valid agent name (${modulePath}). ` +
				`Rename the exported function or assign \`MyAgent.agentName = '<name>'\`; ` +
				`agent names must match ${AGENT_NAME_PATTERN}.`,
		);
	}
	return name;
}

export async function createFlueRunSession(
	options: FlueRunSessionOptions,
): Promise<FlueRunSession> {
	const agentModule = await options.loadModule(options.agentModulePath);
	const selected = selectRunAgent(
		agentModule,
		options.agentExports,
		options.agentName,
		options.agentModulePath,
	);
	const agentName = assertRunAgentName(selected.name, options.agentModulePath);
	const agent = selected.agent;

	let storage: FlueStorage;
	if (options.dbModulePath !== undefined) {
		const dbModule = await options.loadModule(options.dbModulePath);
		storage = dbModule.default as FlueStorage;
	} else {
		storage = sqlite(options.defaultStorageDir);
	}

	// `flue run` always carries the full built-in provider catalog: it
	// loads only the agent module (never app.ts), and the `providers`
	// config narrowing is a server-build concern. Agent-module
	// setProvider() calls ran at import above and win by ID.
	registerDefaultProviders();

	// The shared runtime assembly the generated Node entry and `start()`
	// use: registration, instance storages, runtime seed. Instances open on
	// first contact; nothing touches storage here.
	// Error envelopes carry their `dev` prose: the CLI's audience is the local developer.
	const runtime: AssembledNodeAgentRuntime = assembleNodeAgentRuntime({
		agents: [{ agentName, agent }],
		storage,
		devMode: true,
	});

	return {
		agentName,
		generateInstanceId,
		submit: (conversationId, message, submitOptions = {}) =>
			submitAndSettle(init(agent, { id: conversationId }), message, submitOptions),
		close: () => runtime.close(),
	};
}

// ─── Submission + settlement ────────────────────────────────────────────────

/**
 * Dispatch one message, relay the conversation's views while it is
 * answered, and read the settled reply back: `dispatch()` + `read()`, with
 * `watch()` in between.
 */
async function submitAndSettle(
	client: FlueClient,
	message: DeliveredMessageInput,
	options: FlueRunSubmitOptions,
): Promise<AgentReply> {
	throwIfAborted(options.signal);
	const observer = options.observer;

	// What the conversation holds before this send is not presented: only what happens from here on is.
	observer?.baseline(await currentView(client));

	let abortRequested = false;
	const requestAbort = () => {
		if (abortRequested) return;
		abortRequested = true;
		// The aborted reply settles asynchronously; `read` below observes it.
		void client.abort().catch((error) => {
			console.error('[flue] Abort request failed:', error);
		});
	};

	const watching = new AbortController();
	let watched: Promise<void> | undefined;
	try {
		const receipt = await client.dispatch({
			message,
			...(options.initialData !== undefined ? { initialData: options.initialData } : {}),
			...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
		});
		if (options.signal?.aborted) requestAbort();
		options.signal?.addEventListener('abort', requestAbort, { once: true });

		// Attached once the send is admitted, so the instance exists. Each view is
		// the whole conversation, so nothing committed before attachment is lost.
		if (observer) watched = follow(client, observer, watching.signal);

		const reply = await client.read(receipt);

		if (observer) {
			// The settled view, so the output ends where the reply does.
			const settled = await currentView(client);
			watching.abort();
			if (settled) observer.update(settled);
		}
		return reply;
	} finally {
		options.signal?.removeEventListener('abort', requestAbort);
		watching.abort();
		await watched;
	}
}

/** Relay each view `watch()` yields until `signal` aborts. */
async function follow(
	client: FlueClient,
	observer: FlueRunObserver,
	signal: AbortSignal,
): Promise<void> {
	try {
		for await (const view of client.watch({ signal })) {
			if (signal.aborted) return;
			observer.update(view);
		}
	} catch (error) {
		// The live output is a convenience: the reply is read either way.
		if (!signal.aborted) console.error('[flue] Watching the conversation failed:', error);
	}
}

/** The conversation's view, or `undefined` while no instance exists at the address. */
async function currentView(client: FlueClient): Promise<ConversationView | undefined> {
	try {
		return await client.view();
	} catch (error) {
		if (error instanceof FlueApiError && error.type === 'agent_instance_not_found')
			return undefined;
		throw error;
	}
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}
