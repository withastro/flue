/**
 * `start()` — the Node bootstrap for running Flue outside a generated server
 * entry: standalone scripts (`node ./scripts/report.ts`) and user test
 * suites. The CLI's `flue run` shares the same assembly (`./runtime.ts`)
 * with module loading layered on top.
 *
 * One process holds at most one Flue runtime (the runtime keeps module-scoped
 * registries — see `configureFlueRuntime`), so `start()` refuses to run where
 * a runtime is already configured: inside a Flue server, `init()`/`dispatch()`
 * work directly and no bootstrap is needed.
 *
 * It also holds the instance storages `start()` defaults to and `/node`
 * exports: `memory()`, `sqlite()`, `jsonl()`. They are the Node-only imports
 * (`node:fs`, `pi-durable`'s Node storages), so they stay out of `./runtime.ts`.
 */

import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Provider } from '@earendil-works/pi-ai';
import { MemoryStorage, type Storage } from '@earendil-works/pi-durable';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { agentNameOf, type FlueAgentRegistration } from '../identity.ts';
import { getFlueRuntime } from '../instance-http.ts';
import { registerDefaultProviders, setProvider } from '../model.ts';
import type { Agent, FlueStorage, InstanceAddress } from '../types.ts';
import { assembleNodeAgentRuntime, instanceKey } from './runtime.ts';

/**
 * A configured `start()` entry, for when the bare function isn't enough:
 * a name override (inline/anonymous functions in tests).
 */
export interface StartAgentConfig {
	/** The agent function. */
	agent: Agent;
	/**
	 * Name override for this runtime, which keys the agent's storage. Defaults to
	 * the agent's own name.
	 */
	agentName?: string;
}

export type StartAgentEntry = Agent | StartAgentConfig;

export interface StartOptions {
	/**
	 * The agents this runtime serves: agent functions, or `{ agent, agentName? }`
	 * entries when a name override is needed.
	 */
	agents: readonly StartAgentEntry[];
	/** Where instances live. Defaults to `memory()`, which keeps nothing after the process exits. */
	db?: FlueStorage;
	/** The Pi providers to register. Omitted, every Pi built-in is registered. */
	providers?: readonly Provider[];
}

/** A started Flue runtime. Stop it when the script is done. */
export interface Flue {
	/** Close every open instance; unfinished work resumes when its storage is next opened. */
	stop(): Promise<void>;
	[Symbol.asyncDispose](): Promise<void>;
}

/**
 * Configure the Flue runtime in a Node process without a generated server,
 * for standalone scripts and tests; afterwards `init()` and `dispatch()` work.
 * Throws when a runtime is already configured.
 *
 * ```ts
 * await using flue = await start({ agents: [Reporter], db: sqlite('./data') });
 * const reporter = init(Reporter);
 * const reply = await reporter.read(await reporter.dispatch('Produce the report.'));
 * ```
 */
export async function start(options: StartOptions): Promise<Flue> {
	if (getFlueRuntime() !== undefined) {
		throw new Error(
			'[flue] start() found an already-configured Flue runtime in this process. ' +
				'Inside a Flue server, init()/dispatch() work directly — start() is only for ' +
				'standalone scripts and tests, and one process holds one runtime.',
		);
	}
	if (!Array.isArray(options?.agents) || options.agents.length === 0) {
		throw new Error('[flue] start() requires at least one agent: start({ agents: [MyAgent] }).');
	}
	const registrations: FlueAgentRegistration[] = options.agents.map((record) =>
		normalizeStartAgentEntry(record),
	);

	// Same default provider set a generated server entry registers. Custom
	// providers registered with setProvider() before start() are preserved.
	// Passing `providers` replaces the default set entirely — even an empty
	// array skips registerDefaultProviders(), registering nothing.
	if (options.providers === undefined) {
		registerDefaultProviders();
	} else {
		for (const provider of options.providers) setProvider(provider);
	}

	const assembled = assembleNodeAgentRuntime({
		agents: registrations,
		storage: options.db ?? memory(),
	});

	return {
		stop: () => assembled.close(),
		[Symbol.asyncDispose]: () => assembled.close(),
	};
}

function normalizeStartAgentEntry(record: StartAgentEntry): FlueAgentRegistration {
	if (typeof record === 'function') {
		return { agentName: agentNameOf(record, 'start'), agent: record };
	}
	if (!record || typeof record !== 'object' || typeof record.agent !== 'function') {
		throw new Error(
			'[flue] start() agents entries must be agent functions or { agent, agentName? } records.',
		);
	}
	return {
		agentName: record.agentName ?? agentNameOf(record.agent, 'start'),
		agent: record.agent,
	};
}

// ─── Storages ─────────────────────────────────────────────────────────

/**
 * In-memory instances, for tests and throwaway runs: nothing survives the
 * process. A storage reopened in the same process keeps its contents.
 */
export function memory(): FlueStorage {
	const storages = new Map<string, MemoryStorage>();
	return {
		open(address) {
			let storage = storages.get(instanceKey(address));
			if (!storage) {
				storage = new ResidentMemoryStorage();
				storages.set(instanceKey(address), storage);
			}
			return storage;
		},
		async exists(address) {
			return storages.has(instanceKey(address));
		},
	};
}

/**
 * A `MemoryStorage` that a closing Harness leaves usable: its contents are
 * the instance, so the next Harness over it reopens the same instance.
 */
class ResidentMemoryStorage extends MemoryStorage {
	override async close(): Promise<void> {}
}

/** One SQLite file per instance: `<directory>/<agent>/<id>.sqlite`. */
export function sqlite(directory: string): FlueStorage {
	const file = (address: InstanceAddress) =>
		join(directory, fileSegment(address.agentName), `${fileSegment(address.id)}.sqlite`);
	return {
		async open(address): Promise<Storage> {
			await mkdir(join(directory, fileSegment(address.agentName)), { recursive: true });
			return openNodeSqliteStorage(file(address));
		},
		async exists(address) {
			return pathExists(file(address));
		},
	};
}

/** One append-only JSONL directory per instance: `<directory>/<agent>/<id>/`. */
export function jsonl(directory: string, options: { fsync?: boolean } = {}): FlueStorage {
	const dir = (address: InstanceAddress) =>
		join(directory, fileSegment(address.agentName), fileSegment(address.id));
	return {
		async open(address): Promise<Storage> {
			await mkdir(dir(address), { recursive: true });
			return openNodeJsonlStorage(dir(address), BACKGROUND_CONTEXT, options);
		},
		async exists(address) {
			return pathExists(dir(address));
		},
	};
}

/** Whether `path` exists; any failure to find out reads as absent. */
async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/** A path segment no id can escape: `/`, `.`, and other specials are percent-encoded. */
function fileSegment(value: string): string {
	return encodeURIComponent(value).replaceAll('.', '%2E').replaceAll('*', '%2A');
}
