---
title: Tools
description: Give agents the ability to call your application code and act on external systems.
lastReviewedAt: 2026-07-23
---

A **tool** is a function you write, described to the model, that the model may call while it works: look up an order, file a ticket, or issue a refund. The model decides when to call it, and your code decides what happens. A [skill](/docs/guide/skills/) provides reusable instructions, the [sandbox](/docs/guide/sandboxes/) provides file and command access, and a tool runs your application's code.

This guide covers defining custom tools and mounting them with `useTool`, the file and shell tools a sandbox brings, harness and sandbox tools, replay-safe tools, conditional tools, approval gates, and protecting what a tool can access.

## Your first tool

A tool definition has four parts: a `name` the model calls it by, a `description` that tells the model when to use it, an optional `input` schema for its arguments, and a `run` function containing your code. Define it with `defineTool(...)`:

```ts title="src/tools/lookup-order.ts"
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';
import { orders } from '../shared/orders.ts';

export const lookupOrder = defineTool({
  name: 'lookup_order',
  description: 'Look up one order by id and return its current status.',
  input: v.object({ orderId: v.string() }),
  async run({ data }) {
    const order = await orders.get(data.orderId);
    return `Order ${data.orderId} is ${order.status}, arriving ${order.eta}.`;
  },
});
```

Then mount it in an agent with the `useTool` hook:

```ts title="src/agents/order-assistant.ts"
'use agent';
import { useModel, useTool } from '@flue/runtime';
import { lookupOrder } from '../tools/lookup-order.ts';

export function OrderAssistant() {
  useModel('anthropic/claude-haiku-4-5');
  useTool(lookupOrder);
  return 'Help customers check the status of their orders.';
}
```

The model reads the tool's name, description, and input schema. When it decides the tool fits, it calls the tool with arguments. Flue validates them against the schema, runs your `run` function, and returns the result to the model.

