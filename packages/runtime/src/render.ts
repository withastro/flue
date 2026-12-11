import {
	type Conversation,
	type Extension,
	type Harness,
	type JsonObject,
	type PromptSection,
	section,
	type ToolRegistration,
} from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { FlueClient } from '@flue/sdk';
import type { SandboxFactory, SandboxMemo } from './sandbox.ts';
import type {
	AgentDeclarations,
	AgentFunction,
	AgentProps,
	DeliveredMessage,
	FlueLogger,
	McpConnectionDefinition,
	PackagedSkillDirectory,
	SubagentDefinition,
	ToolDefinition,
	UseModelOptions,
} from './types.ts';
import { isThenable } from './util.ts';

/**
 * The render frame: the module-global slot Flue Hooks resolve against while
 * an agent function runs. Same discipline as Preact's `currentComponent` —
 * agent functions are synchronous, so a single slot never interleaves; it is
 * set for exactly the duration of one render, and hooks throw when it is
 * empty (called from tool `run` functions, lifecycle callbacks, or module
 * scope).
 *
 * All attachments land flat on the frame in call order — a custom hook is a
 * plain function, so hooks it calls record exactly as if the agent body had
 * called them directly.
 */

/**
 * What a root render reads from the instance hosting it, and the dispatcher
 * into it. Subagent frames carry none; the hooks that need it throw there.
 */
export interface RenderStateContext {
	/** Committed `usePersistentState` values as of this render. */
	snapshot: JsonObject;
	/** The agent instance id, threaded into the root agent function as `AgentProps.id`. */
	instanceId: string;
	/**
	 * The delivered message in front of the agent (`useDelivery`): the one
	 * being admitted, else the newest one the instance recorded. Absent only
	 * before the instance's first delivery.
	 */
	delivery?: DeliveredMessage;
	/**
	 * Instance-creation data (already schema-parsed when the agent declares
	 * an `initialData` schema), constant for the instance's life; read via
	 * `useInitialData()`. Absent when creation carried none.
	 */
	initialData?: unknown;
	/** Delivers a message to this instance (`useDispatch`). */
	dispatch: FlueClient['dispatch'];
	/** The instance's `useSandbox` memo and static pin, kept across renders in memory. */
	sandboxMemo: SandboxMemo;
}

/**
 * What is being rendered: a root agent with its instance context, or a
 * delegate's agent function rendered with each root render. Subagent frames
 * reject the hooks whose contracts are root-scoped (`usePersistentState` —
 * durable state is instance-scoped; `useSandbox` — delegates share the
 * parent environment).
 */
type RenderScope = { kind: 'agent'; state: RenderStateContext } | { kind: 'subagent' };

/**
 * What one render composes: the hook attachments of an agent function, in
 * call order. A subagent render leaves the root-only fields empty.
 */
export interface RenderedConfig {
	/**
	 * The instruction document's parts, joined with blank lines: the returned
	 * instruction when it is not blank, then `useInstruction()` contributions.
	 */
	instructions: string[];
	/** `useTool()` mounts. */
	tools: ToolDefinition[];
	/** `useSkill` mounts, packaged; names unique. */
	skills: PackagedSkillDirectory[];
	/** `useSubagent` declarations; names unique. */
	subagents: SubagentDefinition[];
	/** `useMcpConnection` declarations; names unique. */
	mcpConnections: McpConnectionDefinition[];
	/** `useExtension` mounts; names unique. */
	extensions: Extension[];
	/** The `useModel` declaration and its options; at most one per render. */
	model?: { specifier: string } & UseModelOptions;
	/** The `useSandbox` attachment; at most one per render. */
	sandbox?: SandboxFactory;
}

export type RenderFrame = RenderScope & RenderedConfig & RenderBookkeeping;

/** A root agent's render frame, the one carrying instance state. */
export type AgentRenderFrame = Extract<RenderFrame, { kind: 'agent' }>;

/** What a render tracks beside its config: the names it declared, and the boundary hooks the host runs. */
interface RenderBookkeeping extends AgentDeclarations {
	/** `usePersistentState` names declared this render; duplicates throw. */
	stateNames: Set<string>;
	/** `useDataWriter` names declared this render; duplicates throw. */
	dataPartNames: Set<string>;
}

let currentFrame: RenderFrame | undefined;

/** Whether an agent render is currently on the stack (setters must throw then). */
export function isRendering(): boolean {
	return currentFrame !== undefined;
}

