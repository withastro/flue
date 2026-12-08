/**
 * The subagent feature: `defineSubagent`, `generalSubagent`, `useSubagent`,
 * and its Pi bridge. The `task` tool delegates to a conversation the call
 * owns, running the delegate's own extension.
 *
 * Every declared delegate renders (in a subagent frame) into an extension of
 * its own: instructions, Flue tools, skills, the shared sandbox tools, and
 * its nested delegates' `task` tool. The extensions are installed with the
 * agent's but selected only by delegated conversations. A delegated
 * conversation also selects the root's `useExtension` extensions, so their
 * guards apply wherever the shared tools run; the root's own extension (its
 * instructions, tools, and finish hooks) stays out. Selection is by name, and
 * rendering happens with the agent's render, so a delegate's closures and the
 * inherited extensions read the values of the newest render.
 */

import type { Api, Model, ModelThinkingLevel } from '@earendil-works/pi-ai';
import {
	AssistantEntry,
	configure,
	defineExtension,
	defineTool,
	type Extension,
	type PromptSection,
	section,
	type ToolExecutionResult,
	type ToolRegistration,
} from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { assistantText } from './entries.ts';
import { answerInOwnedConversation, ownedConversation } from './harness.ts';
import { modelRef, resolveModel } from './model.ts';
import type { RenderHost } from './render.ts';
import { instructionSections, renderSubagent, requireRenderFrame } from './render.ts';
import { sandboxToolsOf } from './sandbox.ts';
import { skillParts } from './skill.ts';
import { bridgeTool, type ToolHost } from './tool.ts';
import type { SubagentDefinition } from './types.ts';
import { assertNonEmptyString, isRecord } from './util.ts';

/**
 * Validate a subagent definition. Shared between {@link defineSubagent}
 * (module-load time) and {@link useSubagent} (mount time) so a definition
 * can reach the mount site without passing through the helper.
 */
function assertSubagentDefinition(
	subagent: unknown,
	source: string,
): asserts subagent is SubagentDefinition {
	if (!isRecord(subagent)) {
		throw new Error(`[flue] ${source} requires an options object: { name, description, agent }.`);
	}
	const { name, description, agent } = subagent as Partial<SubagentDefinition>;
	assertNonEmptyString(name, `${source} name`);
	if (typeof description !== 'string' || description.trim().length === 0) {
		throw new Error(
			`[flue] ${source} "${name}" needs a non-empty description — it is the catalog line the model uses to decide when to delegate.`,
		);
	}
	if (typeof agent !== 'function') {
		throw new Error(
			`[flue] ${source} "${name}" needs \`agent\`: the agent function that defines the delegate (rendered when the model delegates to it).`,
		);
	}
}

/**
 * Validate a subagent definition and return it frozen, so one delegate can be
 * defined once and mounted from any agent with `useSubagent()`.
 */
export function defineSubagent(definition: SubagentDefinition): SubagentDefinition {
	assertSubagentDefinition(definition, 'defineSubagent()');
	return Object.freeze({
		name: definition.name,
		description: definition.description,
		agent: definition.agent,
	});
}

/**
 * The delegate function behind {@link generalSubagent}. Deliberately blank:
 * no instructions, no hooks. The child gets the filesystem context
 * discovered from its cwd (AGENTS.md, workspace skills), the environment's
 * own tools, and the parent's model — nothing else.
 */
function FlueGeneralAgent(): undefined {
	return undefined;
}

/**
 * A blank general-purpose delegate named `flue-general`: it shares the root
 * agent's sandbox tools and workspace context, and nothing else.
 */
export const generalSubagent: SubagentDefinition = defineSubagent({
	name: 'flue-general',
	description:
		'General-purpose agent for independent research, file exploration, and parallel work. ' +
		'Runs with a fresh context and the workspace tools; give it complete instructions in the prompt.',
	agent: FlueGeneralAgent,
});