`defineTool(...)` validates the definition and returns it frozen, which suits tools shared across agents from a `src/tools/` directory. For a one-off tool, `useTool` accepts the same definition object written inline (see the [conditional example below](#conditional-tools)). Give each active tool a unique name that doesn't match one of the [built-in tools](#built-in-tools); a clash throws when the agent renders.

## How a tool call works

**What the model sees.** Each mounted tool is presented to the model as its `name`, its `description`, and its `input` schema, converted to JSON Schema. A tool without an `input` schema presents an empty object. The description is the model's only documentation for the tool, so state what the tool does, when to use it, and what it returns. Vague descriptions are the most common cause of a tool being called incorrectly or not at all.

**Input.** The `input` schema is any [Standard Schema](https://standardschema.dev) the model can read as JSON Schema: Valibot, Zod, ArkType, or another library that implements [Standard JSON Schema](https://standardschema.dev/json-schema). It must describe an object. The schema validates model-supplied arguments before `run` executes, and `run` receives the validated value as `data`, typed from the schema. When validation fails, `run` is never called, and the failure goes back to the model as a tool error so it can correct its arguments and retry. The same tool with Zod:

```ts
import { defineTool } from '@flue/runtime';
import { z } from 'zod';
import { orders } from '../shared/orders.ts';

export const lookupOrder = defineTool({
  name: 'lookup_order',
  description: 'Look up one order by id and return its current status.',
  input: z.object({ orderId: z.string() }),
  async run({ data }) {
    const order = await orders.get(data.orderId);
    return `Order ${data.orderId} is ${order.status}, arriving ${order.eta}.`;
  },
});
```

**Output.** A string returned from `run` is text for the model. To return more, `run` returns Pi's tool result: `output` holds the content the model reads, as text and image blocks, and `control: { terminate: true }` ends the agent's response after the current round of tool calls, provided every call in that round asks for it. Returning nothing gives the model an empty result.

```ts
async run({ data }) {
  const chart = await charts.render(data.metric);
  return {
    output: [
      { type: 'text', text: `Weekly ${data.metric}:` },
      { type: 'image', data: chart.base64, mimeType: 'image/png' },
    ],
  };
}
```

**Structured output.** Declare a `structuredOutput` schema when code calls the tool too, such as another tool through Pi's `executeTool` or a code mode script. `run` then returns `{ structuredOutput }`. The schema validates the value, programs receive the validated value typed, and the model reads it as JSON text unless the result also carries `output`:

```ts
const checkInventory = defineTool({
  name: 'check_inventory',
  description: 'Check the stock level for one SKU.',
  input: v.object({ sku: v.string() }),
  structuredOutput: v.object({ inStock: v.number(), warehouse: v.string() }),
  async run({ data }) {
    return { structuredOutput: await inventory.lookup(data.sku) };
  },
});
```

**Errors.** A throw inside `run` becomes an error result the model sees, so it can retry, try another approach, or tell the user. The agent keeps running. To report a failure without throwing, return `isError: true` with `output` describing what went wrong.

**The rest of the context.** Alongside `data`, every `run` receives:

- `context` is the call as a Pi context. Pass it to [`sandbox`](#harness-tools) methods, and pass `context.abortSignal` to your own async work so a cancelled call stops promptly. The call settles when `run` settles, so a `run` that ignores the abort keeps an abort, and the instance's shutdown, waiting until it returns.
- `log` logs progress (`log.info(...)`, `log.warn(...)`, `log.error(...)`) to the instance logger. The model never sees it.
- `toolCallId` is the id of this specific call, the same id the client sees on the tool call. Providers can reuse call ids within a conversation, so don't key durable side effects on it.
- `taskId` is the id of the Pi task running this call. It is unique to the call and stays the same when the call runs again after a crash, so derive dispatch request ids and other deduplication keys from it.

Optional flags on the definition extend the context: `harness: true` adds `harness`, `sandbox: true` adds `sandbox`, and `replay: 'safe'` adds Pi's `memo`. All three are covered below. The full contract is in the [Agent API reference](/docs/reference/agent-api/).

## Built-in tools

An agent with a [sandbox](/docs/guide/sandboxes/) gains Pi's coding tools, which operate on it. An agent without a sandbox has none of these tools.

- `read` reads a file, with offset and limit for large files.
- `write` writes a file, creating it and its parent directories as needed.
- `edit` edits a file by exact text replacement.
- `bash` runs a shell command and returns its output.

Each tool's parameters, truncation limits, and error behavior are documented in the [Agent Behavior reference](/docs/reference/agent-behavior/).

Flue adds its own tools when the matching capability exists: `task` when the agent declares [subagents](/docs/guide/subagents/), `activate_skill` when the agent has [skills](/docs/guide/skills/), and `read_skill_resource` when a skill packages resource files.

## Harness tools

An ordinary tool is a function of its input: data in, result out. Two flags connect a tool to the agent's own runtime, and each adds one parameter to `run`:

- `sandbox: true` adds `sandbox`, the agent's live environment. Its methods, such as `readTextFile`, `writeFile`, and `exec`, take the call's `context` and return a result object. Reading `sandbox` throws when the agent declared no [sandbox](/docs/guide/sandboxes/).
- `harness: true` adds `harness`. `harness.prompt(text, options?)` runs a model call in a scratch conversation that belongs to this tool call. Repeated calls continue it, so a later prompt sees what earlier calls established. Pass `options.result` (a schema, as for `input`) to require validated structured data.

A harness prompt is bare. It does not carry the agent's instructions, skills, subagents, or tools, so pass everything the model needs in the prompt text:

```ts title="src/tools/review-contract.ts"
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

const Report = v.object({ riskLevel: v.picklist(['low', 'medium', 'high']), summary: v.string() });

export const reviewContract = defineTool({
  name: 'review_contract',
  description: 'Review one supplied contract and return a structured risk report.',
  input: v.object({ contract: v.string() }),
  harness: true,
  async run({ harness, data }) {
    const { data: report } = await harness.prompt(
      `Review this contract for non-standard terms and assess the risk.\n\n${data.contract}`,
      { result: Report },
    );
    return JSON.stringify(report);
  },
});
```

To read or write sandbox files, call `sandbox` directly. Each method returns a result with `ok` set to `true` and a `value`, or `ok` set to `false` and an `error`:

```ts title="src/tools/read-config.ts"
import { defineTool } from '@flue/runtime';

export const readConfig = defineTool({
  name: 'read_config',
  description: 'Read the project configuration file.',
  sandbox: true,
  async run({ sandbox, context }) {
    const result = await sandbox.readTextFile('config.json', context);
    if (!result.ok) throw new Error(`Could not read config.json: ${result.error.message}`);
    return result.value;
  },
});
```

`sandbox.exec` streams a command's output through `onOutput` and resolves with its exit code. To collect stdout, append each chunk:

```ts title="src/tools/list-files.ts"
import { defineTool } from '@flue/runtime';

export const listFiles = defineTool({
  name: 'list_files',
  description: 'List the files in the workspace.',
  sandbox: true,
  async run({ sandbox, context }) {
    let stdout = '';
    const result = await sandbox.exec(
      'ls -la',
      {
        onOutput(text, _context, info) {
          if (info.stream === 'stdout') stdout += text;
        },
      },
      context,
    );
    if (!result.ok) throw new Error(`Could not run ls: ${result.error.message}`);
    return `Exit code ${result.value.exitCode}:\n${stdout}`;
  },
});
```

A tool that declares both flags gives its prompts the sandbox's tools, the same `read`, `write`, `edit`, and `bash` the agent has, acting on the same sandbox:

```ts title="src/tools/summarize-changes.ts"
import { defineTool } from '@flue/runtime';

export const summarizeChanges = defineTool({
  name: 'summarize_changes',
  description: 'Summarize the uncommitted changes in the workspace.',
  harness: true,
  sandbox: true,
  async run({ harness }) {
    const { text } = await harness.prompt(
      'Run `git diff` and summarize the changes in three bullet points.',
    );
    return text;
  },
});
```

When a job needs more than a bare model call, such as instructions of its own, skills, or custom tools, give it to a [subagent](/docs/guide/subagents/) instead.

Tools with either flag run only inside an agent. Tools without them cannot reach the runtime. See the [Agent API reference](/docs/reference/agent-api/) for the full harness and sandbox surface.

## Replay-safe tools

When a process crashes during a tool call, the conversation recovers from storage, and an ordinary tool call that was running is not run again. The runtime can't know which side effects already happened, so the interrupted call settles as an error result that tells the model it was interrupted, and the model continues from there.

For work that must complete, such as a payment, a multi-step sync, or a provisioning job, declare the tool with Pi's `replay: 'safe'` (the default is `'unsafe'`). Recovery then runs the whole call again, and `run` receives Pi's `memo`: named values saved with the call, which a rerun reads to skip work an earlier run finished. `memo(name, context)` reads a value, and `memo(name, candidate, context)` saves `candidate` unless the name already has a value and returns the saved one.

The [`pi-durable-steps`](https://www.npmjs.com/package/pi-durable-steps) package builds run-once steps on `memo`. Pass it the tool's run context:

```ts title="src/tools/provision-workspace.ts"
import { defineTool } from '@flue/runtime';
import { createSteps } from 'pi-durable-steps';
import * as v from 'valibot';
import { billing, projects, DEFAULT_PROJECTS } from '../shared/provisioning.ts';

export const provisionWorkspace = defineTool({
  name: 'provision_workspace',
  description: 'Provision a customer workspace: create the tenant, then seed each default project.',
  input: v.object({ customerId: v.string() }),
  replay: 'safe',
  async run(ctx) {
    const step = createSteps(ctx, ctx.context);
    const tenant = await step.do('create-tenant', () => billing.createTenant(ctx.data.customerId));
    for (const project of DEFAULT_PROJECTS) {
      await step.do(`seed:${project.name}`, () => projects.seed(tenant.id, project));
    }
    return `Provisioned tenant ${tenant.id} with ${DEFAULT_PROJECTS.length} projects.`;
  },
});
```

`step.do(name, fn)` runs `fn` and saves its returned value in a memo. On a rerun, finished steps return their saved values without running, and execution continues from the first step that never finished. Code outside steps runs again, so keep it cheap and free of side effects. A step can still run twice when a crash lands between it finishing and its value being saved, so make each effect idempotent. The package README covers the full rules.

Saving a memo first saves the call's pending [`usePersistentState`](/docs/guide/agent-hooks/#persisted-state) writes, so a rerun that skips finished work keeps the state it wrote. The model sees only the tool's final result, and a thrown error is a normal tool failure that nothing retries automatically. Memos belong to one call, so a new invocation of the tool starts with none. See [Durability](/docs/guide/durability/) for how this fits the wider recovery model.

## Bounded tools

A tool whose upstream can hang, such as a slow API or a stuck SDK call, can hold up the agent's response indefinitely. Compose a deadline with the call's abort signal to bound one call:

```ts title="src/tools/lookup-catalog.ts"
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

export const lookupCatalog = defineTool({
  name: 'lookup_catalog',
  description: 'Query the upstream catalog API.',
  input: v.object({ sku: v.string() }),
  async run({ data, context }) {
    const deadline = AbortSignal.timeout(15_000);
    const signal = context.abortSignal
      ? AbortSignal.any([context.abortSignal, deadline])
      : deadline;
    const response = await fetch(`https://catalog.example.com/${data.sku}`, { signal });
    return await response.text();
  },
});
```

The composed signal fires on the deadline or when the call is aborted, such as by a conversation abort. When `fetch` rejects on the deadline, the model sees the error as the tool's result and can retry or change approach.

## Repeated failures

A model that keeps retrying a failing tool, with arguments that don't validate or against an upstream that stays down, can spend many rounds on it. `useModel()`'s `maxTurns` option bounds the tool rounds one response takes:

```ts title="src/agents/support.ts"
'use agent';
import { useModel } from '@flue/runtime';

export function Support() {
  useModel('anthropic/claude-sonnet-4-6', { maxTurns: 20 });
  return 'You handle order support.';
}
```

The round that reaches the limit runs its tools, and then the response ends without an answer: the message's reply is `unanswered` with reason `turn_limit`. The limit counts every tool round, failing or not, and delegates inherit it. The next message starts a new response with the count at zero.

The limit is a hard stop, so the caller gets no answer. To give the model a chance to answer with what it has before that, a [Pi extension](/docs/guide/agent-hooks/#pi-extensions) can steer it off a tool that keeps failing. This one counts each tool's error results since the newest user message, and once a tool has failed twice, it adds an instruction to the model's next request:

```ts title="src/agents/support.ts"
'use agent';
import { useExtension, useModel } from '@flue/runtime';
import { defineExtension, GenerationTask, hook } from '@earendil-works/pi-durable';

const MAX_FAILURES = 2;

const failureBudget = defineExtension({
  name: 'failure-budget',
  hooks: [
    hook(GenerationTask, {
      beforeRequest({ messages }) {
        const start = messages.findLastIndex((message) => message.role === 'user');
        const failures = new Map<string, number>();
        for (const message of messages.slice(start + 1)) {
          if (message.role === 'toolResult' && message.isError) {
            failures.set(message.toolName, (failures.get(message.toolName) ?? 0) + 1);
          }
        }
        const spent = [...failures]
          .filter(([, count]) => count >= MAX_FAILURES)
          .map(([name]) => name);
        if (spent.length === 0) return undefined;
        return {
          messages: [
            ...messages,
            {
              role: 'user',
              content: `Stop calling ${spent.join(', ')}: it failed ${MAX_FAILURES} times. Answer with what you have.`,
              timestamp: Date.now(),
            },
          ],
        };
      },
    }),
  ],
});

export function Support() {
  useModel('anthropic/claude-sonnet-4-6', { maxTurns: 20 });
  useExtension(failureBudget);
  return 'You handle order support.';
}
```

`beforeRequest` changes the messages for that one request only, so the instruction never enters the stored conversation. It counts failures of every kind, including arguments that fail the tool's `input` schema. The instruction is a steer, and the model can still call the tool; `maxTurns` ends the response if it does not stop.

## Conditional tools

The agent function re-renders when its inputs change, such as a persistent state write, and each render declares its tool set from scratch. Wrap `useTool` in a condition, and the tool exists only in the renders where the condition holds. Gate it on [persistent state](/docs/guide/agent-hooks/#persisted-state) and the agent can unlock its own capabilities:

```ts title="src/agents/release-manager.ts"
'use agent';
import { useModel, usePersistentState, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { approvals } from '../shared/approvals.ts';
import { publishRelease } from '../tools/publish-release.ts';

export function ReleaseManager() {
  useModel('anthropic/claude-sonnet-4-6');
  const [approved, setApproved] = usePersistentState('approved', false);

  useTool({
    name: 'record_approval',
    description: 'Record an operator approval code for this release.',
    input: v.object({ code: v.string() }),
    async run({ data }) {
      if (!(await approvals.verify(data.code))) return 'Invalid approval code.';
      setApproved(true);
      return 'Approval recorded. The publish tool is now available.';
    },
  });

  if (approved) useTool(publishRelease);

  return 'Prepare the release. Publishing unlocks once an operator approves.';
}
```

Until an operator approves, `publish_release` isn't mounted, and the model can't call a tool that isn't mounted. An instruction not to use a tool gives a weaker guarantee. Each change to the tool set is recorded in the conversation, so the model's view of its tools stays consistent with the transcript.

> **Note:** Changing the tool set can invalidate the provider's prompt cache, so gate tools on state that changes rarely.

Conditional tools pair well with [custom hooks](/docs/guide/agent-hooks/#custom-hooks): a `useEscalation()` hook that bundles the gate, the tools, and the matching instructions can be shared across every agent that needs the same behavior.

## Approval gates

A conditional tool unlocks a whole capability. Sometimes a person must approve one specific call, with its specific arguments, before it runs. Flue has no built-in approval API, and this section shows a pattern built from the hooks above that you can copy and adapt.

Don't make a tool's `run` wait for a person. While a tool call is running, the agent's response is still in progress, and an interrupted ordinary call is not run again. Record the request and end the response instead. The decision arrives later as its own message, and the agent runs the stored call then:

1. The model calls the tool. `run` saves the exact arguments in [persistent state](/docs/guide/agent-hooks/#persisted-state), keyed by the call's `taskId`, and returns a `pending_approval` result with `control: { terminate: true }`. The response ends and the conversation goes idle.
2. Your application shows the request to a person, such as a card in your UI or a button in a chat channel.
3. A trusted route delivers the decision into the conversation as a signal.
4. A [`useAgentStart`](/docs/guide/agent-hooks/#event-hooks) callback, which runs before the model reads that signal, executes the stored arguments on approval and appends the outcome for the model to read. The model never re-sends the arguments.

The gate as a custom hook:

```ts title="src/shared/use-approval-gate.ts"
import { useAgentStart, useDelivery, usePersistentState, useTool } from '@flue/runtime';
import * as v from 'valibot';

type PendingCall = { args: unknown; requestedAt: string };

export function useApprovalGate<TInput extends v.GenericSchema<Record<string, unknown>>>(gate: {
  name: string;
  description: string;
  input: TInput;
  /** Return false to run a call without asking. Omit to always ask. */
  needsApproval?: (args: v.InferOutput<TInput>) => boolean;
  /** The side effect. Returns a summary for the model; `approvalId` doubles as an idempotency key. */
  execute: (args: v.InferOutput<TInput>, approvalId: string) => Promise<string>;
}) {
  const [pending, setPending] = usePersistentState<Record<string, PendingCall>>(
    `approvals:${gate.name}`,
    {},
  );
  const delivery = useDelivery();

  useTool({
    name: gate.name,
    description: `${gate.description} Some calls need operator approval before they run.`,
    input: gate.input,
    async run({ data, taskId }) {
      // The task id is unique to this call in the instance, unlike the provider's call id.
      const approvalId = String(taskId);
      if (gate.needsApproval && !gate.needsApproval(data)) {
        return JSON.stringify({ status: 'executed', result: await gate.execute(data, approvalId) });
      }
      setPending((previous) => ({
        ...previous,
        [approvalId]: { args: data, requestedAt: new Date().toISOString() },
      }));
      return {
        output: [
          { type: 'text', text: JSON.stringify({ status: 'pending_approval', approvalId }) },
        ],
        control: { terminate: true },
      };
    },
  });

  useAgentStart(async ({ append }) => {
    if (delivery.kind !== 'signal' || delivery.type !== 'tool-approval') return;
    const { approvalId = '', decision, approver = 'An operator' } = delivery.attributes ?? {};
    const call = pending[approvalId];
    if (!call) return; // not this gate's request, or already decided

    setPending(({ [approvalId]: _decided, ...rest }) => rest);

    if (decision !== 'approve') {
      append({
        kind: 'signal',
        type: 'tool-approval-result',
        body: `${approver} denied ${gate.name} (${approvalId}). Do not retry it; ask how to proceed.`,
      });
      return;
    }
    try {
      const result = await gate.execute(call.args as v.InferOutput<TInput>, approvalId);
      append({
        kind: 'signal',
        type: 'tool-approval-result',
        body: `${approver} approved ${gate.name} (${approvalId}). Result: ${result}`,
      });
    } catch (error) {
      append({
        kind: 'signal',
        type: 'tool-approval-result',
        body: `${gate.name} (${approvalId}) was approved but failed: ${String(error)}`,
      });
    }
  });
}
```

An agent mounts it like any custom hook. Here, prereleases publish immediately and stable releases wait for approval:

```ts title="src/agents/release-manager.ts"
'use agent';
import { useModel } from '@flue/runtime';
import * as v from 'valibot';
import { releases } from '../shared/releases.ts';
import { useApprovalGate } from '../shared/use-approval-gate.ts';

export function ReleaseManager() {
  useModel('anthropic/claude-sonnet-4-6');

  useApprovalGate({
    name: 'publish_release',
    description: 'Publish a tagged release to npm.',
    input: v.object({ pkg: v.string(), version: v.string() }),
    needsApproval: ({ version }) => !version.includes('-next'),
    async execute({ pkg, version }, approvalId) {
      const { url } = await releases.publish({ pkg, version, idempotencyKey: approvalId });
      return `Published ${pkg}@${version}: ${url}`;
    },
  });

  return 'Prepare releases. Stable releases need operator approval before they publish.';
}
```

Deliver the decision through a route you control. If the browser could post the decision straight into the conversation, anyone who can reach the conversation could approve calls. The route authenticates the approver, then [`dispatch`es](/docs/guide/building-agents/#dispatch) the signal. Keying the dispatch on the approval id means a repeated decision for the same request returns the first decision's receipt and delivers nothing new:

```ts title="src/app.ts"
import { dispatch } from '@flue/runtime';
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { ReleaseManager } from './agents/release-manager.ts';
import { requireOperator } from './shared/auth.ts';

const app = new Hono();

app.route('/api/agents/release-manager', createAgentRouter(ReleaseManager));

app.post('/api/approvals/:conversationId', async (c) => {
  const operator = await requireOperator(c.req.raw);
  const { approvalId, decision } = await c.req.json<{
    approvalId: string;
    decision: 'approve' | 'deny';
  }>();

  const receipt = await dispatch(ReleaseManager, {
    id: c.req.param('conversationId'),
    message: {
      kind: 'signal',
      type: 'tool-approval',
      body: `${operator.name} chose "${decision}" for ${approvalId}.`,
      attributes: { approvalId, decision, approver: operator.name },
    },
    requestId: `approval:${approvalId}`,
  });

  return c.json(receipt, 202);
});

export default app;
```

A [channel](/docs/guide/channels/) handles its provider's button-click webhook the same way: verify it, then dispatch the same signal.

On the client, a pending request is a tool call on an assistant message whose result text is the `pending_approval` JSON. The call's `args` hold the arguments to show the approver. The decision signal carries `approvalId` in its attributes, so a request is decided once a user message with that attribute appears:

```tsx title="src/ui/Approvals.tsx"
import { type ConversationSnapshotMessage, useFlueAgent } from '@flue/react';

function pendingApprovals(messages: ConversationSnapshotMessage[]) {
  const decided = new Set(
    messages.flatMap((message) =>
      message.type === 'user' && message.message.kind === 'signal'
        ? (message.message.attributes?.approvalId ?? [])
        : [],
    ),
  );
  return messages.flatMap((message) =>
    message.type !== 'assistant'
      ? []
      : message.tools.flatMap((tool) => {
          const text = tool.result?.content.find((part) => part.type === 'text')?.text;
          const pending = text?.includes('"status":"pending_approval"');
          return pending && !decided.has(tool.callId)
            ? [{ approvalId: tool.callId, toolName: tool.name, args: tool.args }]
            : [];
        }),
  );
}

export function Approvals({ conversationId }: { conversationId: string }) {
  const agent = useFlueAgent({ url: `/api/agents/release-manager/${conversationId}` });

  async function decide(approvalId: string, decision: 'approve' | 'deny') {
    await fetch(`/api/approvals/${conversationId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalId, decision }),
    });
  }

  return (
    <ul>
      {pendingApprovals(agent.messages).map(({ approvalId, toolName, args }) => (
        <li key={approvalId}>
          <code>{toolName}</code>
          <pre>{JSON.stringify(args, null, 2)}</pre>
          <button onClick={() => decide(approvalId, 'approve')}>Approve</button>
          <button onClick={() => decide(approvalId, 'deny')}>Deny</button>
        </li>
      ))}
    </ul>
  );
}
```

Keep these points in mind when adapting the pattern:

- **Make `execute` idempotent.** A failure while the decision is being admitted can make the route retry it, which runs `execute` again. Pass `approvalId` to the external system as an idempotency key, as `releases.publish` does above.
- **The request ends the response without a reply.** `control: { terminate: true }` stops the model before it writes any text, so the approval card is what the user sees. A tool the model calls in parallel in the same round keeps the response going, and the model replies anyway. Leave `control` off if you'd rather the model say it is waiting. The call still won't run until approved.
- **Decide what happens with no person present.** A conversation started by a [schedule](/docs/guide/schedules/) or a webhook may have nobody watching. Use `needsApproval`, or a check on `useDelivery()`, to deny or skip those calls instead of leaving them pending.
- **Requests don't expire on their own.** They stay in persistent state until decided. To expire them, have a scheduled job dispatch a `deny` decision for requests older than your limit.
- **The transcript records two steps.** The original tool call keeps its `pending_approval` result, and the real outcome arrives later as a `tool-approval-result` signal.

Tools from an MCP server have no `run` of yours to put this check in. Gate them with a Pi extension hook instead; see [Gate MCP tool calls](/docs/guide/mcp/#gate-mcp-tool-calls).

## Protect access

A tool's arguments are values the model selected, and they are no authorization boundary. Your application decides which customer, account, repository, or credential a tool can use, and the model selects only values within that boundary.

For an agent that receives dispatched, per-customer events, such as a support-system webhook or a chat platform message, put the identifier your application already validated in the delivered signal's `attributes`. Read it with `useDelivery()` instead of trusting a model-supplied value:

```ts title="src/agents/customer-orders.ts"
'use agent';
import { useDelivery, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { orders } from '../shared/orders.ts';

export function CustomerOrders() {
  useModel('anthropic/claude-haiku-4-5');
  const delivery = useDelivery();
  const customerId = delivery.kind === 'signal' ? delivery.attributes?.customerId : undefined;

  useTool({
    name: 'lookup_customer_order',
    description: 'Look up one order belonging to this customer.',
    input: v.object({ orderId: v.string() }),
    async run({ data }) {
      const status = customerId ? await orders.getStatus(customerId, data.orderId) : undefined;
      return status ?? 'No accessible order was found.';
    },
  });

  return 'Help this customer check the status of their orders.';
}
```

The model may choose an order ID to look up, and the customer used in the query comes from the delivered signal's `attributes`, set by the trusted code that called `dispatch(...)`. Your route or dispatching code must still verify the caller before attaching that identifier. See [Agents](/docs/guide/building-agents/) and [Routing](/docs/guide/routing/).

The same principle applies everywhere a tool touches something the model shouldn't select, including [harness tools](#harness-tools) and tools that wrap a provider SDK. There, trusted code binds the token, repository, or destination through a closure or configuration, and the tool exposes only the narrow action. See [Use provider SDKs](/docs/guide/channels/#use-provider-sdks) in the Channels guide for that pattern. Avoid generic provider tools that expose arbitrary destinations or API methods unless the application has an explicit authorization design for them.

## Connect MCP servers

Remote [MCP](https://modelcontextprotocol.io) servers add tools to the same tool set: `useMcpConnection(...)` declares a server, and the runtime mounts its tools as `mcp__<server>__<tool>` entries alongside your `useTool` mounts. See the [MCP guide](/docs/guide/mcp/) for connecting, choosing which tools to mount, authentication, and gating calls.

## Next steps

- [Agent Hooks](/docs/guide/agent-hooks/): the hook model that `useTool` belongs to, including persistent state and custom hooks.
- [Agent API](/docs/reference/agent-api/): the full `defineTool`, `useTool`, `ToolContext`, and harness contracts.
- [Sandboxes](/docs/guide/sandboxes/): the environment that brings the built-in file and shell tools.
- [Subagents](/docs/guide/subagents/): delegate focused work through the built-in `task` tool.
- [Durability](/docs/guide/durability/): how conversations, state, and replay-safe tools are recovered.
