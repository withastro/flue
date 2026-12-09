---
title: Migration Guide
description: Upgrade a Flue 2 application to Flue 3, covering storage, tools, sandboxes, channels, the SDK and wire protocol, and Cloudflare deployments.
lastReviewedAt: 2026-07-23
---

Flue 3 runs every agent instance on [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable), the durable runtime of the Pi agent harness. Agent functions, hooks, routing, and `dispatch(...)` keep their shape, while storage, sandboxes, the client protocol, and the Cloudflare build change to match Pi.

This guide covers each change from Flue 2, with the Flue 2 code next to its Flue 3 replacement, and ends with a [checklist](#migration-checklist). Read [Durability](/docs/guide/durability/) and [Database](/docs/guide/database/) first for the model the changes follow.

## Flue 2 data is not carried over

Flue 3 stores instances in Pi Durable's storage format and reads nothing written by Flue 2. Conversations, pending submissions, persistent state, and initial data from a Flue 2 deployment are not visible after the upgrade, and there is no import path.

- If Flue 2 conversations are disposable, deploy Flue 3 with fresh storage. Instances start empty on first contact.
- If you need data from them, export it through your Flue 2 application before upgrading, for example by reading each conversation with the Flue 2 SDK's `history()`, and re-seed it in Flue 3 through `initialData` or your own database.

On Node.js, point `db.ts` at a new location. On Cloudflare, see [Cloudflare deployments](#cloudflare-deployments) for retiring the Flue 2 Durable Objects.

## Storage and `db.ts`

`db.ts` now default-exports a storage that opens one Pi storage per agent instance. The Flue 2 database packages, `@flue/postgres`, `@flue/libsql`, `@flue/mysql`, `@flue/mongodb`, and `@flue/redis`, are removed, along with their blueprints.

The built-in `sqlite()` storage takes a **directory** and keeps one SQLite file per instance:

```ts title="src/db.ts"
// Flue 2
import { sqlite } from '@flue/runtime/node';
export default sqlite('./data/flue.db');

// Flue 3
import { sqlite } from '@flue/runtime/node';
export default sqlite('./data/agents');
```

`@flue/runtime/node` also exports `jsonl(directory)` and `memory()`. Without a `db.ts`, a built server keeps instances in memory, as before. `vite dev` now uses `node_modules/.cache/flue/dev-storage` and `flue run` uses `node_modules/.cache/flue/run`, so the Flue 2 `dev.db` and `run.db` cache files can be deleted.

For Postgres, libSQL, MySQL, MongoDB, Redis, or any other backend, generate a storage with the database blueprint and a link to the backend's documentation:

```sh
flue add database https://www.postgresql.org/docs/current/
```

The result default-exports a `FlueStorage`, an object with `open(address)` and `exists(address)`. See [Database](/docs/guide/database/#other-backends). Flue 2 adapters' `migrate()` and `connect()` boot steps have no equivalent, since storages open per instance on first contact.

Standalone scripts pass the storage to `start({ db })` as before.

## The `durability` static is removed

Flue 2 agents could set per-agent attempt and timeout limits. Flue 3 has no `durability` static. Pi Durable retries transient provider errors with backoff and resumes interrupted work under one set of rules, described in [Durability](/docs/guide/durability/#what-resumes-after-an-interruption). Delete the assignment:

```ts
// Flue 2
IssueTriage.durability = { maxAttempts: 5, timeoutMs: 7_200_000 };

// Flue 3: remove the line.
```

Flue 3 ignores the property, so leaving it in place has no effect.

## Instance `uid` is removed

One storage holds one instance, and instances are never deleted, so Flue 3 instances have no `uid`. Receipts and replies no longer carry it. The `uid` option is removed from `dispatch()`, `init()`, `@flue/sdk`, and `@flue/react`, along with `AgentInstanceExistsError` and the `--uid` and `--new` flags of `flue run`. A send to an id always creates or continues the instance. To keep a retried job from sending its message twice, give the send a `requestId`, or pass `flue run --request-id` in place of `--new`: the retry returns the original submission.

`flue run --json` prints the settled `AgentReply` plus `id` and `agent`: `{ id, agent, submissionId, requestId?, status, reason?, detail?, text, data, metadata? }`, where `status` is `done` or `unanswered`. It replaces `outcome` (`completed`, `failed`, `aborted`), `message`, and the nested `error`; scripts that read `.message` read `.text`. A setup failure prints `{ error }` with no `status`.

`flue run --data` is renamed `--initial-data`, matching `initialData` everywhere else.

## Built-in tools

The built-in sandbox tools are Pi's coding tools: `read`, `write`, `edit`, and `bash`. The Flue 2 `grep` and `glob` tools are removed, and agents search files through `bash`. Instructions or skills that name `grep` or `glob` as tools should name shell commands instead.

`task`, `activate_skill`, and `read_skill_resource` appear as before when the agent has subagents or skills.

## Sandbox adapters

A sandbox is now Pi's `ExecutionEnv`, the environment interface Pi's coding tools run against. `SandboxFactory.createSandbox` receives `{ id }` and returns the `ExecutionEnv`.

`sandboxFromDriver(driver, cwd)` and `bash(factory)` now return a **factory**, so a driver-based adapter wraps its driver inside `createSandbox`:

```ts
// Flue 2
export function workspaces(client: ProviderClient): SandboxFactory {
  return {
    async createSandbox({ id }) {
      const box = await client.findOrCreate(id);
      return sandboxFromDriver(driverFor(box), '/workspace');
    },
  };
}

// Flue 3
export function workspaces(client: ProviderClient): SandboxFactory {
  return {
    async createSandbox(options) {
      const box = await client.findOrCreate(options.id);
      return sandboxFromDriver(driverFor(box), '/workspace').createSandbox(options);
    },
  };
}
```

`SandboxDriver` requires `readFile`, `writeFile`, and `exec`; `stat`, `readdir`, `mkdir`, and `rm` are optional and run through `exec` when omitted. `readFile` returns the file's bytes and replaces `readFileBuffer`, and `exists` is removed: the environment answers existence checks from `stat`, so `stat` rejects a missing path with an `ENOENT` code or a `No such file or directory` message.

Copied sandbox blueprints need regenerating. Run `flue add sandbox <provider>` again and let your coding agent apply the updated guide. The [Sandboxes](/docs/ecosystem/#sandboxes) catalog lists the current blueprints. The Cloudflare Computer blueprint is removed.

In Flue 2, a factory built inline in the agent body, like `useSandbox(bash(() => new Bash()))`, was a new value at every render and replaced the sandbox each time the agent re-rendered. In Flue 3, `useSandbox(sandbox)` is static: a static sandbox can never change, and a render that passes a different factory throws. Move the factory to module scope, or use the function form, `useSandbox(() => factory, deps)`, which creates the factory again only when a dep changes, as with React's `useMemo`:

```ts
// Flue 2
export function Coder({ id }: AgentProps) {
  useSandbox(bash(() => new Bash()));
  useSandbox(local({ cwd: `/srv/checkouts/${id}` }));
  return 'Work in the repository.';
}

// Flue 3
const scratch = bash(() => new Bash());

export function Coder({ id }: AgentProps) {
  useSandbox(scratch);
  // or, when the factory reads render values:
  useSandbox(() => local({ cwd: `/srv/checkouts/${id}` }), []);
  return 'Work in the repository.';
}
```

A module-scope `useSandbox(sandbox)` call needs no change. A conditional swap between module-scope factories becomes `useSandbox(() => (debugging ? repro : scratch), [debugging])`.

The `useSandbox()` options argument and `UseSandboxOptions` are removed. Set the working directory on the factory instead: `local({ cwd })`, `cloudflareSandbox({ cwd, ... })`, or `sandboxFromDriver(driver, cwd)`.

A `tools(sandbox, options)` function on a factory is removed: an agent with a sandbox always gets Pi's `read`, `write`, `edit`, and `bash`. A same-name tool from a [`useExtension()`](/docs/reference/agent-hooks-api/#useextension) extension replaces one of them.

### `harness.sandbox` becomes `sandbox`

A tool reaches the sandbox by declaring `sandbox: true`, which adds a `sandbox` parameter to `run`; `harness.sandbox` is removed. `useAgentStart` and `useAgentFinish` contexts carry `sandbox` too. `sandbox` is the `ExecutionEnv` itself, and the `Sandbox` type is removed: import `ExecutionEnv` from `@flue/runtime` instead. Its methods take a Pi `Context` as their last argument and return a `Result` instead of throwing. Every tool's `run` receives that context as `context`:

```ts
// Flue 2
harness: true,
async run({ harness }) {
  const config = await harness.sandbox.readFile('config.json');
  return { output: JSON.parse(config) };
}

// Flue 3
sandbox: true,
async run({ sandbox, context }) {
  const config = await sandbox.readTextFile('config.json', context);
  if (!config.ok) throw config.error;
  return config.value;
}
```

The method names follow `ExecutionEnv`:

- `readFile` becomes `readTextFile`.
- `readFileBuffer` becomes `readBinaryFile`.
- `readdir` becomes `listDir`, which returns file info.
- `stat` becomes `fileInfo`.
- `mkdir` becomes `createDir`.
- `rm` becomes `remove`.
- `exec` keeps its name and takes `(command, options, context)`.

## Harness prompts are bare

In Flue 2, `harness.prompt()` inherited the agent's instructions, tools, skills, and subagents. In Flue 3 it runs in a bare scratch conversation: the model gets the prompt text and no agent configuration. A tool that declares both `harness: true` and `sandbox: true` gives its prompts the sandbox tools (`read`, `write`, `edit`, `bash`).

- Put the instructions a prompt needs into its text, or move the work to a [subagent](/docs/guide/subagents/), which has instructions, tools, and skills of its own.
- Add `sandbox: true` to harness tools whose prompts rely on the file and shell tools.
- `useAgentStart` and `useAgentFinish` contexts no longer carry `harness`. A lifecycle callback calls a model with pi-ai directly; see [Event hooks](/docs/guide/agent-hooks/#event-hooks).
- `PromptOptions.tools` is removed. Mount the tool on the agent or a subagent instead.
- `harness.compact()` is removed. Compaction runs automatically; see [Compaction](/docs/guide/models/#compaction).
- A prompt response's `model` is Pi's `ModelRef`, `{ provider, modelId }` (`id` becomes `modelId`), and its `usage` is pi-ai's `Usage`. The `PromptModel` and `PromptUsage` types are removed; use `ModelRef` and `Usage`, exported as types from `@flue/runtime`.

## Tool results

A tool's `run` returns Pi's tool result. A string is still text for the model. The other return shapes change:

- The `output` schema is now `structuredOutput`. Return `{ structuredOutput }`, which programs calling the tool receive typed and the model reads as JSON text.
- A schema-less `{ output: value }` becomes `JSON.stringify(value)`.
- `output` now holds Pi content blocks, text and images.
- `terminate: true` becomes `control: { terminate: true }`.
- `isError: true` returns an error result without throwing.
- Returning nothing gives the model an empty result.
- A pipe ending in `v.transform` needs a schema after it in a `structuredOutput` schema.
- `ToolInputValidationError`, `ToolOutputValidationError`, and `ToolOutputSerializationError` are removed. The model still receives each failure as an error result. `ToolOutput` becomes `ToolStructuredOutput`.

```ts
// Flue 2
output: v.object({ inStock: v.number() }),
async run({ data }) {
  return { output: await inventory.lookup(data.sku), terminate: true };
}

// Flue 3
structuredOutput: v.object({ inStock: v.number() }),
async run({ data }) {
  return { structuredOutput: await inventory.lookup(data.sku), control: { terminate: true } };
}
```

Copied channel blueprints return `{ output }` from their outbound tools; apply each blueprint's Upgrade Guide diff.

## Finish hooks and response metadata

`useAgentFinish` and `useResponseFinish` receive the response as Pi messages. `response.toolCalls` and `response.usage` are removed; `response.messages` holds every message from the delivered input through the final answer, including tool calls and tool results:

```ts
// Flue 2
const posted = response.toolCalls.some((call) => call.tool === 'post_message' && !call.isError);

// Flue 3
const posted = response.messages.some(
  (message) =>
    message.role === 'toolResult' && message.toolName === 'post_message' && !message.isError,
);
```

For token usage, sum `usage` over the assistant messages in `response.messages`. `useResponseFinish`'s `metadata` now includes the `useResponseStart` metadata of the response.

Clients read metadata from both hooks on the response's final answer: `AssistantConversationMessage.metadata` from `conversationMessages()`. `UserConversationMessage.responseMetadata` is removed. On the wire, the response's merged metadata is on a `flue.response` entry written directly before the final answer, instead of a `responseMetadata` field on the `flue.message` entry. See [`AssistantConversationMessage`](/docs/sdk/conversation-messages/#assistantconversationmessage).

## Telemetry and PDF attachments

Flue 3 has no telemetry API. `observe()`, `instrument()`, the `@flue/opentelemetry` package, `createCloudflareTracing()`, the Sentry and Braintrust blueprints, and the `tracing` config option are removed. Delete the imports and calls, and remove `tracing` from `flue.config.ts` and `flue()` options, where it now fails config validation.

Delivered messages carry text and images. PDF and other document attachments are removed, along with the attachments route and the SDK's `attachmentUrl()`. Convert documents to text before sending them:

```ts
// Flue 2
await conversation.send({
  message: {
    kind: 'user',
    body: 'Summarize this quote.',
    attachments: [{ type: 'document', data, mimeType: 'application/pdf' }],
  },
});

// Flue 3
const text = await pdfToText(data); // your own conversion
await conversation.dispatch({ kind: 'user', body: `Summarize this quote.\n\n${text}` });
```

## The wire protocol

The instance HTTP surface is rebuilt around Pi submissions and Pi's conversation view. Durable Streams offsets, `view=history` and `view=updates`, history paging, `HEAD /:id`, and the attachments route are removed. The routes `createAgentRouter` mounts are:

- `POST /:id` delivers a message and answers `202` with `{ submissionId }`. The body is the SDK's `DispatchRequest`, `{ message, initialData?, requestId?, whenBusy? }`, so the message's fields move under `message`; a bare string `message` is a user message. `submissionId` is Pi's submission id, a number rather than a string, and `read()` takes the receipt or the number. The receipt no longer carries `acceptedAt`.
- `GET /:id` returns Pi's `ConversationView` of the conversation as JSON, or with `Accept: text/event-stream`, the view followed by the Chord operations of each commit (Pi's `Conversation.watch()`).
- `GET /:id/submissions/:submissionId` returns the submission's reply, or `202` while it is pending. `?wait=<seconds>` holds the request up to 30 seconds.
- `POST /:id/submissions/:submissionId/abort` withdraws one queued message (Pi's `abortSubmission`).
- `POST /:id/abort` aborts the running work and queued messages.

`getAgentInstance()`, `AgentInstanceInfo`, and `GET /:id/info` are removed. `view()` rejects with `agent_instance_not_found` (404) for an instance that does not exist.

`idempotencyKey` is renamed `requestId`, Pi's name for the same deduplication key. A repeated key returns the original receipt as is; receipts no longer carry `deduplicated`. The `409` idempotency conflict is removed. See [Routing](/docs/guide/routing/#the-instance-url) and the [HTTP Protocol](/docs/reference/http-protocol/).

Every response carries a `flue-protocol` version header, and `@flue/sdk` throws a `FlueProtocolError` when a server speaks a different version, so upgrade the SDK and the server together.

## Agent SDK

`@flue/sdk` follows the new protocol. The client methods are `dispatch()`, `read()`, `abortSubmission()`, `abort()`, `view()`, `watch()`, and `entries()`:

```ts
// Flue 2
const admission = await conversation.send({ message: { kind: 'user', body: 'Hello' } });
const reply = await conversation.read(admission);

// Flue 3
const receipt = await conversation.dispatch('Hello');
const reply = await conversation.read(receipt);
if (reply.status !== 'done') throw new Error(reply.reason);
```

The changes in detail:

- `send()` is `dispatch()`. It takes the message, a string, or `{ message, initialData, requestId, whenBusy }`, with `{ signal }` as a second argument; `idempotencyKey` is renamed `requestId`.
- `read(receipt)` waits for the submission to settle and resolves with the reply, with Pi's settled `status`: `done`, or `unanswered` with Pi's `reason` (`aborted`, `faulted`, ...) and `detail` at the top level. It does not throw for an unanswered submission. `FlueExecutionError` is removed.
- `abort()` resolves with `{ aborted }`.
- `abortSubmission(receipt)` is new: Pi's `abortSubmission`, which withdraws one still-queued message and resolves `'aborted'`, `'already_placed'`, or `'settled'`. It does not stop a running response; `abort()` does.
- `history()`, `historyBefore()`, `observe()`, `readSubmissionReply()`, and `attachmentUrl()` are removed. Use `view()` for a point-in-time read of the conversation's newest entries and `watch()` to follow it live, and project a view into display messages with `conversationMessages()`. A view holds a window of the newest entries; older history is not paged.

`reply.data` holds the latest value of each `useDataWriter()` part by name, no longer wrapped in an array. A Flue 2 array held one element, the latest write, so read the value directly:

```ts
// Flue 2
const result = reply.data.result[0]; // or reply.data.result.at(-1)

// Flue 3
const result = reply.data.result;
```

Conversation messages use Pi's message shape. `FlueConversationMessage` and its `parts` are replaced by `ConversationMessage`, whose `type` is `user`, `assistant`, `data`, or one of Pi's own entries (`pi.user`, `pi.compaction`, `pi.reset`). `observe()`'s `FlueConversationState` is replaced by `createConversation()`'s snapshot, which carries Pi's `ConversationView` as `view`; a failed or stopped response shows as its assistant message's Pi `stopReason`. See the [Agent SDK](/docs/sdk/overview/).

## `init()` returns the SDK client

`init(agent, { id })` from `@flue/runtime` returns the same `FlueClient` as `createFlueClient()`, running its requests in process. `AgentInstanceHandle` is removed. App code and remote code make the same calls, and `watch()` and `createConversation()` work on an `init()` client too. The client's requests skip `app.ts` middleware, as `init()` calls always have. See [Calling Agents](/docs/guide/calling-agents/).

`read()` resolves with the reply whatever its `status`, and does not throw for an unanswered one. `AgentRunError` is removed:

```ts
// Flue 2
try {
  const reply = await agent.read(receipt);
} catch (error) {
  if (error instanceof AgentRunError) console.error(error.outcome);
}

// Flue 3
const reply = await agent.read(receipt);
if (reply.status !== 'done') console.error(reply.reason, reply.detail);
```

Other failures reject with `FlueApiError` (re-exported from `@flue/runtime`), the same error a remote caller sees. `AgentInstanceNotFoundError` and `SubmissionNotFoundError` are no longer exported; branch on `error.status` and `error.type` (`agent_instance_not_found`, `submission_not_found`, `invalid_request`) instead. The top-level `dispatch(agent, { id, message })` is shorthand for `init(agent, { id }).dispatch(...)` and rejects the same way.

## React

`useFlueAgent()` returns the projected conversation plus `send()` and `abort()`:

```tsx
// Flue 2
await agent.sendMessage(input);
agent.messages.map((message) =>
  message.parts.map((part) => (part.type === 'text' ? <p>{part.text}</p> : null)),
);

// Flue 3
await agent.send(input);
agent.messages.map((message) => {
  if (message.type === 'user' || message.type === 'local') return <p>{message.message.body}</p>;
  if (message.type !== 'assistant') return null;
  return message.message.content.map((block) =>
    block.type === 'text' ? <p>{block.text}</p> : null,
  );
});
```

Assistant messages hold Pi content blocks in `message.message.content`, with tool-call state in `message.tools`. `useDataWriter` writes arrive as `data` messages. `status` is `connecting`, `idle`, `sending`, `running`, or `error`. `failedSends` is removed: a rejected send stays in `messages` with `status: 'failed'`. `send()` takes what the SDK's `dispatch()` takes. `AgentStatus` and `FailedSend` are removed; use the re-exported SDK types such as `ConversationSnapshot`, `ConversationSnapshotMessage`, and `ConversationStatus`. See [React](/docs/guide/react/).

## Cloudflare deployments

### Worker config

Flue no longer writes a merged `.flue-vite.wrangler.jsonc` or a `.flue-vite/` directory. Pass `flueWorkerConfig()` to the Cloudflare plugin instead:

```ts title="vite.config.ts"
// Flue 2
plugins: [flue(), cloudflare()],

// Flue 3
import { flue, flueWorkerConfig } from '@flue/vite';
plugins: [flue(), cloudflare({ config: flueWorkerConfig() })],
```

Remove `.flue-vite/` and `.flue-vite.wrangler.jsonc` from `.gitignore`. `flueWorkerConfig()` adds the Worker entry, one Durable Object export per agent, and the `nodejs_compat` flag. Generated class names are unchanged. The Worker config itself moves from `wrangler.jsonc` to `cloudflare.config.ts`, as the next section describes.

### `wrangler.jsonc` becomes `cloudflare.config.ts`

This change applies to Flue 2 projects and to projects on Flue 3.0.0-beta.1. The Cloudflare target builds with `@cloudflare/vite-plugin` 2 and deploys with the `cf` CLI. Wrangler is no longer part of a Flue project. The Cloudflare plugin loads the Worker config from `cloudflare.config.ts` at the project root and passes it through `flueWorkerConfig()`. `vite dev` and `vite build` fail without the file.

Create `cloudflare.config.ts` before you run any `cf` command in the project. In a project without one, `cf` runs Cloudflare's automatic project configuration and writes a configuration of its own. Carry the Worker's settings over from `wrangler.jsonc`, then delete `wrangler.jsonc`:

```ts title="cloudflare.config.ts"
import { bindings, defineConfig, triggers } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    env: {
      AI: bindings.ai(),
      ANTHROPIC_API_KEY: bindings.secret(),
    },
    triggers: [triggers.scheduled({ schedule: '0 9 * * *' })],
  },
});
```

#### Packages and commands

- The `wrangler` dev dependency becomes `cf`, and `@cloudflare/vite-plugin` moves to version 2.
- `wrangler deploy` becomes `cf deploy`, which runs `vite build` itself, so a `"deploy": "vite build && wrangler deploy"` script becomes `"deploy": "cf deploy"`.
- `wrangler login` becomes `cf auth login`.
- `wrangler secret put NAME` becomes `cf workers secrets update NAME --worker <worker-name>`, and `wrangler deploy --secrets-file <path>` becomes `cf deploy --secrets-file <path>`.
- The build output moves from `dist/` to `.cloudflare/output/`, and local dev state from `.wrangler/` to `.cloudflare/`. Replace `.wrangler/` with `.cloudflare/` in `.gitignore`.
- The dev URL that fires a scheduled handler, `/cdn-cgi/handler/scheduled`, becomes `/cdn-cgi/local/scheduled`.

#### Worker config fields

- Top-level `name`, `compatibility_date`, and `compatibility_flags` become `worker.name`, `worker.compatibilityDate`, and `worker.compatibilityFlags`. Other fields move under `worker` in camelCase as well, such as `observability` and `limits.cpuMs`. Flue adds `nodejs_compat`, so you can leave it out.
- Bindings move into `worker.env` as `bindings.*()` calls. `"ai": { "binding": "AI" }` becomes `AI: bindings.ai()`.
- `"triggers": { "crons": [...] }` becomes `triggers: [triggers.scheduled({ schedule })]`, one entry per cron expression.
- A local `.dev.vars` or `.env` value reaches the Worker only when `worker.env` declares it as a secret, for example `ANTHROPIC_API_KEY: bindings.secret()`. Declare every provider key the agents read.
- Wrangler environments (`env.staging`) become Vite modes. Export a function, `defineConfig(({ mode }) => ({ worker: { ... } }))`, and deploy with `cf deploy --mode staging`.

#### Durable Objects

- Delete the `migrations` array. Flue declares every agent's Durable Object class in the Worker's `exports`, so agents need no config entry. The first `cf deploy` switches the Worker from migrations to `exports`. Stored instances are unchanged, and the Worker can't return to migrations afterward. `cf` can't apply a migration to an existing Worker, so express a rename or deletion that isn't deployed yet as an `exports` entry, and leave out the ones already applied.
- Renaming or removing an agent becomes an `exports` entry under the old class name: `exports.durableObject({ state: 'renamed', renamedTo: 'FlueNewAgent' })` keeps its instances, and `{ state: 'deleted' }` destroys them. See [Renaming and removing agents](/docs/guide/cloudflare-target/#renaming-and-removing-agents).
- A Durable Object class of your own in `cloudflare.ts` becomes an `exports` entry, `SalesforceAuthCache: exports.durableObject({ storage: 'sqlite' })`, plus a `bindings.durableObject({ worker: '<worker-name>', exportName: 'SalesforceAuthCache' })` binding in `env` when code reaches it through `env`. Use `storage: 'legacy-kv'` for a class created with `new_classes`. A Durable Object class without an `exports` entry fails when the Worker starts.
- A Workflow class becomes an `exports.workflow({ name })` entry, bound with `bindings.workflow()`.
- Flue no longer generates the `FLUE_<NAME>_AGENT` Durable Object bindings on `env`. Reach agents with `dispatch()`, `init()`, or a mounted route. `FlueDurableObjectIdentity.bindingName` is removed from `getDurableObjectIdentity()`.
- A `containers` entry keyed by `class_name` becomes a `defineContainer()` in the top-level `containers` array, attached to the agent's generated class with an `exports` entry that keeps `storage: 'sqlite'`:

```ts title="cloudflare.config.ts"
import { defineConfig, defineContainer, exports } from 'cf/config';

const sandbox = defineContainer({
  name: 'assistant-sandbox',
  schedulingPolicy: 'durable-object',
  images: { sandbox: { dockerfile: './Dockerfile' } },
});

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    exports: {
      FlueAssistantAgent: exports.durableObject({ storage: 'sqlite', container: sandbox }),
    },
  },
  containers: [sandbox],
});
```

#### `vite.config.ts`

- `flue()` and `cloudflare({ config: flueWorkerConfig() })` stay as they are. Remove a `configPath` option passed to `cloudflare()`.
- The Cloudflare plugin names the Worker's Vite environment `ssr`, so options under `environments.<workerName>`, such as `optimizeDeps`, move to `environments.ssr`.

### Agent classes

The generated class is built on the Cloudflare Agents SDK's Pi Durable integration. The per-module `cloudflare` export and `extend()` from `@flue/runtime/cloudflare` are removed, and generated agent classes can't be extended or wrapped. Move Durable Object code that lived in `extend({ base })` into your own class exported from `cloudflare.ts`, and call it from tools through its binding:

```ts
// Flue 2: src/agents/support.ts
export const cloudflare = extend({
  base: (Base) =>
    class extends Base {
      async refreshToken() {
        /* ... */
      }
    },
});

// Flue 3: src/cloudflare.ts
import { DurableObject } from 'cloudflare:workers';

export class TokenCache extends DurableObject {
  async refreshToken() {
    /* ... */
  }
}
```

Declare the new class in the `exports` of `cloudflare.config.ts`, with a binding if tools reach it through `env`. A leftover `cloudflare` export in an agent module is ignored. See [The `cloudflare.ts` entrypoint](/docs/guide/cloudflare-target/#the-cloudflarets-entrypoint).

### `getCloudflareContext()` is removed

`getCloudflareContext()` and the `CloudflareContext` type are removed from `@flue/runtime/cloudflare`. Read bindings from `cloudflare:workers`, the Durable Object's SQLite database with `getDurableObjectSql()`, and the identity with `getDurableObjectIdentity()`:

```ts
// Flue 2
const { env, storage } = getCloudflareContext();
storage.sql.exec('SELECT 1');

// Flue 3
import { env } from 'cloudflare:workers';
import { getDurableObjectSql } from '@flue/runtime/cloudflare';
getDurableObjectSql().exec('SELECT 1');
```

Table names starting with `pi_`, `cf_`, or `_cf_` are reserved. See [The instance's SQLite database](/docs/guide/cloudflare-target/#the-instances-sqlite-database).

### Retiring Flue 2 instances

Flue 3 doesn't read the Flue 2 tables in existing Durable Objects. To start every agent clean, give each agent a new identity with an [`agentName` static](/docs/guide/building-agents/#use-agent-directive). Flue generates the new class, and an `exports` entry under the old class name deletes it with its stored data:

```ts title="cloudflare.config.ts"
import { defineConfig, exports } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    exports: {
      FlueSupportAgent: exports.durableObject({ state: 'deleted' }),
    },
  },
});
```

## MCP connections

MCP connections use Pi's MCP client, which speaks Streamable HTTP only. The connection definition changes to match:

- `transport` is removed. A server that only speaks the legacy HTTP+SSE transport can't be connected.
- `requestInit` is removed. Put headers in `headers`, a plain object of strings, and anything else in a custom `fetch`.
- `timeoutMs` becomes `requestTimeoutMs`, Pi's name for it.
- `resetTimeoutOnProgress` is removed. `requestTimeoutMs` is renewed whenever the server reports progress, and defaults to 30 seconds.
- An `auth` function becomes an auth provider object:

```ts
// Flue 2
auth: () => tokenStore.get(userId, 'linear'),

// Flue 3
auth: { token: () => tokenStore.get(userId, 'linear') },
```

MCP tool names follow the naming rules of Pi's MCP client. Every character outside `[A-Za-z0-9_]` becomes `_`, so a hyphen no longer survives: `create-issue` on a server named `issue-tracker` mounts as `mcp__issue_tracker__create_issue`, not `mcp__issue-tracker__create-issue`. A name over 64 characters, or two tools whose names sanitize to the same name, get a hash suffix instead of rejecting the connection. Update prompts, instructions, evals, and hooks that match on MCP tool names. See [MCP tool names](/docs/guide/mcp/#connect-to-an-mcp-server).

MCP tool result text over 20 KB is cut in the middle, keeping its first and last 10 KB, as in pi's coding agent. See [MCP tools](/docs/reference/agent-api/#mcp-tools).

`createMcpConnection()` and tool `annotations` are removed. Mount servers with `useMcpConnection()`, and gate their tools with a Pi extension's `beforeTool` hook mounted with `useExtension()`, which sees each call's tool name. See [Gate MCP tool calls](/docs/guide/mcp/#gate-mcp-tool-calls).

## Channel packages are removed

The `@flue/<provider>` channel packages (`@flue/slack`, `@flue/github`, `@flue/stripe`, and the rest) and `createChannelRouter` are removed. A channel is now a plain Hono route in your project that verifies the provider's request and calls `dispatch(...)`. Regenerate each channel from its blueprint, and mount the exported router directly:

```sh
flue add channel slack
```

```ts title="src/app.ts"
// Flue 2
app.route('/channels/slack', channel.route());

// Flue 3
app.route('/channels/slack', slack);
```

Move your dispatch logic from the package's handler callbacks into the generated route. See [Channels](/docs/guide/channels/).

## Other changes

- **System prompt.** The composed system prompt no longer adds `Date:`, `Working directory:`, or `Directory structure:` lines. It holds the agent's instructions, plus project instructions, skills, and the subagent roster when those apply. An agent that needs the date or the sandbox layout adds it with `useInstruction()`.
- **Compaction model.** `useModel(..., { compaction: { model } })` is removed. Compaction summarizes with the agent's model, and `reserveTokens` and `keepRecentTokens` remain. See [Compaction](/docs/guide/models/#compaction).
- **Model settings per message.** The model and thinking level from `useModel` apply when each message is admitted, and stay fixed for that message's work.
- **Messages to a busy agent.** In Flue 2, a message that arrived while the agent was working joined the live response. Flue 3 follows Pi: the message waits for the running response to finish and gets its own response. Pass `whenBusy: 'steer'` on the dispatch (or the `POST /:id` body) to join the running response after its current round of tool calls instead.
- **Abort signals.** Tool and `useAgentFinish` contexts no longer carry `signal`. Use `context.abortSignal`, the same signal on the call's Pi context: `fetch(url, { signal: context.abortSignal })`.
- **Interrupted tool calls.** An ordinary tool call interrupted by a crash settles as an `interrupted` error result the model sees. Declare Pi's `replay: 'safe'` for tools that must run to completion; it replaces Flue 2's `durable: true`. `run` receives Pi's `memo` in place of `step`; for the same `step.do(name, fn)`, add [`pi-durable-steps`](https://www.npmjs.com/package/pi-durable-steps) and create `const step = createSteps(ctx, ctx.context)` in `run`.
- **Tool timeouts.** `timeoutMs` is removed from tool definitions. A tool that needs a deadline composes `AbortSignal.timeout(ms)` with `context.abortSignal` in its own `run`; see [Bounded tools](/docs/guide/tools/#bounded-tools).
- **Schemas.** Tool `input` and `structuredOutput`, `harness.prompt()`'s `result`, `useDataWriter()`'s `schema`, and the `initialData` static accept any [Standard Schema](/docs/reference/agent-api/#schemas): Valibot schemas work unchanged, and Zod and ArkType schemas work too.
- **Tool import path.** `@flue/runtime/tool` becomes `@flue/runtime`, which exports `defineTool` and the tool types.
- **Workers AI binding provider import path.** `@flue/runtime/cloudflare/workers-ai` becomes `@flue/runtime/cloudflare`, which exports `cloudflareBindingProvider()` and its option types.
- **Skill definition errors.** `SkillDefinitionValidationError` is removed. An invalid `defineSkill()` or inline `useSkill()` definition throws a plain `Error` naming every invalid field.
- **Inline skill fields.** `SkillDefinition` drops `license`, `compatibility`, `metadata`, and `allowedTools`. `SKILL.md` frontmatter still accepts and validates them.
- **Packaged skills.** `SkillReference.id` is removed, and resource paths key on the skill name (`/.flue/packaged-skills/<name>/<file>`). `PackagedSkillDirectory` carries the `SKILL.md` body as `instructions`, and each file is its text. Skill files are text only: a binary file in a skill directory fails the build. `defineSkill()` returns a `SkillReference`, like a `SKILL.md` import.
- **Harness prompts return a Promise.** `harness.prompt()` returns `Promise<PromptResponse>`, and `CallHandle` is removed. Cancel a prompt with `options.signal`; a tool can pass `context.abortSignal`.
- **`ResultUnavailableError`.** It extends `FlueError`, with `type: 'result_unavailable'` and `meta: { reason }`, and its constructor takes an options object. Its message says whether the model called `give_up` or never called `finish`.
- **`useDispatchMessage()`.** The hook is renamed `useDispatch()`. Its dispatcher takes the same arguments.
- **`start()` name overrides.** An `agents` entry overrides the agent's name with `agentName`, matching the static: `start({ agents: [{ agent, agentName: 'triage' }] })`.
- **Subagent model.** `model` and `thinkingLevel` are removed from subagent definitions. Call `useModel()` in the delegate's agent function; without one, the delegate runs on the model of the conversation that delegates to it. See [The delegate's model](/docs/guide/subagents/#the-delegates-model).
- **`GeneralSubagent`.** The general-purpose delegate is exported as `generalSubagent`: `useSubagent(generalSubagent)`.
- **`isDynamicModel()` and `ResponseMetadataCallback`.** Both exports are removed. Type a `useResponseStart()` or `useResponseFinish()` callback inline, as `(ctx) => Record<string, unknown> | void`.
- **`ThinkingLevel`.** The type is removed; import Pi's `ModelThinkingLevel` from `@flue/runtime` instead. The `thinkingLevel` option fields keep their name.
- **Model ID spelling.** A model ID must match the catalog exactly. `claude-sonnet-4-6` no longer resolves to a declared `claude-sonnet-4.6`; the error lists the declared IDs.
- **Workspace skills.** A workspace skill with the same name as a declared skill is skipped with a warning, and the declared skill is used.
- **Workers AI binding provider transport.** `cloudflareBindingProvider()` streams through Pi's own API implementations over the binding's AI Gateway route. The `gateway: false` option is removed, because every binding request goes through AI Gateway; omit `gateway` for the default gateway. The `binding` option takes Pi's `AiBinding` type, re-exported from `@flue/runtime/cloudflare` in place of `CloudflareAIBinding`; `env.AI` satisfies it unchanged.
- **`CloudflareAIBindingError`.** The class and `WORKERS_AI_OVERFLOW_MARKER` are removed from `@flue/runtime/cloudflare`. Pi formats a failed binding response as the assistant message's `errorMessage`, and a Workers AI 413 still classifies as a context overflow.
- **Workers AI cost.** Usage from `cloudflare/@cf/…` models reports cost from Pi's catalog price instead of zero.
- **Workers AI stream stalls.** A Workers AI binding stream that goes silent past the stream options' `timeoutMs` (`useModel(model, { stream: { timeoutMs } })`, default 5 minutes) fails with `Model stream timed out: no data received for <n>s`, which Pi's generation retry retries. The `streamIdleTimeoutMs` option of `cloudflareBindingProvider()` is removed. `RETRYABLE_INTERRUPTION_MARKER` is removed from `@flue/runtime/cloudflare`, and provider error messages no longer carry `(retryable_interruption)`.

## Migration checklist

1. Export any Flue 2 conversation data you need, using the Flue 2 SDK.
2. Upgrade every `@flue/*` package to the same Flue 3 version, and remove `@flue/postgres`, `@flue/libsql`, `@flue/mysql`, `@flue/mongodb`, `@flue/redis`, and `@flue/opentelemetry`.
3. Update `db.ts`: point `sqlite()` at a new directory, or generate a storage with `flue add database`.
4. Delete `durability` statics, telemetry calls, the `tracing` option, and `uid` send options.
5. Replace references to the `grep` and `glob` tools in instructions and skills.
6. Move sandbox factories to module scope or the `useSandbox(() => factory, deps)` function form, regenerate copied sandbox blueprints, and replace `harness.sandbox` with a `sandbox: true` tool's `sandbox`, passing `context` and checking `Result`s.
7. Review `harness.prompt()` calls: put needed instructions in the prompt text or move the work to a subagent, add `sandbox: true` where prompts use file or shell tools, and remove `tools` options and `harness.compact()` calls.
8. Update tool `run` returns: `output` schemas to `structuredOutput`, schema-less `{ output: value }` to `JSON.stringify(value)`, and `terminate: true` to `control: { terminate: true }`.
9. Convert document attachments to text before sending.
10. Replace `response.toolCalls` and `response.usage` in finish hooks with `response.messages`, and read response metadata from the final assistant message instead of `responseMetadata`.
11. Regenerate each channel with `flue add channel <provider>`, remove its `@flue/<provider>` package, and mount the exported router in place of `channel.route()`.
12. Check `status` on `read()` replies instead of catching `AgentRunError`, read `reply.data[name]` as the value instead of indexing an array, replace `instanceof` checks on `AgentInstanceNotFoundError` and `SubmissionNotFoundError` with `FlueApiError` `status` and `type`, and update SDK code to `dispatch()`, `read(receipt)`, `view()`, `watch()`, and the new message shape, and React code to `send()` and `messages` without `failedSends`.
13. Remove `transport`, `requestInit`, and `resetTimeoutOnProgress` from MCP connection definitions, rename `timeoutMs` to `requestTimeoutMs`, wrap `auth` functions as `{ token }`, replace `createMcpConnection()` wrappers with `useMcpConnection()` and a `beforeTool` hook, and update code and prompts that match on MCP tool names.
14. On Cloudflare, pass `flueWorkerConfig()` to `cloudflare()`, move `wrangler.jsonc` to `cloudflare.config.ts` before running any `cf` command, delete the migrations, replace `wrangler` with `cf`, clean up `.gitignore`, move `extend()` code into `cloudflare.ts`, and retire the Flue 2 classes.
15. Move `model` and `thinkingLevel` from subagent definitions into `useModel()` calls in the delegates' agent functions.