/** Resolve the active render frame, or throw the outside-render error. */
export function requireRenderFrame(hookName: string): RenderFrame {
	if (!currentFrame) {
		throw new Error(
			`[flue] ${hookName}() was called outside an agent function. ` +
				'Flue Hooks compose an agent while it renders: call them synchronously in the agent function body (or in a custom hook it calls), not from tool `run` functions, lifecycle callbacks (`useAgentStart`, `useAgentFinish`), or module scope.',
		);
	}
	return currentFrame;
}

/**
 * Resolve the active render frame for a hook whose contract is root-scoped:
 * throws outside a render, and in a subagent render with
 * `[flue] <hookName>() is not available in a subagent render. <reason>`.
 */
export function requireAgentFrame(hookName: string, reason: string): AgentRenderFrame {
	const frame = requireRenderFrame(hookName);
	if (frame.kind === 'subagent') {
		throw new Error(`[flue] ${hookName}() is not available in a subagent render. ${reason}`);
	}
	return frame;
}

/** Run one synchronous render inside a fresh frame; always clears the slot. */
function renderWithFrame<T>(
	render: () => T,
	scope: RenderScope,
): { result: T; frame: RenderFrame } {
	if (currentFrame) {
		throw new Error(
			'[flue] Re-entrant agent render. An agent function must not invoke another agent function directly; compose shared behavior with custom hooks instead.',
		);
	}
	const frame: RenderFrame = {
		...scope,
		instructions: [],
		tools: [],
		stateNames: new Set(),
		dataPartNames: new Set(),
		responseStarts: [],
		responseFinishes: [],
		agentStarts: [],
		agentFinishes: [],
		skills: [],
		subagents: [],
		mcpConnections: [],
		extensions: [],
	};
	currentFrame = frame;
	try {
		return { result: render(), frame };
	} finally {
		currentFrame = undefined;
	}
}

/**
 * The instance hosting a render, as the render, its tools, and its hooks
 * read from and call back into it. `FlueInstance`
 * implements it.
 */
export interface RenderHost {
	readonly id: string;
	readonly log: FlueLogger;
	readonly harness: Harness;
	readonly root: Conversation;
	/**
	 * The largest record, in UTF-8 bytes, the instance's storage takes in one
	 * value: a delivered message's entry, or the instance document. Absent
	 * when the storage has no such limit.
	 */
	readonly maxRecordBytes?: number;
	/** Committed `usePersistentState` values (synchronous mirror). */
	state(): JsonObject;
	/** Creation data: the creating send's while it is admitted, else the committed value. */
	initialData(): unknown;
	/** The newest delivered message placed on the root. */
	delivery(): DeliveredMessage | undefined;
	/** This instance's own HTTP surface as an SDK client, in process (`useDispatch`). */
	readonly client: FlueClient;
	/** The instance's newest successful render, and where `harness.prompt()` installs its extension. */
	readonly rendered: RenderedView;
	/** The sandbox accessor lifecycle hooks receive, for `factory`'s sandbox; it throws without one. */
	hookSandbox(factory: SandboxFactory | undefined): Promise<() => ExecutionEnv>;
	/** Tools of the declared MCP servers whose connections have resolved. */
	mcpTools(definitions: readonly McpConnectionDefinition[]): readonly ToolRegistration[];
	/** Log a warning the first time this instance sees `key`; later calls with it do nothing. */
	warnOnce(key: string, message: string, attributes?: Record<string, unknown>): void;
}

/**
 * What a `harness.prompt()` reads of the current render, and where it
 * installs its scratch extension. `FlueAgentRegistry` implements it.
 */
export interface RenderedView {
	/** The model the current render declares, as Pi resolves it. */
	currentModel(): {
		provider: string;
		modelId: string;
		thinkingLevel: UseModelOptions['thinkingLevel'];
	};
	/** The sandbox tools the current render mounts, or `undefined` without a sandbox. */
	sandboxTools(): readonly ToolRegistration[] | undefined;
	/** The extensions the current render mounts with `useExtension`. */
	userExtensions(): readonly Extension[];
	/** Install an extension next to the agent's until the returned function runs. */
	install(extension: Extension): () => void;
}

/**
 * Run one render of a root agent function: invoke it with its props inside a
 * fresh frame, validate the returned instruction, and return the frame as the
 * rendered config, beside the lifecycle and response boundary declarations
 * the host runs. The whole config is hook-composed — `useModel` declares the
 * model and its tuning, `useSandbox` the environment; hooks validated each
 * value when it was declared. (A subagent's agent function never receives
 * props: a delegate runs in isolation from the parent; see
 * {@link renderSubagent}.)
 */
