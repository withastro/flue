/**
 * Agent names.
 *
 * THE AGENT IS THE FUNCTION. An agent's name is its durable identity: the
 * slug that keys durable storage (the instance storages on Node, the
 * Durable Object class on Cloudflare). It is the function's `agentName`
 * static, else the function's own name (`fn.name`).
 *
 * The `'use agent'` transform stamps the static for every agent export
 * (`Fn.agentName ??= '<literal>'`), so a minified build keeps the
 * source-level name. Without the transform (`flue run`, unit tests,
 * `start()` scripts) no minifier runs and `fn.name` is safe.
 *
 * App membership is an {@link AgentSet}, built by {@link registerFlueAgents}
 * from the full scanned agent set (or `start()`'s agents) and carried by the
 * configured runtime. A registration may name a function differently from
 * its static (`start()`'s `{ agent, agentName }` entry, the CLI's exported
 * name); the set holds that name, keyed by the function value.
 */

import { AgentNotRegisteredError } from './errors.ts';
import type { Agent } from './types.ts';

/** One registered agent: the function joined to its name. */
export interface FlueAgentRegistration {
	/** The agent's name. Keys durable storage; matches {@link AGENT_NAME_PATTERN}. */
	agentName: string;
	agent: Agent;
}

/** An application's agents, keyed by name. The configured runtime carries one. */
export interface AgentSet {
	/** The registered agents, in registration order. */
	readonly agents: readonly FlueAgentRegistration[];
	/** The agent registered under `agentName`. */
	get(agentName: string): Agent | undefined;
	/** The name under which this exact function value is registered, if it is. */
	agentNameOf(agent: unknown): string | undefined;
}

/**
 * Agent names key durable storage everywhere (Durable Object class +
 * binding names on Cloudflare, conversation storage slugs on Node), so they
 * are restricted to predictable identifier-ish shapes: PascalCase function
 * names (`IssueTriage`) and kebab-case overrides (`issue-triage`) both
 * match, and in particular no `:` (URL addressing reserves a single
 * namespace segment). `@flue/vite`'s agent-scan imports it for build-time
 * enforcement.
 */
export const AGENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/;

/**
 * Build the application's agent set (the scanned `'use agent'` modules) for
 * the runtime that serves it. Called by the generated bootstrap; a
 * dev-reload bootstrap builds a new set for its new runtime.
 *
 * Not public API — exposed via `@flue/runtime/internal` for generated code.
 */
export function registerFlueAgents(records: readonly FlueAgentRegistration[]): AgentSet {
	const byName = new Map<string, Agent>();
	const byAgent = new Map<Agent, string>();
	for (const record of records) {
		assertAgentFunction(record?.agent, 'registerFlueAgents');
		assertAgentName(record?.agentName);
		if (byName.has(record.agentName)) {
			throw new Error(
				`[flue] Duplicate agent name "${record.agentName}". ` +
					'Agent names derive from function names (or their `agentName` static override) and must be unique.',
			);
		}
		const registered = byAgent.get(record.agent);
		if (registered !== undefined) {
			throw new Error(
				`[flue] Agents "${registered}" and "${record.agentName}" are the same function value. ` +
					'Each registered agent must be a distinct function.',
			);
		}
		byName.set(record.agentName, record.agent);
		byAgent.set(record.agent, record.agentName);
	}
	return {
		agents: [...byName].map(([agentName, agent]) => ({ agentName, agent })),
		get: (agentName) => byName.get(agentName),
		agentNameOf: (agent) => byAgent.get(agent as Agent),
	};
}

/**
 * The name `agent` carries itself: its `agentName` static, else its
 * function name. Throws naming the `api` that needed it when `agent` is not
 * a function, when it is anonymous with no `agentName` static, and when the
 * name does not match {@link AGENT_NAME_PATTERN}.
 */
export function agentNameOf(agent: unknown, api: string): string {
	assertAgentFunction(agent, api);
	const agentName = agent.agentName ?? agent.name;
	if (agentName === '') {
		throw new Error(
			`[flue] ${api}() could not resolve a name for this agent: the function is ` +
				'anonymous and carries no agentName static. Name the function (or assign ' +
				"`fn.agentName = '<name>'`).",
		);
	}
	assertAgentName(agentName);
	return agentName;
}

/**
 * The name `agent` is registered under in `agents`, or an
 * `AgentNotRegisteredError` naming the function's own name.
 */
export function registeredAgentName(agents: AgentSet, agent: unknown, api: string): string {
	const agentName = agents.agentNameOf(agent);
	if (agentName === undefined) {
		throw new AgentNotRegisteredError({ agent: agentNameOf(agent, api) });
	}
	return agentName;
}

/** Throw naming `api` unless `value` is a function: the agent IS the function. */
function assertAgentFunction(value: unknown, api: string): asserts value is Agent {
	if (typeof value !== 'function') {
		throw new Error(
			`[flue] ${api}() requires an agent function — the agent IS the function. ` +
				"Export a capitalized function from a 'use agent' module (there is no wrapper to call).",
		);
	}
}

function assertAgentName(agentName: unknown): asserts agentName is string {
	if (typeof agentName !== 'string' || !AGENT_NAME_PATTERN.test(agentName)) {
		throw new Error(
			`[flue] Agent name "${String(agentName)}" is invalid. Agent names must match ${AGENT_NAME_PATTERN} ` +
				'(a function name like "IssueTriage", or a kebab-case override like "issue-triage").',
		);
	}
}