/**
 * Declare a delegate the model can hand work to through the `task` tool. The
 * delegate's `agent` function renders in a subagent frame, where the
 * instance-scoped hooks throw.
 */
export function useSubagent(subagent: SubagentDefinition): void {
	const frame = requireRenderFrame('useSubagent');
	assertSubagentDefinition(subagent, 'useSubagent()');
	const { name } = subagent;
	if (frame.subagents.some((declared) => declared.name === name)) {
		throw new Error(
			`[flue] useSubagent() declared the subagent name "${name}" twice in one render. Each delegate declares once; share it from a single custom hook.`,
		);
	}
	frame.subagents.push(subagent);
}

/** How deep delegation nests: the root is 0, and an agent at this depth gets no `task` tool. */
const MAX_DELEGATION_DEPTH = 4;
const TASK_TOOL_NAME = 'task';
const DELEGATE_EXTENSION_PREFIX = 'flue:delegate';

interface SubagentParts {
	tools: ToolRegistration[];
	sections: PromptSection[];
	/** Installed in the registry, selected only by delegated conversations. */
	extensions: Extension[];
}

interface SubagentPartsOptions {
	/** What the delegates' tools read, and where the depth-cap warning goes. */
	host: ToolHost & Pick<RenderHost, 'warnOnce'>;
	/** The rendering agent declares a sandbox: delegates share Pi's coding tools and its workspace skills. */
	sandbox: boolean;
	/** Delegation depth of the declaring agent; the root is 0. */
	depth?: number;
	/** Extension-name path of the declaring agent, so same-named delegates at different levels stay distinct. */
	path?: string;
	/** The root's `useExtension` extensions, which every delegated conversation selects after its own. */
	inherited?: readonly Extension[];
}

interface Delegate {
	definition: SubagentDefinition;
	extension: Extension;
	/** The delegate's own `useModel()` declaration, resolved; absent, it inherits the caller's. */
	model?: { model: Model<Api>; thinkingLevel?: ModelThinkingLevel; maxTurns?: number };
}

export function subagentParts(
	subagents: readonly SubagentDefinition[],
	options: SubagentPartsOptions,
): SubagentParts {
	const depth = options.depth ?? 0;
	const { host } = options;
	if (subagents.length > 0 && depth >= MAX_DELEGATION_DEPTH) {
		host.warnOnce(
			`delegation-depth:${options.path ?? ''}`,
			`A delegate at "${options.path ?? ''}" declares subagents past the delegation depth of ${MAX_DELEGATION_DEPTH}; they are not mounted and it gets no task tool.`,
			{ depth, path: options.path ?? '' },
		);
	}
	if (subagents.length === 0 || depth >= MAX_DELEGATION_DEPTH) {
		return { tools: [], sections: [], extensions: [] };
	}
	const path = options.path ?? '';
	const extensions: Extension[] = [];
	const delegates = new Map<string, Delegate>();
	for (const definition of subagents) {
		const resolved = renderSubagent(definition);
		const name = `${path}/${definition.name}`;
		const nested = subagentParts(resolved.subagents, {
			...options,
			depth: depth + 1,
			path: name,
		});
		const skills = skillParts(resolved.skills, {
			workspace: options.sandbox,
			host,
		});
		const tools: ToolRegistration[] = [
			...resolved.tools.map((tool) => bridgeTool(tool, host)),
			...(sandboxToolsOf(options.sandbox) ?? []),
			...skills.tools,
			...nested.tools,
		];
		const sections: PromptSection[] = [
			...instructionSections(resolved.instructions),
			...skills.sections,
			...nested.sections,
		];
		const extension = defineExtension({
			name: `${DELEGATE_EXTENSION_PREFIX}${name}`,
			tools,
			sections,
		});
		extensions.push(...nested.extensions, extension);
		const declared = resolved.model;
		delegates.set(definition.name, {
			definition,
			extension,
			...(declared
				? {
						model: {
							model: resolveModel(declared.specifier),
							thinkingLevel: declared.thinkingLevel,
							maxTurns: declared.maxTurns,
						},
					}
				: {}),
		});
	}
	return {
		tools: [createTaskTool(delegates, options.inherited ?? [])],
		sections: [section('flue-agents', () => rosterText(delegates), { tag: false })],
		extensions,
	};
}

