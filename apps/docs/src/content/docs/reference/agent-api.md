---
title: Agent API
description: Agent functions and statics, dispatch(), init(), start(), onReport(), HTTP routing, the harness, and the defineTool, defineSkill, defineSubagent, and MCP helpers.
lastReviewedAt: 2026-10-17
---

This page documents the agent function contract, every export of `@flue/runtime` (plus the `/node` and `/routing` subpaths) that addresses, runs, or serves an agent, and the helpers that author the resources agents mount. The hooks an agent function calls while it renders are documented in the [Agent Hooks API](/docs/reference/agent-hooks-api/).

Other parts of the `@flue/runtime` surface have their own reference pages:

- [Errors](/docs/reference/errors/) — the exported error classes.
- [Provider API](/docs/reference/provider-api/) — the `providers` config, `setProvider()`, and `cloudflareBindingProvider()`.
- [Sandbox Adapter API](/docs/reference/sandbox-api/) — `SandboxFactory`, `ExecutionEnv`, `SandboxDriver`, `bash()`, `sandboxFromDriver()`, and `local()`.
- [Data Persistence API](/docs/reference/data-persistence-api/) — `FlueStorage` and the built-in storages.
- [HTTP Protocol](/docs/reference/http-protocol/) — the HTTP surface `createAgentRouter()` serves.

## Agent functions

```ts
type AgentFunction<TProps = void> = TProps extends void
  ? () => string | undefined | void
  : (props: TProps) => string | undefined | void;

type Agent = AgentFunction<AgentProps> & AgentStatics;
```

An agent is a plain synchronous function. Hooks called in its body attach capabilities; the returned string is its instruction. Every API on this page that takes an agent (`dispatch()`, `init()`, `createAgentRouter()`, `start()`) takes the function value itself.

