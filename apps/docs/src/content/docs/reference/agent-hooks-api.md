---
title: Agent Hooks API
description: Every hook callable during an agent render, from useModel to the lifecycle hooks, and the render contract that governs them.
lastReviewedAt: 2026-07-23
---

This page documents every Flue Hook, the functions an [agent function](/docs/reference/agent-api/#agent-functions) calls while it renders, plus the render contract that governs them. All symbols are exported from `@flue/runtime`. The resource shapes hooks consume ([`defineTool()`](/docs/reference/agent-api/#definetool), [`defineSkill()`](/docs/reference/agent-api/#defineskill), [`defineSubagent()`](/docs/reference/agent-api/#definesubagent), [`defineMcpConnection()`](/docs/reference/agent-api/#definemcpconnection)) and the programmatic surface around agents are documented in the [Agent API](/docs/reference/agent-api/).

The hooks:

- [`useModel()`](#usemodel) — declare the agent's model and its tuning. Required.
- [`useSandbox()`](#usesandbox) — attach the agent's sandbox.
- [`useTool()`](#usetool) — mount a model-callable tool.
- [`useExtension()`](#useextension) — mount a Pi Durable extension.
- [`useMcpConnection()`](#usemcpconnection) — declare a remote MCP server whose tools the agent uses.
- [`useSkill()`](#useskill) — mount a skill in the agent's catalog.
- [`useSubagent()`](#usesubagent) — declare a delegate for the `task` tool.
- [`useInstruction()`](#useinstruction) — append raw instruction text.
- [`usePersistentState()`](#usepersistentstate) — durable per-instance state.
- [`useInitialData()`](#useinitialdata) — read instance-creation data.
- [`useDelivery()`](#usedelivery) — read the latest delivered message.
- [`useDispatch()`](#usedispatch) — a dispatcher bound to this instance.
- [`useDataWriter()`](#usedatawriter) — write named data parts for clients.
- [`useAgentStart()`](#useagentstart) — run a callback when a message is delivered.
- [`useAgentFinish()`](#useagentfinish) — run a callback each time the model yields a final answer.
- [`useResponseStart()`](#useresponsestart) — record response metadata when a message is delivered.
- [`useResponseFinish()`](#useresponsefinish) — record response metadata when the response finishes.

## Rendering and the rules of hooks

The runtime runs the agent function, a **render**, when the instance opens, when it admits a message, and when one of the render's inputs changes. The inputs are the instance's committed state (`usePersistentState` values, creation data, and the latest delivered message), the MCP connections that open or close, and the tools a `harness.prompt()` call installs. A change marks the agent for a render, and the render runs at the start of the next task phase (a model request or a tool call); phases with no input change since the last render reuse it. Every render starts from a fresh frame; hooks record onto it in call order.

Renders re-run when their inputs change, and only then. A value the agent function reads from anywhere else (`Date.now()`, `Math.random()`, `process.env`, mutable module state) keeps the value it had at the last render until an input changes.

Call-site rules:

- Hooks may only be called while the agent function renders: synchronously in its body, or in a [custom hook](#custom-hooks) it calls. Called anywhere else (tool `run` functions, lifecycle callbacks, module scope) every hook throws `[flue] <hook>() was called outside an agent function.`
- A custom hook is a plain function; hooks it calls record exactly as if the agent body had called them directly.
- The agent function must return a string or nothing, synchronously. A returned promise or any other value throws.
- Renders are pure reads. The write functions hooks return (`usePersistentState` setters, `useDataWriter` writers, the `useDispatch` dispatcher) throw when called during a render. Setters and writers work only inside a tool's `run` and inside `useAgentStart` and `useAgentFinish` callbacks (see [`useDataWriter()`](#usedatawriter)); the dispatcher's rules are under [`useDispatch()`](#usedispatch).
- Within one render, duplicate names throw: tool names across the agent's tools (see [`useTool()`](#usetool)), extension names, MCP server names, skill names, subagent names, state names, and data-part names. `useModel` and `useSandbox` throw when called twice.
- The runtime also renders when an instance opens, before any interrupted work resumes. If that render throws on an instance with interrupted work, the instance does not open: every request to it fails with a 500 `agent_render_failed`, and nothing resumes until the agent renders again.
- A render that throws while the instance admits a message rejects the delivery with a 500 `agent_render_failed`. A render that throws after an input change keeps the last successful render in effect and reports the error through the instance's error reporter (`console.error` by default). The runtime renders again at the next input change.
- A render that declares no model, or a model that cannot be resolved, fails the same way as one that throws. So does a render whose extensions Pi rejects: the runtime checks the whole set before installing it, so a render installs completely or not at all.

Every hook may be called conditionally. Each model request uses the tools, extensions, skills, subagents, and instruction text of the newest render, and each tool call runs the definition from the newest render when the call starts. `useModel` values apply from the next generation after the render that changes them (see [`useModel()`](#usemodel)).

Root and subagent renders:

- A delegate's agent function renders in a **subagent frame**, together with every render of the root agent. `useTool`, `useSkill`, `useInstruction`, `useModel`, nested `useSubagent`, and custom hooks compose as usual there.
- `useSandbox`, `useExtension`, `useMcpConnection`, `usePersistentState`, `useDataWriter`, `useDispatch`, `useInitialData`, the lifecycle hooks, and the response hooks throw in a subagent render. `useDelivery()` throws, because a subagent render has no delivery.

The **lifecycle hooks** (`useAgentStart`, `useAgentFinish`) and the **response hooks** (`useResponseStart`, `useResponseFinish`) run callbacks at two points:

- When a message is delivered: `useAgentStart` callbacks, then `useResponseStart` callbacks, both during admission and before the message enters the transcript. A throw from either rejects the delivery.
- When the model yields a final answer (an assistant message with no tool calls): `useAgentFinish` callbacks, then `useResponseFinish` callbacks. Both run inside Pi's `onYield` hook at every yield, including one that `useAgentFinish` continues, so a throw is reported to [`onReport()`](/docs/reference/agent-api/#onreport) and the answer settles plain, without a continuation or metadata.
- Callbacks run in declaration order, one at a time. `useAgentStart` and `useAgentFinish` are awaited and may be async; `useResponseStart` and `useResponseFinish` are synchronous, and a returned promise throws.
- Each point commits its effects all together or not at all. The state writes, data parts, and appended signals of its lifecycle callbacks and the metadata its response hooks return commit once all of them return; a throw from any callback at that point, start or finish hook alike, discards all of them.
- Response hooks only return metadata: a state setter or data writer called in a `useResponseStart` or `useResponseFinish` callback throws.
- Callbacks are not durable. A crash before a point's commit loses its effects, and a callback's external side effects are not deduplicated.
- Callbacks have no durable identity: each point runs the callbacks the current render declares, so they may be declared conditionally, reordered, or added and removed across deploys.

## `useModel()`

```ts
function useModel(model: string, options?: UseModelOptions): void;

interface UseModelOptions {
  thinkingLevel?: ModelThinkingLevel;
  compaction?: false | Partial<CompactionPolicy>;
  stream?: ConversationStreamOptions;
  retry?: Partial<ConversationRetryPolicy>;
  maxTurns?: number;
}

type ModelThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
```

Declare the agent's model. Call it exactly once per render; a second call throws. A root agent render that never calls `useModel` fails like a throwing render: a delivery is rejected with a 500 `agent_render_failed` whose cause is `[flue] The agent did not declare a model: call useModel() in its body.`

- `model` — a model specifier, `'provider-id/model-id'`, non-empty. An unresolvable specifier fails the render the same way. See the [Provider API](/docs/reference/provider-api/) for resolution.
- `options.thinkingLevel` — reasoning effort, as Pi's `ModelThinkingLevel` (exported as a type from `@flue/runtime`). Defaults to `'off'`, Pi's default. An unknown value throws.
- `options.compaction` — fields of Pi's [`CompactionPolicy`](#compactionpolicy) set over its defaults, or `false` to disable automatic compaction, both at the threshold and to recover from a context overflow. Anything other than `false` or a plain object throws.
- `options.stream` — Pi's [`ConversationStreamOptions`](#conversationstreamoptions) for every model request. A value that is not a plain object throws.
- `options.retry` — fields of Pi's [`ConversationRetryPolicy`](#conversationretrypolicy) set over its defaults. A value that is not a plain object throws.
- `options.maxTurns` — Pi's turn limit: the tool rounds one run takes at most. A tool round is one model response that calls tools; a response without tool calls answers the run and is not counted. The round that reaches the limit runs its tools, and then the run ends without another model request: its messages settle `unanswered` with reason `turn_limit` and detail `'<n> turns'` (`'1 turn'` for one), as for a failed run, so messages waiting behind it stay waiting until the next delivery. Every run counts from 0, and a `useAgentFinish` continuation starts the count over. Unset, there is no limit, Pi's default. Anything but a positive integer throws.
- Unknown option fields throw.
- The model, `thinkingLevel`, and `maxTurns` are written to the root conversation's agent config each time a message is delivered, from the render taken for that delivery, and again after each tool round and each `useAgentFinish` continuation when the newest render declares a different value. Pi uses the change from the next generation. `harness.prompt()` conversations, and delegates that do not call `useModel`, start with the turn limit of the conversation that creates them. A render mid-run whose model no longer resolves is a failed render: it is reported to [`onReport()`](/docs/reference/agent-api/#onreport), and the last successful render, with its model, stays in effect. `compaction`, `stream`, and `retry` are Pi Harness settings: Pi reads them from the newest render each time it uses them, and they apply to every conversation of the instance, delegates and `harness.prompt()` calls included.
- In a subagent render, `useModel` declares the delegate's model, `thinkingLevel`, and `maxTurns`, written to the conversation each `task` call creates, as on the root; a delegate that does not call it inherits the calling conversation's. Options a delegate's call omits are cleared, not inherited: `thinkingLevel` falls to Pi's `'off'`, and there is no turn limit. Setting `compaction`, `stream`, or `retry` there throws, since they are settings of the whole instance.

## `CompactionPolicy`

```ts
type CompactionPolicy = {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
};
```

Pi Durable's automatic-compaction policy from `@earendil-works/pi-durable`, re-exported by `@flue/runtime`. [`useModel()`](#usemodel) takes a `Partial<CompactionPolicy>`: each field it sets replaces Pi's default, and Pi reads the values as given.

- `enabled` — threshold and overflow compaction. `compaction: false` is shorthand for `{ enabled: false }`. Pi's default is `true`.
- `reserveTokens` — token headroom reserved in the context window. Pi compacts when used tokens exceed `contextWindow - reserveTokens`. Pi's default is 16,384.
- `keepRecentTokens` — recent tokens kept verbatim after compaction; older messages fold into the summary. Pi's default is 20,000.
- `backgroundTokens` — a background compaction starts this many tokens below the blocking threshold; `0` disables it. Pi's default is 32,768.

## `ConversationStreamOptions`

```ts
type ConversationStreamOptions = {
  transport?: Transport;
  timeoutMs?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  headers?: Record<string, string>;
  metadata?: JsonObject;
  cacheRetention?: CacheRetention;
  deferred?: boolean | { window?: '15m' | '1h' | '24h' };
};
```

Pi Durable's provider request options from `@earendil-works/pi-durable`, re-exported by `@flue/runtime`. Pi passes them to pi-ai with every model request, compaction summaries included; an absent field uses pi-ai's default.

- `transport` — pi-ai's transport for providers that offer more than one.
- `timeoutMs` — the provider request timeout. On the [Workers AI binding provider](/docs/reference/provider-api/#cloudflarebindingprovider) it bounds how long a model stream may go without delivering a byte, 5 minutes by default.
- `maxRetries`, `maxRetryDelayMs` — the provider SDK's own retries inside one request attempt, before Pi sees an error.
- `headers` — extra HTTP headers on the provider request.
- `metadata` — provider request metadata.
- `cacheRetention` — prompt cache retention, for providers that support it.
- `deferred` — request deferred (batch-priced) processing, for providers that support it, with an optional window.

## `ConversationRetryPolicy`

```ts
type ConversationRetryPolicy = {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxAgentDelayMs?: number;
};
```

Pi Durable's generation retry policy from `@earendil-works/pi-durable`, re-exported by `@flue/runtime`. When a model request attempt ends with a retryable provider error (an overload, a rate limit, a dropped connection), Pi retries the attempt durably, after a delay that survives a restart. [`useModel()`](#usemodel) takes a `Partial<ConversationRetryPolicy>`: each field it sets replaces Pi's default.

- `enabled` — durable retries. Pi's default is `true`.
- `maxRetries` — retries after the first attempt; `0` means none. Pi's default is 3.
- `baseDelayMs` — the delay before retry `n` is `baseDelayMs * 2^(n-1)`. Pi's default is 2,000.
- `maxAgentDelayMs` — the cap on each delay. Pi's default is 60,000.

## `useSandbox()`

```ts
function useSandbox(sandbox: SandboxFactory): void;
function useSandbox(create: () => SandboxFactory, deps: readonly unknown[]): void;
```

Attach the sandbox this agent instance runs in. The [`SandboxFactory`](/docs/reference/sandbox-api/#sandboxfactory) contract and the built-in factories are documented in the [Sandbox Adapter API](/docs/reference/sandbox-api/). Without this hook the agent has no sandbox: no file or shell tools are mounted, the `project-instructions` section and workspace skills are absent, and reading [`sandbox`](/docs/reference/agent-api/#sandbox) in a tool or lifecycle hook throws.

```ts
const sandbox = local(); // module scope

useSandbox(sandbox); // pinned while attached
useSandbox(() => cloudflareSandbox({ image, enableInternet }), []); // created once per instance
useSandbox(() => local({ env: { REGION: region } }), [region]); // replaced when region changes
useSandbox(() => (debugging ? repro : scratch), [debugging]); // swaps between module-scope factories
```

- `sandbox` — the static form: an object with a `createSandbox` function. A static call pins its value in memory; a later render that passes a value not `Object.is` the pinned one throws `[flue] useSandbox(sandbox) received a different sandbox than an earlier render.` A render without `useSandbox()` clears the pin, and after a restart the first render pins again. A factory constructed in the agent body is a new value at every render, so put static factories at module scope. A second argument throws.
- `create` — the function form: a function returning an object with a `createSandbox` function. A return value without `createSandbox` throws, and so does a first argument that is neither a function nor a factory.
- `deps` — required; a missing or non-array `deps` throws. `create` runs on the first render and again only when an element of `deps` changes (compared with `Object.is`), so `[]` creates the factory once per instance. The previous deps live in memory: after a restart, the first render runs `create` again.
- The working directory belongs to the factory: `local({ cwd })`, `cloudflareSandbox({ cwd, ... })`, or `sandboxFromDriver(driver, cwd)`.
- A misuse throws from the render. At admission, a failed render rejects the delivery with `agent_render_failed`. During a run, the error is reported to [`onReport()`](/docs/reference/agent-api/#onreport) and the run continues on the last good render, keeping its sandbox. An inline static factory fails the first render after the instance's first admission, and the next delivery is rejected.
- At most once per render; a second call throws. Subagent renders throw; delegates share the root agent's sandbox and sandbox tools.
- The agent's sandbox tools are Pi's coding tools (`read`, `write`, `edit`, `bash`). See [Agent Behavior](/docs/reference/agent-behavior/#sandbox-tools).
- The instance holds one current sandbox, created by `createSandbox()` the first time something uses it. Pi requests the sandbox at every task phase, and the instance answers from the newest render: while that render produces the same factory object, the current sandbox is reused. A different factory object, from a changed dep or a static call after a render that detached the sandbox, creates a new sandbox and cleans up the old one in the background.
- The call may be conditional. A render without it drops the sandbox, and a later render that calls it again creates a fresh one.
- A failed `createSandbox()` is not kept; the next use calls it again.

## `useTool()`

```ts
function useTool(tool: ToolDefinition): void;
```

Mount a model-callable tool for the current render. Accepts a [`defineTool(...)`](/docs/reference/agent-api/#definetool) value or an inline definition object, validated at the mount site with the same rules and messages. The tool contract (`ToolContext`, the `harness`, `sandbox`, and `replay` fields, and the tool result) is documented at [`defineTool()`](/docs/reference/agent-api/#definetool).

- A tool name must be unique among the agent's tools: its `useTool` mounts, its MCP tools, the sandbox tools (`bash`, `read`, and the rest), the skill tools (`activate_skill`, `read_skill_resource`), and the `task` tool. A repeated name fails the render with Pi's duplicate-tool error, so it rejects the delivery being admitted; a render at a later task phase reports it to [`onReport()`](/docs/reference/agent-api/#onreport) and keeps the previous good render. Each delegate's tool list is checked the same way. Tools from `useExtension()` extensions are exempt, because Pi lets a later extension's tool replace a same-name one.
- A tool missing from the render taken for a model request is not offered to the model in that request.

## `useExtension()`

```ts
function useExtension(extension: Extension): void;
```

Mount a [Pi Durable extension](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md) from `defineExtension(...)` (`@earendil-works/pi-durable`). Its tools, prompt sections, hooks, wrappers, and tasks join the root conversation for this render, after the agent's own extension `flue:agent`: a same-name tool replaces the agent's tool, and its tool hooks apply to whichever tool won.

- `extension` — an object with a string `name`. Anything else throws.
- Names starting with `flue:` are reserved for Flue's own extensions (`flue:agent`, delegate extensions, `harness.prompt()` extensions) and throw. Mounting one name twice in a render throws.
- Extensions mount on the root agent. A subagent render throws; delegates select the root agent's extensions.
- The root conversation, every subagent conversation, and every `harness.prompt()` conversation that has the sandbox tools select the agent's extensions, so a tool hook that guards the sandbox tools guards them wherever they run. Subagent and `harness.prompt()` conversations select them after their own extension. A `harness.prompt()` without the sandbox selects none.

## `useMcpConnection()`

```ts
function useMcpConnection(definition: McpConnectionDefinition): void;
```

Declare a remote MCP server whose tools this agent uses. Accepts an [`McpConnectionDefinition`](/docs/reference/agent-api/#mcpconnectiondefinition), typically from [`defineMcpConnection()`](/docs/reference/agent-api/#definemcpconnection), validated at the mount site.

- The instance connects every declared server in parallel when a message is delivered, before the lifecycle hooks run. A failed connection to a server without `optional: true` rejects the delivery with a 502 `mcp_connection_failed` ([`McpConnectionError`](/docs/reference/errors/#mcpconnectionerror)). A failed `optional` server logs a warning and contributes no tools; the next delivery retries it.
- When the instance opens with interrupted work to resume (a live task or an unsettled submission), it starts connecting the servers the current render declares and logs failures. The open does not wait for them: the resumed work proceeds at once and gets each server's tools when its connection opens. Opening an idle instance connects nothing.
- A connected server's tools are mounted as `mcp__<server>__<tool>` in every render that declares the server. A connection opening or closing re-renders the agent, so its tools mount once it connects and unmount once it closes. Each server name keeps one connection while the instance stays open. A server first declared by a render during a run connects at the next delivery. A render that changes the server's `url`, `headers`, static `auth` token, `tools`, or `requestTimeoutMs` mounts none of the old connection's tools, and the next delivery closes it and connects again; an `auth` provider and `fetch` are read when the connection is made. A failed connection is not cached, and a connection whose client has closed, or whose server dropped its session, is replaced at the next delivery.
- Duplicate server names in one render throw, and so do two names that differ only in `-` and `_`, since their tools would share the `mcp__<server>__` namespace. Subagent renders throw.

## `useSkill()`

```ts
function useSkill(skill: Skill): void;

type Skill = SkillReference | SkillDefinition;

interface SkillReference {
  readonly __flueSkillReference: true;
  readonly name: string;
  readonly description: string;
}
```

Mount a skill in the agent's catalog. Accepts a `SkillReference` (the default export of a `SKILL.md` import, packaged by the build, or a [`defineSkill()`](/docs/reference/agent-api/#defineskill) result) or a [`SkillDefinition`](/docs/reference/agent-api/#skilldefinition), validated and packaged at the mount site. The catalog, the `activate_skill` and `read_skill_resource` tools, and workspace skill discovery are documented in [Agent Behavior](/docs/reference/agent-behavior/#skills).

- Mounting the same skill name twice in one render throws.
- Always-on content needs no skill: import the markdown as a string (any `.md` import loads as text) and pass it to [`useInstruction()`](#useinstruction).

## `useSubagent()`

```ts
function useSubagent(subagent: SubagentDefinition): void;
```

Declare a delegate the model can hand work to through the `task` tool. The definition shape, [`defineSubagent()`](/docs/reference/agent-api/#definesubagent), and [`generalSubagent`](/docs/reference/agent-api/#generalsubagent) are documented in the Agent API; the `task` tool and the delegated conversation are documented in [Agent Behavior](/docs/reference/agent-behavior/#subagents).

- The definition is validated at the mount site. Duplicate delegate names in one render throw.
- The delegate's `agent` function renders in a subagent frame on every render of the root agent, so its closures read current values. Every declared delegate renders, nested delegates included, whether or not the model calls it.
- With at least one declared delegate, the render mounts the `task` tool and an "Available Agents" prompt section listing each delegate's name and description.

## `useInstruction()`

```ts
function useInstruction(text: string): void;
```

Append raw instruction text for the current render. The agent's returned instruction comes first, then `useInstruction` texts in call order, joined with blank lines, as the `flue-instructions` prompt section. The author owns all formatting.

- `text` — non-empty after trimming; anything else throws.
- Callable in root and subagent renders, any number of times.

## `usePersistentState()`

```ts
function usePersistentState<T>(name: string, defaultValue: T): [T, StateSetter<T>];
function usePersistentState<T = unknown>(
  name: string,
): [T | undefined, StateSetter<T, T | undefined>];

type StateSetter<T, P = T> = (value: T | ((previous: P) => T)) => void;
```

Durable per-instance state, stored in the `values` of the instance's `flue.instance` session document and keyed by `name`. The hook returns the committed value as of this render (or `defaultValue` before the first write) and a setter.

- Values must be JSON: plain objects, arrays, strings, finite numbers, booleans, and null. A write of a `Date`, a class instance, or `NaN` throws. Setting `undefined` throws; there is no unset. `defaultValue` is never persisted.
- The updater form runs when the write commits: `previous` is the committed value with the earlier writes applied, or `defaultValue` before the first write. Updaters from parallel tool calls compose. An updater that throws or returns a non-JSON value fails its write, and the tool call or lifecycle point that made it fails with that error. Any function argument is treated as an updater.
- Writing a value structurally equal to the committed one is a no-op.
- A write made inside a tool's `run` commits with that call when `run` returns or throws, in write order, including in a subagent's tool that captured the setter. An aborted call's writes commit too, once its `run` settles. Every write is committed before the commit that records the tool's result, and a write made before a replay-safe tool's `memo` store is committed before the memo, so a rerun that skips the memoized work keeps it. Writes made after the last `memo` store are lost when the call settles as interrupted after a crash. A running call's writes are not visible to renders or to other tool calls until they commit.
- Writes from `useAgentStart` and `useAgentFinish` callbacks commit once every callback of that point returns; a throw at that point commits none of them.
- Writes never post a message or start a model request. A committed write marks the agent for a render, which runs at the next task phase and reads it.
- The setter works only inside a tool's `run` and inside a `useAgentStart` or `useAgentFinish` callback of its render, until that `run` or the point's callbacks settle. It throws everywhere else: during render, in a `useResponseStart` or `useResponseFinish` callback, in code that runs while the agent's own model request is in progress (such as in a provider serving it), and after its tool returned.
- `name` must be a non-empty string. Declaring the same name twice in one render throws. Subagent renders throw.
- The type parameter is compile-time only; nothing validates persisted values.

## `useInitialData()`

```ts
function useInitialData<T = unknown>(): T;
```

Read the instance's creation data: the `initialData` sent with the delivery that created the instance, recorded once in the `flue.instance` session document.

- With an [`initialData` schema static](/docs/reference/agent-api/#agent-statics), the value was validated at creation and the hook returns the schema's parsed output. Without one, the value is returned as sent.
- `initialData` sent to an existing instance is ignored; the recorded value never changes.
- While the creating delivery is admitted, every render already reads its creation data. The value is recorded once that admission succeeds.
- The value is `undefined` when creation carried no data. The type parameter is compile-time only.
- It throws in a subagent render: a delegate has no creation data of its own, so close over a value to share it.

## `useDelivery()`

```ts
function useDelivery(): DeliveredMessage;
```

Read the most recent delivered message the root conversation has placed: the newest `flue.message` entry in its history, as the [`DeliveredMessage`](/docs/reference/agent-api/#deliveredmessage) it carries. During admission, the render sees the message being delivered.

```ts
const delivery = useDelivery();
const transport = delivery.kind === 'user' ? delivery.metadata?.transport : undefined;
```

- A user message's `metadata` is here exactly as delivered; the model never sees it.
- Signals appended by `useAgentStart` or `useAgentFinish` are not delivered messages and do not change the value.
- A message delivered while a run is busy changes the value once Pi places it into the transcript.
- The value comes from the durable transcript, so a run resumed after a crash reads the same value the interrupted one did.
- Throws when there is no delivered message behind the render: in subagent renders, and in a render that runs while the creating delivery's `useAgentStart` callbacks run.

## `useDispatch()`

```ts
function useDispatch(): (
  request: DeliveredMessageInput | Omit<DispatchRequest, 'initialData'>,
) => Promise<DispatchReceipt>;
```

Get a dispatcher bound to this agent instance. The returned function delivers a message to the instance through the same admission as [`dispatch()`](/docs/reference/agent-api/#dispatch) and resolves with its [`DispatchReceipt`](/docs/reference/agent-api/#dispatchreceipt). It takes a message, or a [`DispatchRequest`](/docs/sdk/flue-client/#dispatchrequest) without `initialData`: `{ message, requestId, whenBusy }`.

- A bare string is shorthand for `{ kind: 'user', body }`.
- A request carrying `initialData` throws, because the instance already exists and its creation data never changes.
- The delivery runs the admission hooks (`useAgentStart`, `useResponseStart`) like any other delivery. A tool's own dispatch always finds a run in progress: the message waits as a Pi follow-up and starts the next run once the running one settles. With `whenBusy: 'steer'`, Pi steers it into the running run at its next tool-round boundary instead, one waiting message per boundary, oldest first. A dispatch to an idle instance starts a run.
- Each call without a `requestId` is a new delivery, so a tool rerun after a crash dispatches again. A key derived from the tool's `taskId` (`` `${taskId}:intake` ``), which a rerun keeps, makes the rerun's dispatch return the original receipt. Do not derive it from `toolCallId`: provider call ids are not unique across a conversation, so a later call's dispatch would return an earlier call's receipt and deliver nothing.
- A delivery the instance rejects fails with the [`FlueApiError`](/docs/reference/errors/#flueapierror) an HTTP caller gets for it, with the same `status`, `type`, and envelope. A malformed `requestId` is a `400` `invalid_request`.
- The dispatcher throws during render and from a [`useAgentStart()`](#useagentstart) callback. The hook throws in subagent renders.

## `useDataWriter()`

```ts
function useDataWriter<TSchema extends StandardSchemaV1>(
  name: string,
  options: { schema: TSchema },
): (data: StandardSchemaV1.InferInput<TSchema>) => void;
function useDataWriter(name: string): (data: unknown) => void;
```

Declare a named data part and get a write-only function for it. The name is the part's identity within the run: the first write places the part, and later writes update it, so the part holds the latest value written. The model never sees data parts, and writes never trigger a render.

- `name` — non-empty string, unique per render.
- `options.schema` — a [schema](/docs/reference/agent-api/#schemas) that validates synchronously; each write is validated and the schema's output is written. A mismatch throws. A schema that validates asynchronously throws: an async Valibot schema when the hook runs, any other on its first write. Unknown option fields throw.
- Values must be JSON: plain objects, arrays, strings, finite numbers, booleans, and null. A write of `undefined`, a `Date`, a class instance, or `NaN` throws.
- Parts written by a delivered message's [`useAgentStart()`](#useagentstart) callbacks belong to the run it starts or joins.
- A write made inside a tool's `run` sets the tool call's Pi `details` to `{ data: { [name]: latest } }`, holding the latest value of every name the call wrote. Pi commits details while the call runs, throttled, so clients see progress before the call finishes, and the call's `pi.tool-result` entry carries the final values. A call that throws keeps every value it wrote. A call that is aborted or interrupted by a crash keeps the values committed before it ended. A replay-safe tool that runs again on recovery reports from scratch: the rerun's writes replace the interrupted attempt's.
- Writes from `useAgentStart` and `useAgentFinish` callbacks commit once every callback of that point returns; a throw at that point commits none of them. `useAgentStart()` writes travel in the delivered message's `flue.message` entry; `useAgentFinish()` writes travel in the `flue.response` entry of the answer they ran for, as `data`, an object holding each name's latest value.
- The writer works only inside a tool's `run` and inside a `useAgentStart` or `useAgentFinish` callback of its render, until that `run` or the point's callbacks settle. It throws everywhere else: during render; in a `useResponseStart` or `useResponseFinish` callback, which only returns metadata (a throw in `useResponseStart` rejects the delivery); in code that runs while the agent's own model request is in progress, such as in a provider serving it; after its tool returned; and inside a delegate's tool call, whose details stay in the delegate's conversation. The hook throws in subagent renders.
- A model call made inside a tool's `run` or a `useAgentStart` or `useAgentFinish` callback, such as `harness.prompt()` in a harness tool, runs within that `run` or callback, so writes from it work.
- A provider can show that the agent's model request is waiting through Pi's live generation state, the `generation` field of the `pi.live` document, which clients see live and when they connect mid-wait. A response with `stopReason: 'deferred'` and a `DeferredHandle`, from a provider that implements `fetchDeferred`, sets `generation.deferred` to `{ pollAt }` while Pi polls; it carries no text of the provider's. A retryable error sets `generation.retry` to `{ at, error }` with the provider's error text, but ends the attempt, counts against [`retry`](#conversationretrypolicy), and leaves the error answer in the transcript.
- Parts reach clients in the conversation view, placed per run by [`conversationMessages()`](/docs/sdk/conversation-messages/#dataconversationmessage), and as the latest value by name across the run on [`AgentReply.data`](/docs/reference/agent-api/#agentreply), the reply body of [`GET /:id/submissions/:submissionId`](/docs/reference/http-protocol/#get-idsubmissionssubmissionid).

## `useAgentStart()`

```ts
function useAgentStart(run: (ctx: AgentStartContext) => void | Promise<void>): void;

interface AgentStartContext {
  readonly append: (message: AgentAppendMessage) => void;
  readonly sandbox: ExecutionEnv;
  readonly context: Context;
  readonly log: FlueLogger;
}
```

Run a callback each time a message is delivered to the instance, during admission, after the message's MCP connections and model resolve and before the message enters the transcript.

- Runs once per delivery, including deliveries to a busy instance. Guard once-per-instance work with persistent state.
- Deliveries to one instance are admitted one at a time, in arrival order. Each delivery's callbacks see the state the deliveries before it committed, and its message enters the transcript after theirs. A slow callback delays the admission of every delivery behind it.
- Callbacks run in declaration order, each awaited before the next.
- `ctx.append` adds a signal to the delivered message: each appended signal is rendered as signal XML and added as a text block after the message's own content, in append order, in the same transcript entry. It accepts an [`AgentAppendMessage`](#useagentfinish) and validates it.
- `ctx.sandbox` is the agent's [`sandbox`](/docs/reference/agent-api/#sandbox). Reading it throws when the agent has none. In an agent that declares a sandbox, the sandbox is created before the hook runs.
- `ctx.context` is the callback's Pi `Context`. Pass it to `sandbox` methods.
- `ctx.log` is the instance logger; the model never sees it.
- Admission is not cancelled. Aborting the instance waits for the admission to finish, then aborts the admitted message, which settles `unanswered` with reason `aborted`.
- A throw rejects the delivery: the delivered message is not admitted, and no callback's state writes or data parts commit, so a retry finds the state as it was before the rejected delivery and runs the callbacks again; keep their external side effects idempotent. A rejected delivery that would have created the instance does not create it, and its `initialData` is not recorded.
- Appended signals reach the model only with an admitted message. Acknowledge external work they carry, such as deleting a queue row, once the delivery is admitted (after `dispatch()` resolves, or from a later hook or tool), not from the callback. The callbacks' writes commit in the same commit that admits the message, so a crash keeps both or neither, and a retry with the delivery's `requestId` returns the original receipt without running the callbacks again.
- The `useDispatch()` dispatcher throws when called from a callback, because the dispatched delivery would run the callbacks again. Do not dispatch to this instance, or abort it, from a callback by any other route either: the send never settles. Use `ctx.append` to put extra context in front of the model.
- Throws in subagent renders.

## `useAgentFinish()`

```ts
function useAgentFinish(run: (ctx: AgentFinishContext) => void | Promise<void>): void;

interface AgentFinishContext {
  readonly response: AgentResponse;
  readonly append: (message: AgentAppendMessage) => void;
  readonly sandbox: ExecutionEnv;
  readonly context: Context;
  readonly log: FlueLogger;
}

interface AgentResponse {
  readonly messages: readonly Message[];
}

interface AgentAppendMessage {
  kind: 'signal';
  type: string;
  body: string;
  attributes?: Record<string, string>;
  tagName?: string;
}
```

Run a callback each time the root conversation's model yields a final answer, before Pi records it. The callback runs from Pi's `onYield` generation hook.

- Callbacks run in declaration order, each awaited before the next.
- `ctx.append` adds a signal. When any callback appended, the signals are rendered as signal XML, joined with blank lines, and returned to Pi as the `onYield` continuation: Pi records the answer, appends the text as a user message, and continues the run with another generation. Pi drops the continuation when a delivered message is waiting at that boundary; the run then ends and the waiting message starts the next run. An appended signal is not a delivery: it runs no `useAgentStart` callbacks and creates no submission.
- `append` accepts only `kind: 'signal'` messages with a non-empty `type`, a string `body`, string-valued `attributes`, and a `tagName` matching `/^[A-Za-z_][A-Za-z0-9_.-]*$/`. Unknown fields throw. A `kind: 'user'` message throws.
- `ctx.response.messages` are the response's Pi `Message`s (from `@earendil-works/pi-ai`, re-exported as a type from `@flue/runtime`), read from the transcript: everything from the first input of the current run through the yielded answer, which is last. They include the inputs (and inputs steered into the run), Pi's system prompt updates, assistant turns, tool results, and the user messages of earlier continuations. Use them to check what the response did, for example whether a `toolResult` for a given `toolName` exists without `isError`.
- Answers that end with an `error` or `aborted` stop reason do not run the callbacks.
- No continuation limit is applied by Flue.
- `ctx.sandbox`, `ctx.context`, and `ctx.log` are as for [`useAgentStart()`](#useagentstart), except that `ctx.context.abortSignal` is the run's abort signal: it fires when the instance is aborted.
- A throw from any `useAgentFinish` or `useResponseFinish` callback at the yield is reported to [`onReport()`](/docs/reference/agent-api/#onreport), and the answer settles without a continuation: none of the yield's state writes, data parts, appended signals, or metadata commit. Throws in subagent renders.
- After a crash, `useAgentFinish` may run again; keep side effects idempotent. A crash before Pi records the answer reruns the model request, and the callbacks run again for the new answer.

## `useResponseStart()`

```ts
function useResponseStart(
  run: (ctx: ResponseStartContext) => Record<string, unknown> | void,
): void;

interface ResponseStartContext {
  readonly metadata: Record<string, unknown>;
  readonly log: FlueLogger;
}
```

Record response metadata for a delivered message. Callbacks run synchronously during admission, after the `useAgentStart` callbacks. A non-empty deep-merged result is stored as `startMetadata` on the message's `flue.message` entry. Clients do not read it there: each time the run the message joins yields an answer, the start metadata of every input in the run is merged into that answer's `flue.response` entry, described under [`useResponseFinish()`](#useresponsefinish). That entry is written even when the agent declares no `useResponseFinish`.

- Runs once per delivery.
- `ctx.metadata` is the metadata accumulated by earlier callbacks of this delivery, in declaration order.
- When a message is steered into a running response, its start metadata merges into that response's metadata after the earlier inputs', so its keys win.
- Returns compose by deep merge: plain objects merge recursively, later keys win, `undefined` values are skipped, and the keys `__proto__`, `constructor`, and `prototype` are dropped. Returning `undefined` or `null` contributes nothing.
- A returned promise, array, or non-object throws. A throw rejects the delivery.
- State setters and data writers throw in the callback.
- The model never sees response metadata, and recording it does not trigger a render.
- Clients read the metadata on the response's final answer, [`AssistantConversationMessage.metadata`](/docs/sdk/conversation-messages/#assistantconversationmessage), and in the reply's `metadata`. A response that fails before yielding an answer carries no metadata.
- Throws in subagent renders.

## `useResponseFinish()`

```ts
function useResponseFinish(
  run: (ctx: ResponseFinishContext) => Record<string, unknown> | void,
): void;

interface ResponseFinishContext {
  readonly metadata: Record<string, unknown>;
  readonly response: AgentResponse;
  readonly log: FlueLogger;
}
```

Record response metadata when the model yields an answer. Callbacks run synchronously at each yield, after the `useAgentFinish` callbacks, whether or not the run continues: Pi decides that when it records the answer. The answer's metadata, the `useResponseStart` metadata of the run's inputs deep-merged with what the callbacks contribute, is then written as the `metadata` of one `flue.response` entry, committed directly before Pi records the answer. A response that `useAgentFinish` continues has one entry per answer, and the response's metadata is its final answer's.

- `ctx.metadata` starts as the `useResponseStart` metadata of the run's inputs, deep-merged in input order, and accumulates earlier callbacks' contributions. A message steered into a running response is one of the run's inputs, so its start metadata joins the response it is answered in, and its keys win over the earlier inputs'.
- `ctx.response` is the same view as `useAgentFinish`'s, with the yielded answer last.
- The return and merge rules match [`useResponseStart()`](#useresponsestart). A throw, or a returned promise, array, or non-object, is reported to [`onReport()`](/docs/reference/agent-api/#onreport) and the answer settles without metadata, and without the yield's `useAgentFinish` state writes, data parts, and appended signals.
- State setters and data writers throw in the callback.
- Clients read the metadata on the response's final answer, [`AssistantConversationMessage.metadata`](/docs/sdk/conversation-messages/#assistantconversationmessage), and in the reply's `metadata`. A response that fails before yielding an answer carries no metadata.
- Throws in subagent renders.

## Custom hooks

A custom hook is a plain function, named with a `use` prefix by convention, that calls other hooks. Hooks called inside it record exactly as if the agent body had called them directly, in the same call order. Custom hooks may take arguments, return values to the agent body, and call other custom hooks.

```ts
function useRetention(active: () => boolean) {
  useTool({
    ...offerCredit,
    run: (ctx) => (active() ? offerCredit.run(ctx) : 'Refused: no churn risk on record.'),
  });
  useInstruction(
    'Only while the customer is weighing cancellation: you may offer retention incentives.',
  );
}
```

All [rules of hooks](#rendering-and-the-rules-of-hooks) apply through custom hooks unchanged. Per-render uniqueness (one `useModel`, one `useSandbox`, unique names) counts hooks called through any depth of custom hooks.

## See also

- [Agent API](/docs/reference/agent-api/) — agent functions, `dispatch()`, `init()`, `start()`, routing, the harness, and the resource helpers.
- [Agent Behavior](/docs/reference/agent-behavior/) — the tools, prompt sections, and limits an agent runs with.
- [Errors](/docs/reference/errors/) — the error classes hooks and tools throw.
