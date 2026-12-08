import type { Context } from '@earendil-works/chord/context';
import type { ImageContent, Message, ModelThinkingLevel, Usage } from '@earendil-works/pi-ai';
import type {
	CompactionPolicy,
	ConversationRetryPolicy,
	ConversationStreamOptions,
	ModelRef,
	Storage,
	TaskId,
	ToolControl,
	ToolExecutionApi,
	ToolExecutionResult,
	ToolRegistration,
} from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { AuthProvider, McpFetch } from '@earendil-works/pi-mcp';
import type { DeliveredMessage } from '@flue/sdk';
import type { StandardSchemaV1 } from './standard-schema.ts';

export type {
	DeliveredAttachment,
	DeliveredMessage,
	DeliveredMessageInput,
	DispatchReceipt,
	DispatchRequest,
} from '@flue/sdk';

// ─── Skill ──────────────────────────────────────────────────────────────────

/** A packaged skill accepted by `useSkill()`: a `SKILL.md` import or a `defineSkill(...)` result. */
export interface SkillReference {
	readonly __flueSkillReference: true;
	readonly name: string;
	readonly description: string;
}

/**
 * An inline skill authored in code, accepted by `defineSkill()` and
 * `useSkill()`: the equivalent of a skill directory.
 */
export interface SkillDefinition {
	readonly name: string;
	/** Catalog line — what the skill does and when to use it. */
	readonly description: string;
	/** The skill's content: the `SKILL.md` body loaded on activation. */
	readonly instructions: string;
	/** Supporting text resources, keyed by path relative to the skill root. */
	readonly files?: Readonly<Record<string, string>>;
}

/** A skill registered with an agent: a packaged {@link SkillReference} or an inline {@link SkillDefinition}. */
export type Skill = SkillReference | SkillDefinition;

// ─── Agent Runtime Configuration ────────────────────────────────────────────

/** A delegate declared with `useSubagent()`, selected by the model through the `task` tool. */
export interface SubagentDefinition {
	/** Catalog name the model uses to select this delegate on the `task` tool. */
	name: string;
	/** Catalog line — how the model decides when to delegate to this agent. */
	description: string;
	/**
	 * The delegate's agent function; its `useModel()` call, when present, sets the
	 * delegate's model.
	 */
	agent: AgentFunction;
}

// ─── Agent functions (Flue Hooks) ────────────────────────────────────────────

/**
 * A plain function whose hooks attach the agent's capabilities
 * and whose returned string, if any, is its instruction. It must return
 * synchronously.
 */
export type AgentFunction<TProps = void> = TProps extends void
	? // biome-ignore lint/suspicious/noConfusingVoidType: tools-only agent bodies have no return statement; `void` keeps them assignable.
		() => string | undefined | void
	: // biome-ignore lint/suspicious/noConfusingVoidType: same as above, props form.
		(props: TProps) => string | undefined | void;

/** Props the runtime passes to the root agent function; a subagent's agent function gets none. */
export interface AgentProps {
	/**
	 * This agent instance's id: the `:id` URL segment, a `dispatch()` or `init()`
	 * id, or `flue run --id`.
	 */
	id: string;
}

/**
 * Optional properties of an agent function that the runtime reads without
 * running it.
 *
 * ```ts
 * export function IssueTriage() {
 *   useModel('anthropic/claude-opus-4-6');
 *   return 'Triage the bound issue.';
 * }
 * IssueTriage.agentName = 'issue-triage';
 * IssueTriage.initialData = v.object({ issue: v.pipe(v.number(), v.integer()) });
 * ```
 */
export interface AgentStatics {
	/**
	 * The agent's name, its durable identity. Defaults to the function's own
	 * name; must be a string literal in `'use agent'` modules.
	 */
	agentName?: string;
	/**
	 * A Standard Schema for instance-creation data, validated when a delivery
	 * creates the instance.
	 */
	initialData?: StandardSchemaV1;
	/**
	 * Where the Cloudflare target places this agent's instances, each a
	 * Durable Object. Other targets ignore it.
	 */
	cloudflare?: AgentCloudflarePlacement;
}

/**
 * Durable Object placement for an agent's instances on the Cloudflare target.
 *
 * ```ts
 * export function Support() {
 *   useModel('anthropic/claude-sonnet-4-6');
 *   return 'Help the customer.';
 * }
 * Support.cloudflare = { locationHint: 'apac' };
 * ```
 */
export interface AgentCloudflarePlacement {
	/** The region (`'apac'`, `'weur'`, ...) to create a new instance's Durable Object near. */
	locationHint?: string;
}

/**
 * An agent: an agent function plus its optional {@link AgentStatics}, accepted
 * by `init()`, `dispatch()`, `createAgentRouter()`, and `start()`.
 */