/** The "Available Agents" roster: how the model picks the `task` tool's `agent`. */
function rosterText(delegates: ReadonlyMap<string, Delegate>): string {
	const lines = [
		'## Available Agents',
		'',
		'You can delegate focused work to one of these agents with the `task` tool, naming the agent to use.',
		'',
	];
	for (const { definition } of delegates.values()) {
		lines.push(`- **${definition.name}** — ${definition.description}`);
	}
	return lines.join('\n');
}

const TaskParams = obj({
	description: opt(str({ description: 'Short human-readable label for the delegated work' })),
	prompt: str({
		description:
			'Complete instructions for the delegate. It starts with a fresh context and sees nothing of this conversation.',
	}),
	agent: str({
		minLength: 1,
		description: 'The agent to run the task with, from "Available Agents" in the system prompt.',
	}),
});

/**
 * The `task` tool. Its spec is static (the roster lives in the system
 * prompt), and `agent` resolves against the declared delegates at call time:
 * an unknown name answers with a factual miss, not an error result.
 */
function createTaskTool(
	delegates: ReadonlyMap<string, Delegate>,
	inherited: readonly Extension[],
): ToolRegistration {
	return defineTool({
		name: TASK_TOOL_NAME,
		description:
			'Delegate a focused task to an agent with its own context. Use it for independent research, file exploration, or parallel work. ' +
			"Only the delegate's final answer returns to this conversation. " +
			'The agents available are listed under "Available Agents" in the system prompt.',
		parameters: TaskParams,
		// A rerun after a crash finds the child it created and the prompt it submitted.
		replay: 'safe',
		async execute(args, api, context): Promise<ToolExecutionResult> {
			const delegate = delegates.get(args.agent);
			if (!delegate) {
				return {
					output: [{ type: 'text', text: undeclaredAgentText(args.agent, [...delegates.keys()]) }],
					details: { agent: args.agent, undeclared: true },
				};
			}
			const { extension, model } = delegate;
			// The delegate's extension and the root's `useExtension` extensions
			// replace the copied agent's selection, the root's after, as on the
			// root. A delegate that declares its model sets the model, thinking
			// level, and turn limit as a root's `useModel()` does; one that does
			// not keeps the copied agent's.
			const child = await ownedConversation(api, context, (tx, id) =>
				configure(tx, id, {
					extensions: [extension, ...inherited],
					...(model
						? {
								model: modelRef(model.model),
								thinkingLevel: model.thinkingLevel ?? null,
								maxTurns: model.maxTurns ?? null,
							}
						: {}),
				}),
			);
			// A UI watching this conversation can attach to the child.
			await api.details({ agent: args.agent, conversationId: child }, context);
			const handle = await api.conversation(child, context);
			if (!handle) throw new Error('[flue] invariant: the delegate conversation is missing.');
			const settled = await answerInOwnedConversation(
				handle,
				{ content: args.prompt, requestId: `flue.task:${api.taskId}` },
				context,
				(reason) => new Error(`Delegate "${args.agent}" did not answer (${reason}).`),
			);
			const answer = await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
			return {
				output: [{ type: 'text', text: assistantText(answer) }],
				details: { agent: args.agent, conversationId: child },
			};
		},
	});
}

function undeclaredAgentText(agent: string, available: readonly string[]): string {
	return (
		`No agent named "${agent}" is available. Available agents: ${available
			.map((name) => `"${name}"`)
			.join(', ')}. ` +
		'Delegate only to agents listed under "Available Agents" in the system prompt.'
	);
}