- The function must return synchronously. Returning a promise throws `[flue] Agent functions must be synchronous.`
- The return value must be a string or `undefined`; anything else throws. A body with no `return` statement is legal.
- The instruction is composed from the returned string, then each [`useInstruction()`](/docs/reference/agent-hooks-api/#useinstruction) text, joined with blank lines.
- The runtime renders the function at every Pi task phase; see [Rendering and the rules of hooks](/docs/reference/agent-hooks-api/#rendering-and-the-rules-of-hooks).
- An agent function that directly invokes another agent function throws `[flue] Re-entrant agent render.`

## `AgentProps`

```ts
interface AgentProps {
  id: string;
}
```

Props the runtime passes to the root agent function. `id` is the agent instance's id: the `:id` URL segment, the `id` of a `dispatch()` or `init()` call, or `flue run --id`. A subagent's agent function is called with no arguments.

## The `'use agent'` directive

```ts
'use agent';

export function TriageAgent() {
  // ...
}
```

`'use agent'` is a string-literal directive as the first statement of a module. At build time, the `flue()` Vite plugin scans the source root for directive modules and registers **every exported function with a capitalized name** as an agent. Registration makes an agent addressable by `dispatch()` and `init()`; HTTP exposure is a separate [`createAgentRouter()`](#createagentrouter) mount.

An agent's **name** is its identity: it keys the agent's storage (`FlueStorage` addresses on Node, the Durable Object class on Cloudflare). It is the [`agentName` static](#agent-statics) when the function has one, else the function's own `name`. In a `'use agent'` module the build assigns the source-level name to `agentName` when the module does not assign it, so a minified bundle keeps the name.

- Names must match `/^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/`. Invalid names throw at registration.
- Duplicate names in the registered set throw. Registering one function value under two names throws.

Outside a built application, [`start()`](#start) and [`flue run`](/docs/cli/run/) register agents explicitly.

## Agent statics

```ts
interface AgentStatics {
  agentName?: string;
  initialData?: StandardSchemaV1;
  cloudflare?: { locationHint?: string };
}
```

Properties of the agent function that the runtime reads without running it:

```ts
export function IssueTriage() {
  /* ... */
}
IssueTriage.agentName = 'issue-triage';
IssueTriage.initialData = v.object({ issue: v.pipe(v.number(), v.integer()) });
```

- `agentName` — the name override. Must match the name pattern; an invalid value throws when the name is resolved. In a `'use agent'` module it must be a string literal, and after the build it holds the agent's name either way.
- `initialData` — a [schema](#schemas) for instance-creation data, validated when a delivery creates the instance. A mismatch, including absence unless the schema accepts `undefined`, rejects the creating delivery with an [`invalid_request`](/docs/reference/errors/#invalidrequesterror) error. The validated output is recorded and returned by [`useInitialData()`](/docs/reference/agent-hooks-api/#useinitialdata). A value that is not a Standard Schema throws.
- `cloudflare` — where the Cloudflare target places the agent's instances: the `locationHint` each instance's Durable Object is created with. The hint is best-effort and read only when an object is created, so changing it leaves existing instances where they are. Other targets ignore it. See [Placing instances](/docs/guide/cloudflare-target/#placing-instances).

## `DeliveredMessage`

```ts
type DeliveredMessage =
  | {
      kind: 'user';
      body: string;
      attachments?: DeliveredAttachment[];
      metadata?: Record<string, JsonValue>;
    }
  | {
      kind: 'signal';
      type: string;
      body: string;
      attributes?: Record<string, string>;
      tagName?: string;
    };

type DeliveredMessageInput = string | DeliveredMessage;

type DeliveredAttachment = ImageContent & { filename?: string };
```

The input shape of every delivery surface: `dispatch()`, the [`FlueClient`](/docs/sdk/flue-client/) `init()` returns, [`useDispatch()`](/docs/reference/agent-hooks-api/#usedispatch), and `POST /:id`. These types come from `@flue/sdk` and are re-exported by `@flue/runtime`. Where a `DeliveredMessageInput` is accepted, a bare string is shorthand for `{ kind: 'user', body }`. Admission validates the message on every surface; a malformed message, including one with a field its `kind` does not define, is rejected as `invalid_request`.

- `kind: 'user'` — the model sees `body` as a user message text block, followed by one image block per attachment. Attachments are `{ type: 'image', data, mimeType, filename? }` with `mimeType` one of `image/jpeg`, `image/png`, `image/gif`, or `image/webp`, and base64 `data` whose leading bytes are that type's file signature; a message's attachments together carry at most 4,718,592 characters of `data` (4.5 MiB, Pi's image size limit); any other attachment is rejected at admission. `filename` is stored but not sent to the model.
  - `metadata` — the host's own data about the message, such as the transport that admitted it or its author: a JSON object, stored with the message and returned by [`useDelivery()`](/docs/reference/agent-hooks-api/#usedelivery) and in the conversation's [`UserConversationMessage`](/docs/sdk/conversation-messages/#userconversationmessage). The model never sees it.
- `kind: 'signal'` — the model sees one text block: `<tagName type="<type>" <attributes…>>\n<body>\n</tagName>`, with `tagName` defaulting to `signal` and `body` and attribute values XML-escaped.
  - `type` — caller-defined event type, non-empty.
  - `body` — a plain string.
  - `attributes` — a string-to-string map, rendered as XML attributes after `type`.
  - `tagName` — must match `/^[A-Za-z_][A-Za-z0-9_.-]*$/`.
- The delivery is one input submission, placed in the transcript as a `flue.message` entry whose model message is what the model sees. An idle conversation places it at once; a busy one queues it in the inbox and places it at a boundary, one waiting message per boundary, oldest first, so it enters the transcript when the agent reaches it. With `whenBusy: 'followUp'` (the default) that boundary is the end of the running response, and the message starts its own; with `whenBusy: 'steer'` it is the next tool-round boundary, and the message joins the running response. Agent code reads it with [`useDelivery()`](/docs/reference/agent-hooks-api/#usedelivery).

## `dispatch()`

```ts
function dispatch(
  agent: Agent,
  request: DispatchRequest & { id: string },
  options?: RequestOptions,
): Promise<DispatchReceipt>;

interface DispatchRequest {
  message: DeliveredMessageInput;
  initialData?: unknown;
  requestId?: string;
  whenBusy?: 'steer' | 'followUp';
}
```

Deliver one message to one agent instance: shorthand for `init(agent, { id }).dispatch(request, options)`. `RequestOptions` is the SDK's per-request options type, re-exported as a type from `@flue/runtime`. Resolves with the [`DispatchReceipt`](#dispatchreceipt) once the instance has admitted the message; it does not wait for the agent's answer. To wait for the reply, pass the receipt to `init(agent, { id }).read()`.

- `id`: the instance id, a non-empty string. A delivery to an id with no instance creates it: the instance exists once its first message is admitted.
- `message`: the delivered message.
- `initialData`: creation data, applied only when this delivery creates the instance. Ignored when it continues an existing instance. The recorded value, after the agent's `initialData` schema when it has one, must be strict JSON (plain objects, arrays, strings, finite numbers, booleans, `null`); anything else, such as a `Date` or an `undefined` property, rejects the delivery as `invalid_request` before any hook runs.
- `requestId`: a deduplication key: dispatching twice with the same `requestId` admits once. Non-empty, at most 256 characters, scoped to the instance. A repeat delivery with the same key returns the original submission's receipt and admits nothing, so a retried job that creates an instance converges on its first delivery instead of sending it again.
- `whenBusy`: Pi's busy behavior, for a message delivered while the agent is answering. `'followUp'` (the default) waits for the running response to finish, then starts its own response. `'steer'` joins the running response at its next tool-round boundary, so the model reads the message before it answers, and the message settles with that response. Any other value rejects the delivery as `invalid_request`. An idle instance starts a response either way.
- `options.signal`: cancels the delivery request, as on every `FlueClient` method.

Errors:

- A non-function `agent` rejects with `[flue] dispatch() requires an agent function`, and an anonymous function with no `agentName` static rejects with `[flue] dispatch() could not resolve a name for this agent`. A missing or blank `id` rejects with `[flue] dispatch() requires a non-empty instance id.`
- An agent that is not registered with the application rejects with [`AgentNotRegisteredError`](/docs/reference/errors/#agentnotregisterederror). A call before a runtime is configured rejects with a plain `[flue]` error. Generated servers configure the runtime; scripts call [`start()`](#start).
- Admission failures reject with [`FlueApiError`](/docs/reference/errors/#flueapierror): `invalid_request`, a missing `useModel()`, a failed required MCP connection, or a throwing `useAgentStart` or `useResponseStart` callback.

## `DispatchReceipt`

```ts
interface DispatchReceipt {
  submissionId: SubmissionId;
}
```

- `submissionId`: Pi's `SubmissionId` for the admitted input, a positive integer. A delivery that repeats a `requestId` gets the original submission's receipt.

## `init()`

```ts
function init(agent: Agent, options?: InitOptions): FlueClient;

interface InitOptions {
  id?: string;
}
```

```ts
import { init } from '@flue/runtime';

const reporter = init(Reporter, { id: `nightly-${date}` });
const receipt = await reporter.dispatch({
  message: 'Produce the nightly report.',
  initialData: { date },
});
const reply = await reporter.read(receipt);
```

The [`FlueClient`](/docs/sdk/flue-client/) for one agent instance, from inside the application: the same client `createFlueClient({ url })` returns, with the same `dispatch()`, `read()`, `abortSubmission()`, `abort()`, `view()`, `watch()`, and `entries()`. Its requests run in process against the instance's HTTP surface through the configured runtime, with no network hop. They do not pass through the application's `app.ts` routes or middleware, so route-level auth does not apply to them. Failures reject with the same [`FlueApiError`](/docs/reference/errors/#flueapierror) an HTTP caller sees, branched on `status` and `type`.

- `id`: the instance id. Omitted, a fresh `instance_<ULID>` is minted. An empty or whitespace-only string throws. A non-function `agent` throws `[flue] init() requires an agent function`, and an anonymous function with no `agentName` static throws `[flue] init() could not resolve a name for this agent`. The client's `id` property holds the resolved id.
- `init()` performs no I/O, and the runtime is resolved when a method is called, so `init()` at module scope is safe.
- `read()` resolves a settled submission immediately, from any process, at any later time, so a job that restarts between `dispatch()` and `read()` can read the same receipt again.
- [`createConversation()`](/docs/sdk/create-conversation/) accepts the client, for a live conversation store in server code.

The client works wherever the process has a configured runtime: in a Flue server, after `start()`, under `flue run`, and in a Cloudflare Worker, including Workflow steps.

## `AgentReply`

```ts
type AgentReply = {
  submissionId: SubmissionId;
  requestId?: string;
  text: string;
  data: Record<string, unknown>;
  metadata?: Record<string, unknown>;
} & ({ status: 'done' } | { status: 'unanswered'; reason: string; detail?: JsonValue });
```

The SDK's [`AgentReply`](/docs/sdk/flue-client/#agentreply), re-exported.

- `submissionId`: the settled submission's id.
- `requestId`: Pi's request id of the submission, the deduplication key its dispatch gave or the one the instance minted.
- `status`: Pi's settled status, `done` when answered, `unanswered` when it can no longer be.
- `reason`: on `unanswered`, Pi's reason, such as `aborted`, `faulted`, `model_error`, `reset`, or `turn_limit`.
- `detail`: Pi's detail for the reason, when recorded.
- `text`: the answering assistant message's text, `''` when there is none.
- `data`: the latest value of each [`useDataWriter()`](/docs/reference/agent-hooks-api/#usedatawriter) part of the run that answered the message, by name. A message steered into a running response gets the same `data` as the message that started it.
- `metadata`: the answering response's metadata, when present: the [`useResponseStart()`](/docs/reference/agent-hooks-api/#useresponsestart) metadata of its inputs deep-merged with its [`useResponseFinish()`](/docs/reference/agent-hooks-api/#useresponsefinish) metadata.

## `start()`

```ts
import { start } from '@flue/runtime/node';

function start(options: StartOptions): Promise<Flue>;

interface StartOptions {
  agents: readonly StartAgentEntry[];
  db?: FlueStorage;
  providers?: readonly Provider[];
}

type StartAgentEntry = Agent | StartAgentConfig;

interface StartAgentConfig {
  agent: Agent;
  agentName?: string;
}

interface Flue {
  stop(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
```

Configure the Flue runtime in a Node process without a generated server: standalone scripts and test suites. After `start()` resolves, `init()` and `dispatch()` work as they do in a server.

- `agents` — required, non-empty. Each entry is an agent function or `{ agent, agentName }`, where `agentName` overrides the agent's name for this runtime; the function itself is not changed, and `init()`, `dispatch()`, and `createAgentRouter()` address it by the override. An entry whose name cannot be resolved throws.
- `db` — the [`FlueStorage`](/docs/reference/data-persistence-api/#fluestorage). Defaults to `memory()`, which keeps nothing after the process exits.
- `providers` — Pi `Provider` objects to register. Omitted, every Pi built-in provider is registered, skipping ids already registered with `setProvider()`. Given, exactly these are registered with `setProvider()`; an empty array registers none.
- Throws when a runtime is already configured in the process.
- `stop()` closes every open instance and releases the runtime configuration. Interrupted work resumes when the instance is next opened. `await using flue = await start(...)` calls it automatically.

`@flue/runtime/node` also exports [`local()`](/docs/reference/sandbox-api/#local), [`memory()`](/docs/reference/data-persistence-api/#memory), [`sqlite()`](/docs/reference/data-persistence-api/#sqlite), and [`jsonl()`](/docs/reference/data-persistence-api/#jsonl).

## `onReport()`

```ts
import { onReport, type Report } from '@flue/runtime';

function onReport(handler: (report: Report) => void): void;
```

Registers the handler for failures that have no caller to throw to, such as a hook that throws during a run, a render that fails mid-run, a task that faults, or a storage error that closes an instance. It is Pi Durable's `HarnessOptions.onReport` for every agent instance in the process. The handler receives Pi's `Report` unchanged: the `error`, a `kind`, and that kind's fields.

```ts title="src/app.ts"
import * as Sentry from '@sentry/node';
import { onReport } from '@flue/runtime';

onReport((report) => {
  Sentry.captureException(report.error, { tags: { kind: report.kind } });
});
```

- `kind` is one of Pi's report kinds:
  - `storage_failed` — a storage error failed the instance's Pi session, which closes; the next request reopens it.
  - `task_faulted` — a task's phase threw (`reason: 'threw'`), or its abort handler was cut off `restartLimit` times (`reason: 'restart_limit'`).
  - `task_interrupted` — crashes ended a task: it was cut off `restartLimit` times in a row, or the host kept stopping while the model answered.
  - `migration_failed` — a task's stored state could not be migrated.
  - `task_outdated` — a running task keeps its old definition, which was removed or cannot take over its state.
  - `task_error` — a task's own report, or a failure in running it.
  - `extension_error` — a hook, a prompt section, a wrapper, or a tool's invalid structured output threw or failed. Lifecycle hook throws and workspace scan failures report this way.
  - `host_error` — a host callback threw, named by `callback`. A render that throws during a run reports with `callback: 'registry'`.
  - `listener_error` — a commit, close, watch, view, or document listener threw.
- Task kinds carry `task` (`{ id, kind, conversationId }`), and kinds about extension code carry `extension`, the extension's name, when known.
- One handler covers every agent instance in the process, on Node and on Cloudflare. Each call replaces the previous handler. Call it at module top level in `app.ts`; on Cloudflare, `app.ts` is evaluated in every Durable Object's isolate.
- Without a handler, each report prints to the console as `[flue] <kind>:` followed by the error.
- The handler's own throw or rejection is dropped, and the run continues.
- [`flue run`](/docs/cli/run/) loads only the agent module, never `app.ts`, so its reports print to the console.

## `createAgentRouter()`

```ts
import { createAgentRouter } from '@flue/runtime/routing';

function createAgentRouter(agent: Agent): Hono;
```

Build the [Hono](https://hono.dev/) sub-app serving one agent's [HTTP surface](/docs/reference/http-protocol/). Mount it in `app.ts`: `app.route('/agents/support', createAgentRouter(Support))`. Routes, relative to the mount point:

- `POST /:id` — deliver a message; `202` with the receipt.
- `GET /:id` — the conversation's Pi view, as a live stream or as JSON.
- `GET /:id/entries` — one page of the conversation's entries.
- `GET /:id/submissions/:submissionId` — a submission's reply.
- `POST /:id/submissions/:submissionId/abort` — withdraw one queued submission.
- `POST /:id/abort` — abort running and queued work.

Contract:

- No side effects and no options; call it any number of times and mount the result at any path. Instances are keyed by the agent's identity and the id, never by the mount path.
- Handlers resolve the runtime at request time. A request with no configured runtime renders a 500.
- Throws at creation when the agent's identity cannot be resolved or is invalid.
- Errors render as the [error envelope](/docs/reference/http-protocol/#error-envelope).
- The router carries no authentication. Compose middleware in the host app (`app.use('/agents/support/*', auth)`).
- The returned app exposes `.fetch`, so it mounts in any fetch-based framework.

## `Fetchable`

```ts
import type { Fetchable } from '@flue/runtime/routing';

interface Fetchable {
  fetch(request: Request, env?: unknown, ctx?: unknown): Response | Promise<Response>;
}
```

The contract for the default export of `app.ts`. Any object with a compatible `fetch()` satisfies it, including a `new Hono()` instance. On Cloudflare, `env` holds the bindings and `ctx` is the `ExecutionContext`. On Node, `env` holds Hono's Node adapter bindings and `ctx` is `undefined`.

## Harness

```ts
interface FlueHarness {
  prompt<S extends StandardSchemaV1>(
    text: string,
    options: PromptOptions<S> & { result: S },
  ): Promise<PromptResultResponse<StandardSchemaV1.InferOutput<S>>>;
  prompt(text: string, options?: PromptOptions): Promise<PromptResponse>;
}
```

The surface a [`harness: true` tool](#definetool) receives as `harness`. A new harness is created for each tool call.

## `harness.prompt()`

Runs a model request in a scratch conversation, a Pi conversation separate from the root conversation. The harness has one scratch conversation, owned by the tool call: the first `prompt()` creates it, later prompts on the same harness continue it, aborting the call aborts it, and a replay-safe rerun finds it and its submitted prompts again.

The scratch conversation is bare. It has none of the agent's instructions, skills, subagents, tools, or MCP tools, and without the sandbox none of its extensions. Its model gets tools in two cases:

- The sandbox tools, for a tool declared with both `harness: true` and `sandbox: true`. They are the same tools the agent's root conversation mounts (Pi's `read`, `write`, `edit`, and `bash`) and act on the same environment. With them, the conversation also selects the agent's [`useExtension()`](/docs/reference/agent-hooks-api/#useextension) extensions after its own, so their tool hooks guard these calls too.
- `finish` and `give_up`, for a call with `result`.

```ts
interface PromptOptions<S extends StandardSchemaV1 | undefined = undefined> {
  result?: S;
  model?: string;
  thinkingLevel?: ModelThinkingLevel;
  signal?: AbortSignal;
  images?: ImageContent[];
}
```

- `result` — a [schema](#schemas) the model can read as JSON Schema; anything else rejects the call. The prompt text gets instructions to call `finish` with the answer as its arguments, or `give_up` with a `reason`. `finish` validates the arguments; a mismatch returns an error result the model can correct. A schema whose JSON Schema is not `type: 'object'` is wrapped as `{ result }` in the tool parameters. When the model ends without calling either tool, it is reminded up to 2 times. `give_up` or a third ending without `finish` rejects with [`ResultUnavailableError`](/docs/reference/errors/#resultunavailableerror).
- `model` — model specifier for this call. Defaults to the model of the conversation the tool runs in, so a subagent's tool uses the subagent's model.
- `thinkingLevel` — reasoning effort for this call. Defaults like `model`, to the thinking level of the conversation the tool runs in.
- `signal` — cancels the call. Aborting stops the scratch conversation's run and rejects with an `AbortError` `DOMException`. A tool can pass its `context.abortSignal`. The tool call's own cancellation applies with or without it.
- `images` — image blocks (`{ type: 'image', data, mimeType }`) after the text, together at most 4,718,592 characters of base64 `data`; a prompt over that rejects.

```ts
interface PromptResponse {
  text: string;
  usage: Usage;
  model: ModelRef;
}

interface PromptResultResponse<T> extends PromptResponse {
  data: T;
}
```

- `text` — the answering assistant message's text. For a call with `result`, the text of every assistant message in the call's run, joined by newlines.
- `data` — for a call with `result`, the validated `finish` arguments, unwrapped when the schema was wrapped. Only a call with `result` resolves with `PromptResultResponse`; a call without one has no `data`.
- `usage` — pi-ai's `Usage` (`input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, `cost`, and `reasoning` and `cacheWrite1h` when the provider reports them), summed over every assistant message and tool result the call produced. `cost` uses the model's per-million-token rates.
- `model` — the model the call used, as Pi's `ModelRef`: `{ provider, modelId }`.
- `Usage` and `ModelRef` are exported as types from `@flue/runtime`.
- A submission that settles unanswered rejects with a [`PromptFailedError`](/docs/reference/errors/#promptfailederror) carrying Pi's settlement reason. An aborted call, including one whose owner's abort reached the prompt's conversation, rejects with an `AbortError`.

## `sandbox`

The agent's sandbox, which a [`sandbox: true` tool](#definetool) and the [`useAgentStart`](/docs/reference/agent-hooks-api/#useagentstart) and [`useAgentFinish`](/docs/reference/agent-hooks-api/#useagentfinish) contexts receive as `sandbox`: the Pi [`ExecutionEnv`](/docs/reference/sandbox-api/#executionenv) the current render's [`useSandbox()`](/docs/reference/agent-hooks-api/#usesandbox) factory produced, created before a `sandbox: true` tool's `run` starts. A lifecycle hook's `sandbox` is created before the hook runs, when the agent declares one. Reading it in an agent without a sandbox throws `[flue] sandbox is unavailable: the agent declared no sandbox. Call useSandbox() in the agent body.` A tool or hook that never reads it runs in any agent.

- Calls on it are not recorded in any conversation.
- Its methods take a Pi `Context` as their last argument; pass the tool's or hook's `context`.
- Relative paths resolve against the environment's `cwd`.

## Schemas

Every schema option takes a [Standard Schema](https://standardschema.dev): Valibot, Zod, ArkType, or any other library that implements the spec. That covers tool `input` and `structuredOutput`, `harness.prompt()`'s `result`, `useDataWriter()`'s `schema`, and the `initialData` static.

- Values are validated through the schema's `~standard.validate`, and the schema's output is what the runtime uses. Types come from the schema's Standard Schema input and output types.
- Tool `input`, tool `structuredOutput`, and `result` also reach the model as JSON Schema. A schema that implements [Standard JSON Schema](https://standardschema.dev/json-schema) (Zod 4.2 and later, ArkType 2.1.28 and later) converts itself, targeting draft 2020-12. A Valibot schema converts through `@valibot/to-json-schema`. Any other schema throws there, as does a conversion that fails. The `$schema` key is dropped.
- A schema may validate asynchronously, except in `useDataWriter()`, whose writes are synchronous.
- `StandardSchemaV1`, the spec's interface, is exported as a type from `@flue/runtime`.
- Validation issues are reported as `{ message, path }`, with `path` the property keys leading to the failing value.

## `defineTool()`

```ts
function defineTool<...>(definition: ToolDefinition<...>): ToolDefinition<...>;

interface ToolDefinition<...> {
  readonly name: string;
  readonly description: string;
  readonly input?: ToolInputSchema;
  readonly structuredOutput?: ToolStructuredOutputSchema;
  readonly harness?: boolean;
  readonly sandbox?: boolean;
  readonly replay?: 'safe' | 'unsafe';
  run(context: ToolContext<...>): ToolResult<StructuredOutput> | string | void | Promise<...>;
}

type ToolResult<S> = {
  readonly output?: (TextContent | ImageContent)[];
  readonly control?: { readonly terminate?: true };
} & (S extends ToolStructuredOutputSchema
  ?
      | { readonly structuredOutput: StandardSchemaV1.InferInput<S>; readonly isError?: false }
      | { readonly structuredOutput?: StandardSchemaV1.InferInput<S>; readonly isError: true }
  : { readonly structuredOutput?: never; readonly isError?: boolean });

type ToolInputSchema = StandardSchemaV1<Record<string, unknown>, unknown>;
type ToolStructuredOutputSchema = StandardSchemaV1<any, NonNullable<unknown> | null>;
```

Validates a tool definition and returns it frozen. Agents mount the value with [`useTool()`](/docs/reference/agent-hooks-api/#usetool). Unknown fields throw.

- `name`, `description` — non-empty strings. The description is the model-facing tool description.
- `input` — a [schema](#schemas) the model can read as JSON Schema, whose JSON Schema is `type: 'object'`; anything else throws. Its input JSON Schema is the tool's parameters, and the validated arguments arrive as `ctx.data`. Without `input`, the parameters are an empty object and the tool receives no `data`.
- `structuredOutput` — a [schema](#schemas) the model can read as JSON Schema, for the result's `structuredOutput`; anything else throws. Pi receives its output JSON Schema, which describes the values the schema produces, as the tool's `structuredOutputSchema`. A Valibot pipe ending in `v.transform` has no JSON Schema for its result, so follow the transform with a schema of the value it returns: `v.pipe(v.number(), v.transform(String), v.string())`.
- `harness`, `sandbox` — booleans, and `replay` — Pi's `ToolRegistration['replay']`, described below.
- `run` — the implementation. It returns Pi's tool result (`ToolResult`), a string, or nothing. A string is one text block for the model. Nothing returned is the empty result: no content, not an error. Any other value, an unknown result key, `details`, or a malformed `output` or `control` throws; `details` belong to [`useDataWriter`](/docs/reference/agent-hooks-api/#usedatawriter).
- `output` — the content the model reads: text blocks (`{ type: 'text', text }`) and image blocks (`{ type: 'image', data, mimeType }`, base64 data). The image blocks together carry at most 4,718,592 characters of `data`; a result over that reaches the model as an error result instead.
- `structuredOutput` — the value programs calling the tool receive, such as Pi `executeTool()` callers. With a `structuredOutput` schema it is required unless `isError`; it is validated by the schema and its output must be a JSON-serializable value; otherwise the model receives an error result. Without a schema it throws, as Pi allows no structured output without one. When the result has no `output`, the model reads `JSON.stringify(structuredOutput)` as one text block. Pi checks the validated value against the output JSON Schema again: a mismatch on a model call is reported to [`onReport()`](#onreport) and the call stands, and a nested `executeTool()` call gets an error result.
- `isError: true` — the result is an error result the model reads, without throwing.
- `control: { terminate: true }` — when every result of a tool round asks for it, the run ends without another model request. The reply's `text` is then the text of the assistant message that made the tool calls, not the tool output, and is empty when that message has no text.
- Arguments that fail `input` give the model an error result that lists each issue and asks for a corrected call; a throw from `run` also becomes an error result. Either way the model sees the error and the run continues.
- State writes made during `run` commit when it returns or throws, before the result, and before each `memo` store. Data parts made during `run` are the call's Pi `details`, committed while it runs and carried on its result.

`ToolContext`:

```ts
type ToolContext<Input, Harness, Replay, Sandbox> = {
  readonly toolCallId: string;
  readonly taskId: TaskId;
  readonly context: Context;
  readonly log: FlueLogger;
} & {
  readonly data: StandardSchemaV1.InferOutput<Input>; // with `input`
  readonly harness: FlueHarness; // with `harness: true`
  readonly memo: ToolExecutionApi['memo']; // with `replay: 'safe'`
  readonly sandbox: ExecutionEnv; // with `sandbox: true`
};

interface FlueLogger {
  info(message: string, attributes?: Record<string, unknown>): void;
  warn(message: string, attributes?: Record<string, unknown>): void;
  error(message: string, attributes?: Record<string, unknown>): void;
}
```

- `toolCallId` — the Pi call id of the call being executed. The provider issues it, and it is not unique across a conversation, so it must not key durable side effects.
- `taskId` — Pi's id for the tool task running the call (`TaskId` from `@earendil-works/pi-durable`, re-exported as a type from `@flue/runtime`). It is unique to the call and kept when Pi runs the call again after a crash, so derive idempotency keys and request ids from it.
- `context` — the call's Pi `Context` (from `@earendil-works/chord`, re-exported as a type from `@flue/runtime`). Its `abortSignal` fires when the call is aborted; pass it to abortable work such as `fetch`. Pass the context itself to `sandbox` methods. A tool that needs a deadline composes one with the call's signal in `run`:

  ```ts
  const deadline = AbortSignal.timeout(15_000);
  const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, deadline]) : deadline;
  ```

- `log` — the instance logger, the console. The model never sees it.
- `data`, `harness`, `sandbox`, `memo` — present with the corresponding definition field.

`ToolInput<TTool>` and `ToolStructuredOutput<TTool>` extract a tool's argument type and the type of its parsed structured output.

Flags:

- `harness: true` — `run` receives a [`FlueHarness`](#harness) scoped to the call. Its prompts run bare, with the sandbox tools only when the tool also declares `sandbox: true`.
- `sandbox: true` — `run` receives the agent's [`sandbox`](#sandbox).
- `replay: 'safe'` — Pi's `replay`, passed through to the tool's registration: after a crash, Pi runs the call again. `run` receives Pi's `memo`. With `'unsafe'`, the default, a call a crash interrupts is not run again; the model gets Pi's `interrupted` error result.

`memo`:

```ts
memo<T extends JsonValue>(name: string, context: Context): Promise<T | undefined>;
memo<T extends JsonValue>(name: string, candidate: T, context: Context): Promise<T>;
```

- Pi's `ToolExecutionApi.memo` for the tool task: `memo(name, context)` reads the value stored under `name`, and `memo(name, candidate, context)` stores `candidate` unless a value exists and returns the stored one. Memos last until the call settles, so a rerun after a crash reads what an earlier run stored.
- Storing first commits the call's pending `usePersistentState` writes, so a memo never lands ahead of writes made before it. Reads commit nothing.
- Pi shares a task's memo namespace with its hooks and with Pi itself, so prefix your names.
- `createSteps(ctx, ctx.context)` from [`pi-durable-steps`](https://www.npmjs.com/package/pi-durable-steps) builds run-once `step.do(name, fn)` steps on it.

## `defineSkill()`

```ts
function defineSkill(definition: SkillDefinition): SkillReference;
```

Validates an inline skill and packages it into a frozen [`SkillReference`](/docs/reference/agent-hooks-api/#useskill), the same value a `SKILL.md` import produces. An invalid definition throws an `Error` whose message names every invalid field. Agents mount it with [`useSkill()`](/docs/reference/agent-hooks-api/#useskill).

## `SkillDefinition`

```ts
interface SkillDefinition {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly files?: Readonly<Record<string, string>>;
}
```

- `name` — lowercase ASCII letters, numbers, and single hyphens; at most 64 characters.
- `description` — the catalog line; at most 1024 characters.
- `instructions` — the `SKILL.md` body returned by `activate_skill`; non-empty.
- `files` — supporting files keyed by safe relative path (no leading `/`, no `.` or `..` segments, no backslashes, not `SKILL.md`), served as text by `read_skill_resource`. Each value is a string; a `Uint8Array` or any other value throws.

## `defineSubagent()`

```ts
function defineSubagent(definition: SubagentDefinition): SubagentDefinition;
```

Validates a subagent definition and returns it frozen. Agents mount it with [`useSubagent()`](/docs/reference/agent-hooks-api/#usesubagent).

## `SubagentDefinition`

```ts
interface SubagentDefinition {
  name: string;
  description: string;
  agent: AgentFunction;
}
```

- `name` — the value the model passes as the `task` tool's `agent`. Non-empty.
- `description` — the roster line. Non-empty.
- `agent` — the delegate's agent function. Its [`useModel()`](/docs/reference/agent-hooks-api/#usemodel) call, when it makes one, sets the delegate's model, thinking level, and turn limit. Without one, the delegate inherits those of the conversation that calls `task` (the parent delegate's, for a nested delegate).

## `generalSubagent`

```ts
const generalSubagent: SubagentDefinition;
```

A delegate named `flue-general` whose agent function returns nothing and calls no hooks. Its conversation gets the root agent's sandbox tools and, with a sandbox, the workspace `project-instructions` and skills.

## `defineMcpConnection()`

```ts
function defineMcpConnection(definition: McpConnectionDefinition): McpConnectionDefinition;
```

Validates an MCP connection definition and returns it frozen. Agents mount it with [`useMcpConnection()`](/docs/reference/agent-hooks-api/#usemcpconnection). Overrides spread: `useMcpConnection({ ...linear, tools: ['create_issue'] })`.

## `McpConnectionDefinition`

```ts
// AuthProvider and McpFetch are the types of Pi's MCP client, @earendil-works/pi-mcp,
// re-exported as types from @flue/runtime.
type McpAuth = string | AuthProvider;

interface McpConnectionDefinition {
  name: string;
  url: string | URL;
  auth?: McpAuth;
  headers?: Record<string, string>;
  fetch?: McpFetch;
  requestTimeoutMs?: number;
  tools?: string[];
  optional?: boolean;
}
```

Connections use Pi's MCP client (`@earendil-works/pi-mcp`) over Streamable HTTP.

- `name` — the server name, which sets the `mcp__<server>__` tool namespace after the [naming rules](#mcp-tools) sanitize it. Non-empty.
- `url` — the Streamable HTTP endpoint; a string must be an absolute URL.
- `auth` — a bearer token, or an `AuthProvider` (`{ token(), onUnauthorized? }`): `token()` is called before every request, and on a 401 the transport awaits `onUnauthorized` once and retries with the next token. An OAuth provider from `@earendil-works/pi-mcp/oauth`, wrapped with its `adaptOAuthProvider()`, fits here.
- `headers` — static headers sent on every request, as a plain object of strings.
- `fetch` — the transport's fetch implementation.
- `requestTimeoutMs` — Pi's MCP request timeout in milliseconds, a positive number, renewed whenever the server reports progress on the request. Defaults to Pi's 30 seconds.
- `tools` — an allowlist of the server's tool names, in order. A name the server does not expose rejects the connection.
- `optional` — when `true`, a failed connection logs a warning and mounts no tools instead of rejecting the delivery. Default `false`.
- Unknown fields and malformed values throw, naming the field.

## MCP tools

A connected server's tools reach the model as Pi tools, built from its `tools/list` entries. They are agent tools like `useTool` mounts, so a Pi extension's `beforeTool` and `afterTool` hooks, mounted with [`useExtension()`](/docs/reference/agent-hooks-api/#useextension), see their calls by name.

- Names come from pi-mcp's `createMcpToolName()`: `mcp__<server>__<tool>`, with every character outside `[A-Za-z0-9_]` (`-` included) replaced by `_`. A name over 64 characters is cut to 55 characters followed by `_` and the first 8 hex digits of a SHA-256 hash of the server and tool names. Tools of one server whose names sanitize to the same name all get the hash suffix, whatever their order in the listing. For example, `create-issue` on `issue-tracker` becomes `mcp__issue_tracker__create_issue`, and `read/value` and `read value` on `catalog` become `mcp__catalog__read_value_21d361cb` and `mcp__catalog__read_value_b51ec16e`.
- Descriptions carry the server's tool description, preceded by the original tool and server names when the tool's name differs from `mcp__<server>__<tool>`.
- Parameters are the server's input schema, made an object schema by pi-mcp's `normalizeMcpInputSchema()` (`type: 'object'` and empty `properties` when the server omits them). Pi validates the call's arguments against it, and the server validates them again.
- Discovery follows `tools/list` pagination. Tools that require task-based execution are left out, and `useMcpConnection()` logs a warning naming them through the instance logger; allowlisting one is an error.
- A call returns the server's text and image content, as pi-mcp's `toMcpModelContent()` converts it: embedded text resources and text-typed blobs (`text/*`, JSON, XML) become text, a resource link becomes a `[Resource <uri> "<name>" …]` line, and other binary resources become a placeholder line. A server result with `isError` is an error result. Text over pi-mcp's `MCP_OUTPUT_MAX_BYTES` (20 KB) is cut by its `limitMcpContent()`: the output becomes one text block that starts with a `Warning: truncated output` line and keeps the first and last 10 KB around a `…N chars truncated…` marker, followed by the images. The full text is not saved.
- A call the server rejects because it no longer knows the session (a restart or an expired session) fails and closes the connection; the next delivery connects a new session.

## See also

- [Agent Hooks API](/docs/reference/agent-hooks-api/) — every hook callable during a render.
- [Agent Behavior](/docs/reference/agent-behavior/) — the tools, prompt sections, and limits an agent runs with.
- [HTTP Protocol](/docs/reference/http-protocol/) — the HTTP surface of an agent instance.
- [Flue Agent SDK](/docs/sdk/overview/) — the client for that surface.
- [`flue run`](/docs/cli/run/) — local execution from the command line.