export type Agent = AgentFunction<AgentProps> & AgentStatics;

// ─── Flue Harness ───────────────────────────────────────────────────────────

export interface FlueLogger {
	info(message: string, attributes?: Record<string, unknown>): void;
	warn(message: string, attributes?: Record<string, unknown>): void;
	error(message: string, attributes?: Record<string, unknown>): void;
}

/**
 * The model surface a `harness: true` tool receives: `prompt()` runs in a
 * scratch conversation the tool call owns.
 */
export interface FlueHarness {
	/**
	 * Run a model request in the harness conversation. Pass `options.result`
	 * to require validated structured data, resolved as `response.data`.
	 */
	prompt<S extends StandardSchemaV1>(
		text: string,
		options: PromptOptions<S> & { result: S },
	): Promise<PromptResultResponse<StandardSchemaV1.InferOutput<S>>>;
	prompt(text: string, options?: PromptOptions): Promise<PromptResponse>;
}

/** What `harness.prompt()` resolves with. */
export interface PromptResponse {
	/**
	 * The answering assistant message's text; for a `result` prompt, every
	 * assistant message's text.
	 */
	text: string;
	/** Pi's usage, summed over the call's assistant messages and tool results. */
	usage: Usage;
	/** Model selected for the operation. */
	model: ModelRef;
}

/**
 * The `harness.prompt()` response of a prompt with `options.result`. `T` is
 * the `result` schema's output.
 */
export interface PromptResultResponse<T> extends PromptResponse {
	/** Validated structured data inferred from the `result` schema. */
	data: T;
}

/** All option fields are scoped to the duration of the `harness.prompt()` call. */
export interface PromptOptions<S extends StandardSchemaV1 | undefined = undefined> {
	/** A schema for structured data the call must produce, resolved as `response.data`. */
	result?: S;
	/** Model specifier override for this operation. */
	model?: string;
	/** Reasoning-effort override for this call. */
	thinkingLevel?: ModelThinkingLevel;
	/** Cancels the call, which rejects with an `AbortError`. */
	signal?: AbortSignal;
	/** Image blocks sent after the prompt text, as pi-ai `ImageContent`. */
	images?: ImageContent[];
}

// ─── Lifecycle ──────────────────────────────────────────────────────────────

/** The context a `useResponseStart` callback receives. */
export interface ResponseStartContext {
	readonly metadata: Record<string, unknown>;
	readonly log: FlueLogger;
}

/**
 * The response a finish hook sees: its Pi messages, ending with the answer the
 * model just yielded.
 */
export interface AgentResponse {
	readonly messages: readonly Message[];
}

/** The context a `useResponseFinish` callback receives. */
export interface ResponseFinishContext {
	readonly metadata: Record<string, unknown>;
	readonly response: AgentResponse;
	readonly log: FlueLogger;
}

/**
 * A response boundary callback: returns a plain object to deep-merge onto the
 * response message's metadata, or nothing. Boundary hooks are synchronous
 * observers — a returned promise throws.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: a boundary callback may observe without attaching metadata — a bare no-return body is legal, which `| undefined` alone would reject.
export type ResponseMetadataCallback<TCtx> = (ctx: TCtx) => Record<string, unknown> | void;

/** The signal `ctx.append` accepts: a `kind: 'signal'` delivered message (see `useAgentFinish`). */
export type AgentAppendMessage = Extract<DeliveredMessage, { kind: 'signal' }>;

/**
 * The context a `useAgentStart` callback receives. Reading `sandbox` throws when
 * the agent declares none.
 */
export interface AgentStartContext {
	readonly append: (message: AgentAppendMessage) => void;
	readonly sandbox: ExecutionEnv;
	/** The callback's Pi context. Pass it to `sandbox` methods. */
	readonly context: Context;
	readonly log: FlueLogger;
}

/**
 * The context a `useAgentFinish` callback receives: the `useAgentStart` surface
 * plus the response.
 */
export interface AgentFinishContext extends AgentStartContext {
	readonly response: AgentResponse;
}

// ─── Tools ──────────────────────────────────────────────────────────────────

/**
 * A tool's `input` schema: a Standard Schema of an object that the model can
 * read as JSON Schema.
 */
export type ToolInputSchema = StandardSchemaV1<Record<string, unknown>, unknown>;
/** A tool's `structuredOutput` schema; JSON Schema support as for {@link ToolInputSchema}. */
export type ToolStructuredOutputSchema = StandardSchemaV1<any, NonNullable<unknown> | null>;

/**
 * The context passed to a tool's `run`. The definition's `input`, `harness`,
 * `sandbox`, and `replay: 'safe'` add `data`, `harness`, `sandbox`, and `memo`.
 */
