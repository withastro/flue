---
title: Agent Hooks
description: Compose an agent's capabilities, including its model, tools, skills, state, and lifecycle, with Flue's hook primitives.
lastReviewedAt: 2026-07-23
---

An agent hook is a function you call inside an agent function's body to give the agent one capability: a model, a tool, a skill, a sandbox, durable state, or a lifecycle callback. Instructions alone describe the work, and hooks supply everything the agent needs to do it.

This guide covers the built-in hooks, persistent state, event hooks, passing data in and out of an agent, Pi extensions, and custom hooks. Read the [Agents guide](/docs/guide/building-agents/) first if you are new to Flue.

## What is an agent hook?

Hook names start with `use`. Each built-in hook connects your agent to a different feature of the Flue runtime:

- [Model](/docs/guide/models/) (`useModel`) selects the LLM that powers the agent.
- [Sandbox](/docs/guide/sandboxes/) (`useSandbox`) provides its filesystem and command-execution environment.
- [Tools](/docs/guide/tools/) (`useTool`) let it call application code and affect external systems.
- [MCP servers](/docs/guide/mcp/) (`useMcpConnection`) mount tools from the open MCP ecosystem.
- [Skills](/docs/guide/skills/) (`useSkill`) provide expertise it can load when needed.
- [Subagents](/docs/guide/subagents/) (`useSubagent`) let it delegate focused work to other agents.
- [Persisted State](#persisted-state) (`usePersistentState`) preserves custom data across the agent lifetime.
- [Event Hooks](#event-hooks) (`useAgentStart`, `useAgentFinish`, and others) run logic at points in the agent's lifecycle.
- [Data Writers](#sending-data-to-the-client) (`useDataWriter`) send structured data to your client UI.
- [Extensions](#pi-extensions) (`useExtension`) mount Pi Durable extensions.
- [Custom Hooks](#custom-hooks) compose new hooks out of the built-ins.

```ts title="src/agents/triage.ts"
'use agent';
import { useModel, useSandbox, useSkill, useTool } from '@flue/runtime';
import { local } from '@flue/runtime/node';
import { searchIssues } from '../tools/search-issues.ts';
import reviewChecklist from '../skills/review-checklist/SKILL.md';

const workspace = local();

export function TriageAgent() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(workspace);
  useTool(searchIssues);
  useSkill(reviewChecklist);
  return 'Investigate the reported issue and recommend the next action.';
}
```

Similar to React, the agent function _re-renders_ and re-runs its hooks when its inputs change: a new message, a persistent state write, or an MCP connection opening or closing. The next model request and tool call use the newest render. Resource hooks may be called conditionally, so the tools, skills, and subagents an agent has can change as the conversation evolves:

```ts title="src/agents/support-agent.ts"
'use agent';
import { useModel, usePersistentState, useTool } from '@flue/runtime';
import refundTool from '../tools/refund.ts';

export function SupportAgent() {
  useModel('anthropic/claude-haiku-4-5');
  const [escalated, setEscalated] = usePersistentState('escalated', false);
  // Tools can modify persisted state.
  useTool({
    name: 'escalate',
    description: 'Escalate this conversation when the customer needs a refund.',
    async run() {
      setEscalated(true);
      return 'Escalated. The refund tool is now available.';
    },
  });
  // Once the conversation is escalated, the "refund" tool is available
  // to the agent on its next model request.
  if (escalated) {
    useTool(refundTool);
  }
  return 'Answer customer support questions clearly and accurately.';
}
```

Each change to the tool set is recorded in the conversation, so the model's view of its tools stays consistent with the transcript. Changing the tool set can invalidate the provider's prompt cache (see [the conditional-tools note](/docs/guide/tools/#conditional-tools)).

Every built-in hook is documented in the [Agent API](/docs/reference/agent-api/) reference.

## Persisted state

An agent conversation can live for days or months, and along the way the agent learns things worth keeping: which phase of a task it's in, what it has already checked, and decisions it has made. `usePersistentState` stores those values with the conversation:

```ts title="src/agents/case-assistant.ts"
'use agent';
import { useModel, usePersistentState, useTool } from '@flue/runtime';

export function CaseAssistant() {
  useModel('anthropic/claude-haiku-4-5');
  const [phase, setPhase] = usePersistentState('phase', 'gathering');
  const [factsChecked, setFactsChecked] = usePersistentState('factsChecked', 0);

  useTool({
    name: 'check_fact',
    description: 'Verify one case fact.',
    async run() {
      setFactsChecked((previous) => previous + 1);
      return 'Fact verified.';
    },
  });
  useTool({
    name: 'begin_draft',
    description: 'Call once the case facts are verified.',
    async run() {
      setPhase('drafting');
      return 'Drafting started.';
    },
  });

  return `Current phase: ${phase}. Facts checked: ${factsChecked}.`;
}
```

The signature matches React's `useState`, and the value is durable: writes are saved to the instance's storage, and every render reads the latest value back, across turns and restarts, for the life of the instance. Values must be JSON (a `Date` or class instance throws), and each piece of state is keyed by its name. A write made inside a tool is saved when the tool finishes, whether it returns or fails.

When the next value derives from the current one, pass an updater function (`(previous) => previous + 1`). The render value is a snapshot taken when the agent rendered, and an updater sees the latest saved value, including writes from tool calls running alongside it.

The conversation transcript holds what the agent has said and read. Persistent state holds the values your code reads and acts on. Interpolate state into your instructions, gate tools and skills on it (as `SupportAgent` above shows), or use it as a guard so one-time work runs once. `CaseAssistant`'s gathering-then-drafting flow is a set of hooks reading one `phase` value. See [Durability](/docs/guide/durability/) for how state is stored and recovered.

## Event hooks

Event hooks register callbacks that run at set points in an agent's lifecycle:

- `useAgentStart()` runs each time a message is delivered to the agent, before the model reads it.
- `useResponseStart()` runs alongside it for each delivered message and returns metadata to attach to the response.
- `useAgentFinish()` runs when the model produces a final answer and is about to stop.
- `useResponseFinish()` runs each time the model yields an answer and returns metadata to attach to it.

`useAgentStart()` may be async, which makes it the place to load data before the model runs. Use it to load records the instructions depend on, or to change capabilities based on what it loads:

```ts title="src/agents/account-support.ts"
'use agent';
import { type AgentProps, useAgentStart, useModel, usePersistentState } from '@flue/runtime';
import { crm, type Customer } from '../shared/crm.ts';

export function AccountSupport({ id }: AgentProps) {
  useModel('anthropic/claude-haiku-4-5');
  const [customer, setCustomer] = usePersistentState<Customer | null>('customer', null);

  useAgentStart(async () => {
    if (customer) return; // load once per conversation
    setCustomer(await crm.lookupCustomer(id));
  });

  return customer
    ? `Help ${customer.name} (${customer.plan} plan) with their account.`
    : 'Help the customer with their account.';
}
```

`useAgentStart()` callbacks run in declaration order while the message is being admitted, so a slow callback delays the send's response, and a callback that throws rejects the message. An instance admits one message at a time, in arrival order, so each message's callbacks see what earlier messages' callbacks saved, and a guard like the one above holds when messages arrive together. Its `append` function adds a signal to the delivered message, which puts extra context in front of the model.

A callback that needs a model's judgment calls the model directly with [pi-ai](https://github.com/earendil-works/pi/tree/main/packages/ai), the model library Flue runs on. This one classifies each message with a small model and hands the agent the category:

```ts title="src/agents/support.ts"
'use agent';
import { contentText, createModels } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { useAgentStart, useDelivery, useModel } from '@flue/runtime';

const models = createModels();
models.setProvider(anthropicProvider());

export function Support() {
  useModel('anthropic/claude-sonnet-4-6');
  const delivery = useDelivery();

  useAgentStart(async ({ append, context }) => {
    const model = models.getModel('anthropic', 'claude-haiku-4-5');
    if (!model) throw new Error('Unknown model.');
    const answer = await models.completeSimple(
      model,
      {
        systemPrompt: 'Reply with one word: billing, bug, or other.',
        messages: [{ role: 'user', content: delivery.body, timestamp: Date.now() }],
      },
      { signal: context.abortSignal },
    );
    append({ kind: 'signal', type: 'category', body: contentText(answer.content) });
  });

  return 'You answer support questions.';
}
```

The call runs outside the agent's conversation, so its messages and usage stay out of the transcript.

`useAgentFinish()` can keep the agent working. When its callback calls `append`, the model reads the appended signal and continues instead of stopping, and the hook runs again at the next final answer. Pair it with persistent state so the condition is one the agent can satisfy:

```ts title="src/agents/fixer.ts"
'use agent';
import { useAgentFinish, useModel, usePersistentState, useTool } from '@flue/runtime';
import { runTests } from '../shared/tests.ts';

export function Fixer() {
  useModel('anthropic/claude-sonnet-4-6');
  const [testsPassed, setTestsPassed] = usePersistentState('testsPassed', false);

  useTool({
    name: 'run_tests',
    description: 'Run the test suite.',
    async run() {
      const result = await runTests();
      setTestsPassed(result.passed);
      return result.summary;
    },
  });

  useAgentFinish(({ append }) => {
    if (testsPassed) return;
    append({
      kind: 'signal',
      type: 'check',
      body: 'Run the tests and make them pass before you finish.',
    });
  });

  return 'Fix the reported bug.';
}
```

A callback that appends on every finish keeps the agent running indefinitely, so make sure the agent has a way to satisfy the condition.

The callback also receives the response itself: `response.messages` holds every message from the delivered input through the final answer, including tool calls and their results. A channel agent that must answer through a tool can check that it did:

```ts
useAgentFinish(({ response, append }) => {
  const posted = response.messages.some(
    (message) =>
      message.role === 'toolResult' && message.toolName === 'post_message' && !message.isError,
  );
  if (!posted)
    append({ kind: 'signal', type: 'reminder', body: 'Reply in the channel with post_message.' });
});
```

`useResponseStart` and `useResponseFinish` return plain objects that are merged into the response's **metadata**, a field your client reads outside the message content. Use them to stamp timings or your own application markers:

```ts
useResponseStart(() => ({ startedAt: Date.now() }));
useResponseFinish(({ metadata }) => ({ elapsedMs: Date.now() - (metadata.startedAt as number) }));
```

Both callbacks are synchronous. `useResponseFinish` sees the start metadata in `metadata`. Clients find the merged metadata from both hooks on each answer, and the final answer's on the reply for the message. A message sent with `whenBusy: 'steer'` while a response is running joins that response, so its start metadata is merged into the same answer, and its keys win over the earlier message's. Without it, the message waits and gets its own response. A response that fails before the model yields an answer carries no metadata.

Event hooks may be declared conditionally, like resources. A crash can interrupt a callback before its effects are saved, and the work then runs again, so guard anything that must not happen twice (an outbound email, a page) with persistent state. The [Agent API](/docs/reference/agent-api/) documents each hook's full details.

## Passing data to the agent

You can pass structured data to an agent when its instance is created, via `initialData`, and read it inside your agent function with the `useInitialData()` hook.

```ts
'use agent';
import * as v from 'valibot';
import { useModel, useInitialData } from '@flue/runtime';

export function Triage() {
  useModel('anthropic/claude-opus-4-6');
  const data = useInitialData<v.InferOutput<typeof Triage.initialData>>();
  return `Triage GitHub issue #${data!.issue} end-to-end.`;
}
// Optional: a schema validates the initial data when the instance is created
Triage.initialData = v.object({ issue: v.pipe(v.number(), v.integer()) });
```

```ts
// Dispatch
await dispatch(Triage, {
  id: 'issue-17307',
  initialData: { issue: 17307 },
  message: 'New GitHub issue created.',
});
```

```bash
# CLI
flue run ./triage-agent.ts --id issue-17307 --initial-data '{"issue": 17307}' \
  --message "New GitHub issue created."
```

```bash
# HTTP
curl -X POST https://example.com/agents/triage-agent/issue-17307 \
  -H 'Content-Type: application/json' \
  -d '{"message": "New GitHub issue created.", "initialData": {"issue": 17307}}'
```

The `initialData` schema static validates the data once, when the instance is created. Data sent to an existing instance is ignored, and the stored value never changes. The SDK carries it the same way, as `client.dispatch({ message, initialData })`.

## Sending data to the client

An LLM replies with text, and a client often needs structured data as well. This is common when a client renders custom UI for the user: an order card, a progress meter, or a chart.

To write structured data alongside the agent's response, use the `useDataWriter()` hook. It declares a named data channel and returns a write function:

```ts title="src/agents/order-assistant.ts"
'use agent';
import { useDataWriter, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { orders } from '../shared/orders.ts';

export function OrderAssistant() {
  useModel('anthropic/claude-haiku-4-5');
  const writeOrderCard = useDataWriter('orderCard', {
    schema: v.object({ orderId: v.string(), status: v.string(), total: v.number() }),
  });

  useTool({
    name: 'lookup_order',
    description: 'Look up one order for the customer.',
    input: v.object({ orderId: v.string() }),
    async run({ data }) {
      const order = await orders.get(data.orderId);
      writeOrderCard({ orderId: order.id, status: order.status, total: order.total });
      return order.summary;
    },
  });

  return 'Help customers check the status of their orders.';
}
```

Writes made during a tool call are saved as the tool runs, so a long tool can report progress while it works, and every write is saved before the tool's result. The name identifies one part of the run answering the message, separate from the text the model wrote: the first write places it, later writes update it in place, and the reply for the message holds each part's latest value by name. The optional `schema` validates every write.

Call a writer inside a tool's `run` or a `useAgentStart` or `useAgentFinish` callback. Anywhere else it throws: in `useResponseStart` and `useResponseFinish` callbacks, which only return metadata, and in code that runs while the agent's own model request is in progress, such as a provider serving it while it waits for capacity.

On the client, data parts appear in the conversation's messages with `type: 'data'`. With [`@flue/react`](/docs/guide/react/), rendering them is one branch in your message loop:

```tsx title="src/components/order-chat.tsx"
import { useFlueAgent } from '@flue/react';
import { OrderCard } from './order-card.tsx';

export function OrderChat({ conversationId }: { conversationId: string }) {
  const agent = useFlueAgent({ url: `/api/agents/order-assistant/${conversationId}` });

  return agent.messages.map((message) => {
    if (message.type === 'data' && message.name === 'orderCard') {
      const order = message.data as { orderId: string; status: string; total: number };
      return <OrderCard key={message.id} {...order} />;
    }
    return null;
  });
}
```

The channel runs one way, out of the agent: the model never sees data parts, and a write never re-runs the agent function. Declare data writers unconditionally, with a unique name each. See the [Agent API](/docs/reference/agent-api/) for the full details.

## Pi extensions

Flue agents run on [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable), and `useExtension()` mounts a Pi Durable extension into the agent. An extension can contribute tools, system prompt sections, and hooks that Flue's own hooks don't cover:

```ts title="src/agents/support.ts"
'use agent';
import { useExtension, useModel } from '@flue/runtime';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';

export function Support() {
  useModel('anthropic/claude-sonnet-4-6');
  useExtension(createToolSearchExtension());
  return 'You handle order support.';
}
```

Extensions are Pi values, so import them from Pi: install the `@earendil-works/*` package at the exact version `@flue/runtime` depends on (listed in its `package.json`), so your project and Flue share one copy. Pi's types that appear in Flue's signatures, such as `Extension` and `Context`, are re-exported as types from `@flue/runtime`.

Extensions mount after the agent's own declarations, so an extension tool with the same name as one of the agent's tools replaces it. [Subagents](/docs/guide/subagents/) and sandbox-holding [harness prompts](/docs/guide/tools/#harness-tools) select the root agent's extensions too, so an extension hook that guards a tool applies wherever that tool runs. Like other resource hooks, `useExtension()` may be called conditionally.

## Custom hooks

Because hooks are plain function calls, you can extract related declarations into named, reusable pieces the same way React does, with **custom hooks**. A custom hook is a function you define yourself, prefixed with `use`. It may take arguments and return values to its caller like any other function:

```ts title="src/agents/support-assistant.ts"
import { useModel, useTool } from '@flue/runtime';
import { escalateCase } from '../shared/support-tools.ts';

function useEscalation() {
  useTool(escalateCase);
  return 'Escalate to a specialist only after you have confirmed the account and issue.';
}

function SupportAssistant() {
  useModel('anthropic/claude-haiku-4-5');
  const escalationInstructions = useEscalation();
  return `Answer customer support questions accurately. ${escalationInstructions}`;
}
```

Custom hooks keep larger agents readable and let several agents share a capability. A `useGitHub()` hook that bundles the right tools, skills, and instructions can be written once and used in every agent that works with GitHub.

## Next steps

- [Agents](/docs/guide/building-agents/): the main guide to building agents in Flue.
- [Agent API](/docs/reference/agent-api/): the full contract for every built-in hook.
- [Tools](/docs/guide/tools/), [Skills](/docs/guide/skills/), and [Sandboxes](/docs/guide/sandboxes/): configure what an agent can do and where it works.
- [Subagents](/docs/guide/subagents/): delegate focused work to a specialist agent function.
- [Durability](/docs/guide/durability/): how persistent state and recovery work.