export function renderAgentFunction(
	agent: AgentFunction<AgentProps>,
	state: RenderStateContext,
): { config: RenderedConfig; declarations: AgentDeclarations } {
	const props: AgentProps = { id: state.instanceId };
	const { result, frame } = renderWithFrame(() => agent(props), { kind: 'agent', state });
	prependInstruction(result, frame);
	const { agentStarts, agentFinishes, responseStarts, responseFinishes } = frame;
	return {
		config: frame,
		declarations: { agentStarts, agentFinishes, responseStarts, responseFinishes },
	};
}

/**
 * Render a delegate's agent function into what it composes: instructions,
 * tools, skills, and nested delegates. Runs in its own frame, fresh per render —
 * closures read current values. Subagent frames reject the root-scoped
 * hooks (`usePersistentState`, `useSandbox`, `useDelivery`, …); nested `useSubagent` declarations
 * pass through for the delegate's own task tool, governed by the delegation
 * depth cap.
 */
export function renderSubagent(subagent: SubagentDefinition): RenderedConfig {
	const { result, frame } = renderWithFrame(subagent.agent as () => unknown, {
		kind: 'subagent',
	});
	prependInstruction(result, frame);
	return frame;
}

/**
 * Validate the agent function's return and put it first among the
 * instruction parts. A blank return counts as no instruction, the rule
 * useInstruction applies.
 */
function prependInstruction(result: unknown, frame: RenderFrame): void {
	assertAgentInstruction(result);
	if (result !== undefined && result.trim().length > 0) frame.instructions.unshift(result);
}

function assertAgentInstruction(value: unknown): asserts value is string | undefined {
	if (isThenable(value)) {
		throw new Error(
			'[flue] Agent functions must be synchronous. Move async work into tool `run` functions or lifecycle callbacks (`useAgentStart`, `useAgentFinish`).',
		);
	}
	if (value !== undefined && typeof value !== 'string') {
		throw new Error(
			'[flue] An agent returns its instruction string (or nothing). Everything else — model, sandbox, tools — is composed with hooks in the body.',
		);
	}
}

/**
 * Append raw instruction text for the current render, after the agent's
 * returned instruction. Throws outside an agent render.
 *
 * ```ts
 * export function Marketing() {
 *   useInstruction('Write in Acme voice: warm, concise.');
 *   return 'You draft marketing copy for Acme.';
 * }
 * ```
 */
export function useInstruction(text: string): void {
	const frame = requireRenderFrame('useInstruction');
	if (typeof text !== 'string' || text.trim().length === 0) {
		throw new Error('[flue] useInstruction() requires a non-empty string.');
	}
	frame.instructions.push(text);
}

/**
 * Every Flue-internal extension name starts with it (the agent, its
 * delegates, `harness.prompt()` calls), so `useExtension` rejects it.
 */
const RESERVED_EXTENSION_PREFIX = 'flue:';

/**
 * Mount a Pi Durable extension on the root agent: its tools, prompt sections,
 * hooks, and tasks join the agent for this render. Throws outside a root
 * agent render.
 */
export function useExtension(extension: Extension): void {
	const frame = requireAgentFrame(
		'useExtension',
		"Extensions mount on the root agent, and delegates select the root agent's extensions.",
	);
	if (!extension || typeof extension !== 'object' || typeof extension.name !== 'string') {
		throw new Error(
			'[flue] useExtension() requires a Pi Durable extension from `defineExtension(...)`.',
		);
	}
	if (extension.name.startsWith(RESERVED_EXTENSION_PREFIX)) {
		throw new Error(
			`[flue] The extension name "${extension.name}" is reserved: names starting with "${RESERVED_EXTENSION_PREFIX}" belong to Flue's own extensions.`,
		);
	}
	if (frame.extensions.some((mounted) => mounted.name === extension.name)) {
		throw new Error(
			`[flue] useExtension() mounted the extension name "${extension.name}" twice in one render. Each extension mounts once; share it from a single custom hook.`,
		);
	}
	frame.extensions.push(extension);
}

/**
 * The agent's instruction document as its prompt section; the root and every
 * delegate build it here.
 *
 * Flue keeps instructions as the first extension section rather than Pi's
 * agent `instructions` field: Pi renders that field last and tagged, which
 * would move the persona below every extension section; it copies the
 * field into task-owned child conversations, so delegates and scratch
 * prompts would inherit the root persona; and it stores the text once, so a
 * delegate would lose the live re-rendering a section gets on every render.
 */
export function instructionSections(instructions: readonly string[]): PromptSection[] {
	if (instructions.length === 0) return [];
	const document = instructions.join('\n\n');
	return [section('flue-instructions', () => document, { tag: false })];
}