export type ToolContext<
	TInput extends ToolInputSchema | undefined,
	THarness extends boolean | undefined = undefined,
	TReplay extends ToolRegistration['replay'] = undefined,
	TSandbox extends boolean | undefined = undefined,
> = {
	/**
	 * The provider's id for the call being executed; not unique across a
	 * conversation, so key side effects on `taskId`.
	 */
	readonly toolCallId: string;
	/**
	 * The Pi task running this call: unique to it and kept across a rerun, so
	 * derive deduplication keys from it.
	 */
	readonly taskId: TaskId;
	/**
	 * The call's Pi context: its `abortSignal` fires when the call is aborted.
	 * Pass it to `sandbox` methods.
	 */
	readonly context: Context;
	/** The host's log (the console); the model and clients never see it. */
	readonly log: FlueLogger;
} & (TInput extends ToolInputSchema
	? { readonly data: StandardSchemaV1.InferOutput<TInput> }
	: Record<never, never>) &
	// Non-distributive on purpose: for the default `boolean | undefined` the
	// harness property is absent, so generic ToolDefinition consumers see the
	// base context.
	([THarness] extends [true] ? { readonly harness: FlueHarness } : Record<never, never>) &
	([TReplay] extends ['safe']
		? {
				/** Pi's memo for this call: named values a rerun after a crash reads back. */
				readonly memo: ToolExecutionApi['memo'];
			}
		: Record<never, never>) &
	([TSandbox] extends [true] ? { readonly sandbox: ExecutionEnv } : Record<never, never>);

/**
 * What a tool's `run` returns: Pi's tool result fields. `output` is what the
 * model reads; `structuredOutput` is what programs calling the tool receive.
 */
export type ToolResult<S extends ToolStructuredOutputSchema | undefined = undefined> = Pick<
	ToolExecutionResult,
	'output'
> & { readonly control?: Pick<ToolControl, 'terminate'> } & (S extends ToolStructuredOutputSchema
		? | { readonly structuredOutput: StandardSchemaV1.InferInput<S>; readonly isError?: false }
			| { readonly structuredOutput?: StandardSchemaV1.InferInput<S>; readonly isError: true }
		: { readonly structuredOutput?: never; readonly isError?: boolean });

// A bare string is text for the model: `return 'done'` means
// `return { output: [{ type: 'text', text: 'done' }] }`. It exists only
// without a `structuredOutput` schema, whose value a string cannot carry. The
// sugar rides a distributive conditional (rather than a standalone union
// member) so TypeScript can still measure the type parameter's variance: a
// concrete ToolDefinition must stay assignable to the generic default.
type ToolRunReturn<S extends ToolStructuredOutputSchema | undefined> =
	S extends ToolStructuredOutputSchema ? ToolResult<S> : ToolResult | string;

export interface ToolDefinition<
	TInput extends ToolInputSchema | undefined = ToolInputSchema | undefined,
	TStructuredOutput extends ToolStructuredOutputSchema | undefined =
		ToolStructuredOutputSchema | undefined,
	THarness extends boolean | undefined = boolean | undefined,
	TReplay extends ToolRegistration['replay'] = ToolRegistration['replay'],
	TSandbox extends boolean | undefined = boolean | undefined,
> {
	readonly name: string;
	readonly description: string;
	/** A schema for the call's arguments, which `run` receives as `data`. Omitted, the tool takes none. */
	readonly input?: TInput;
	/** A schema for the result's `structuredOutput`, the value programs calling the tool receive. */
	readonly structuredOutput?: TStructuredOutput;
	/** Give this tool model calls: `run` receives `harness`. */
	readonly harness?: THarness;
	/**
	 * Give this tool the agent's sandbox: `run` receives `sandbox`. Reading it
	 * throws when the agent has none.
	 */
	readonly sandbox?: TSandbox;
	/**
	 * Pi's `replay`: `'safe'` reruns a call a crash interrupted, and `run`
	 * receives `memo`. Default `'unsafe'`.
	 */
	readonly replay?: TReplay;
	// `| void` only without a `structuredOutput` schema: returning nothing is
	// the empty result (also inside a promise, so a wrapper may return another
	// tool's `run`). A declared schema keeps requiring the real return:
	// forgetting it there is a bug the type should still catch.
	run(
		context: ToolContext<TInput, THarness, TReplay, TSandbox>,
	):
		| ToolRunReturn<TStructuredOutput>
		| Promise<ToolRunReturn<TStructuredOutput>>
		| (TStructuredOutput extends undefined
				? void | Promise<ToolRunReturn<TStructuredOutput> | void>
				: never);
}

export type ToolInput<TTool extends ToolDefinition> =
	TTool extends ToolDefinition<infer TInput, any, any>
		? TInput extends ToolInputSchema
			? StandardSchemaV1.InferInput<TInput>
			: never
		: never;

export type ToolStructuredOutput<TTool extends ToolDefinition> =
	TTool extends ToolDefinition<any, infer TStructuredOutput, any>
		? TStructuredOutput extends ToolStructuredOutputSchema
			? StandardSchemaV1.InferOutput<TStructuredOutput>
			: unknown
		: never;

// ─── MCP ────────────────────────────────────────────────────────────────────

/** Bearer credential for an MCP server: a static token, or Pi's MCP `AuthProvider`. */
export type McpAuth = string | AuthProvider;

/**
 * One MCP server, as `defineMcpConnection(...)` and `useMcpConnection(...)`
 * consume it.
 */
export interface McpConnectionDefinition {
	/** Server name: the `mcp__<server>__` namespace of its adapted tools. */
	name: string;
	/** Streamable HTTP MCP server endpoint. */
	url: string | URL;
	/** Bearer credential, sent as `Authorization: Bearer <token>` on every request. */
	auth?: McpAuth;
	/** Static headers sent on every MCP request. For credentials, prefer `auth`. */
	headers?: Record<string, string>;
	/** Custom fetch implementation used by the MCP transport. */
	fetch?: McpFetch;
	/** MCP request timeout in milliseconds. Defaults to Pi's 30 seconds. */
	requestTimeoutMs?: number;
	/** Allowlist of the server's tool names to mount. Omit to mount every listed tool. */
	tools?: string[];
	/**
	 * When `true`, a failed connection mounts no tools instead of rejecting the
	 * delivery. Default `false`.
	 */
	optional?: boolean;
}

// ─── Storage ────────────────────────────────────────────────────────────────

// Where agent instances live. One instance is one Pi Durable `Storage` (the
// same isolation a Durable Object gives each instance on Cloudflare), so a Flue
// database is a factory of Pi storages keyed by instance address. Any storage
// passing Pi's `registerStorageConformance` suite works.

/** One agent instance's address. */
export interface InstanceAddress {
	agentName: string;
	id: string;
}

/** Opens each agent instance's Pi storage. `db.ts` default-exports one. */
export interface FlueStorage {
	/** Open (creating when absent) the instance's storage. One process owns it until it closes. */
	open(address: InstanceAddress): Storage | Promise<Storage>;
	/** Whether the instance's storage exists, without creating it. */
	exists(address: InstanceAddress): Promise<boolean>;
}

// ─── Validation ─────────────────────────────────────────────────────────────

/**
 * One validation failure from a tool-arguments schema, in Standard Schema's
 * issues shape (https://standardschema.dev). `path` segments are the property
 * keys leading to the failing value.
 */
export interface ValidationIssue {
	readonly message: string;
	readonly path?: readonly PropertyKey[];
}

/** Model-call tuning accepted alongside the model specifier. */
export interface UseModelOptions {
	/** Default reasoning effort. Individual operations may override this value. */
	thinkingLevel?: ModelThinkingLevel;
	/**
	 * Pi's compaction policy fields to set over its defaults, or `false` to
	 * disable automatic compaction.
	 */
	compaction?: false | Partial<CompactionPolicy>;
	/** Pi's provider stream options for every model request. */
	stream?: ConversationStreamOptions;
	/** Pi's generation retry policy fields to set over its defaults. */
	retry?: Partial<ConversationRetryPolicy>;
	/** Pi's turn limit: the most tool rounds one run takes. Unset, no limit. */
	maxTurns?: number;
}

/** A render's lifecycle and response boundary callbacks, each in declaration order. */
export interface AgentDeclarations {
	/** `useAgentStart` callbacks. */
	agentStarts: ((ctx: AgentStartContext) => void | Promise<void>)[];
	/** `useAgentFinish` callbacks. */
	agentFinishes: ((ctx: AgentFinishContext) => void | Promise<void>)[];
	/** `useResponseStart` callbacks. */
	responseStarts: ResponseMetadataCallback<ResponseStartContext>[];
	/** `useResponseFinish` callbacks. */
	responseFinishes: ResponseMetadataCallback<ResponseFinishContext>[];
}

/**
 * A skill in the form the runtime serves it: the catalog entry, the
 * `SKILL.md` body as `instructions`, and the supporting files keyed by path
 * relative to the skill root (`SKILL.md` itself is not among them).
 */
export interface PackagedSkillDirectory {
	readonly name: string;
	readonly description: string;
	readonly instructions: string;
	/** Supporting files' text, keyed by path relative to the skill root. */
	readonly files: Readonly<Record<string, string>>;
}
