---
title: Agents
description: Create an agent, configure its capabilities, and send it messages over time.
lastReviewedAt: 2026-07-23
---

Flue is a framework for building autonomous **agents**. This guide covers creating an agent, composing its capabilities and environment, and the ways your application can send it messages.

## What is an agent?

An agent is made up of three parts working together: an LLM, a harness, and specialized context. Flue helps you customize and compose all three to build agents for products and internal automation.

Flue ships with two core primitives for composing agents: **agent functions** and **agent hooks**.

## Agent functions

In Flue, an agent is a JavaScript function that returns the agent's system prompt instructions. Flue passes those instructions to the LLM along with the conversation's user and assistant messages.

```ts title="src/agents/triage-agent.ts"
// Example: a simple agent, written in Flue.
function TriageAgent() {
  return "Investigate the user's issue and recommend the next action.";
}
```

Every agent instance has an ID. You choose it when you send a message: the `id` option of `dispatch()` and `init()`, the `--id` flag of `flue run`, or the last segment of a mounted agent's URL. The ID can mean whatever fits your application: a user ID, a support ticket, a GitHub issue number, or a random string. Each agent instance is persisted by ID, so you can use it to keep talking to the same agent over time.

```ts title="src/agents/triage-agent.ts"
function TriageAgent({ id }) {
  return `Investigate GitHub issue #${id} and recommend the next action.`;
}
```

There are other ways to pass structured data to your agent. See [Passing data to the agent](/docs/guide/agent-hooks/#passing-data-to-the-agent) in the Agent Hooks guide.

The agent function _re-renders_ throughout its work. Whenever something the function reads changes, such as a new message arriving or a tool saving new state, Flue runs your function again and rebuilds its instructions from scratch. The next model request uses the instructions of that render, so the string you return reflects the agent's state at that moment:

```ts title="src/agents/assistant-agent.ts"
function AssistantAgent() {
  // A tool that saves a new topic re-renders the agent, and the next model request sees it.
  const [topic] = usePersistentState('topic', 'general questions');
  return `You are a helpful assistant. The current topic is ${topic}.`;
}
```

A render re-runs only when its inputs change. A value the function reads from anywhere else, such as `Date.now()`, `Math.random()`, `process.env`, or a mutable module variable, keeps the value it had at the last render. Read changing values inside a tool's `run` function, or save them to [persistent state](/docs/guide/agent-hooks/#persisted-state).

An agent function works much like a React component's render function. Flue modeled agent functions after React on purpose, as the next section shows.

## Agent hooks

An agent function returns instructions, and a working agent also needs a model, tools, a workspace, and memory. Those come from Flue's second core primitive: **agent hooks**.

A hook is a plain function that you call inside your agent function's body to give your agent one new capability. All hooks start with `use`, and each one lets your agent hook into a different feature of the Flue runtime:

- [Model](/docs/guide/models/) (`useModel`) selects the LLM that powers the agent.
- [Sandbox](/docs/guide/sandboxes/) (`useSandbox`) provides its filesystem and command-execution environment.
- [Tools](/docs/guide/tools/) (`useTool`) let it call application code and affect external systems.
- [MCP servers](/docs/guide/mcp/) (`useMcpConnection`) mount tools from the open MCP ecosystem.
- [Skills](/docs/guide/skills/) (`useSkill`) provide expertise it can load when needed.
- [Subagents](/docs/guide/subagents/) (`useSubagent`) let it delegate focused work to other agents.
- [Persisted State](/docs/guide/agent-hooks/#persisted-state) (`usePersistentState`) preserves custom data across the agent lifetime.
- [Event Hooks](/docs/guide/agent-hooks/#event-hooks) (`useAgentStart`, `useAgentFinish`, and others) run logic at points in the agent's lifecycle.

```ts title="src/agents/triage.ts"
import { useModel, useSandbox, useSkill, useTool } from '@flue/runtime';
import { local } from '@flue/runtime/node';
import { searchIssues } from '../tools/search-issues.ts';
import reviewChecklist from '../skills/review-checklist/SKILL.md';

function Triage() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(() => local(), []);
  useTool(searchIssues);
  useSkill(reviewChecklist);
  return 'Investigate the reported issue and recommend the next action.';
}
```

To learn more about agent hooks, see [Agent Hooks](/docs/guide/agent-hooks/).

## "use agent" directive

The examples above define agent functions, but your application doesn't know about them yet. To register an agent, mark its module with the `'use agent'` directive and export the function:

```ts title="src/agents/triage-agent.ts"
'use agent';
import { useModel } from '@flue/runtime';

export function TriageAgent() {
  useModel('anthropic/claude-sonnet-4-6');
  return 'Investigate the reported issue and recommend the next action.';
}
```

Like `'use strict'` in JavaScript or `'use client'` in React, the directive is a plain string at the top of the file, before any imports or other statements. At build time, Flue scans your project for marked files and registers every exported, capitalized function as an agent. One file may export several agents.

Registration makes an agent addressable by the rest of your application: `dispatch(...)` can send it messages, and `createAgentRouter(...)` can serve it over HTTP. The exported function's name also becomes the agent's durable identity, which keys its stored instances. To rename the function without losing those instances, pin the identity with the [`agentName` static](/docs/reference/agent-api/). Some Flue developers set an explicit agent name on every agent as a matter of practice.

```ts title="src/agents/triage-agent.ts"
'use agent';
import { useModel } from '@flue/runtime';

export function TriageAgent() {
  useModel('anthropic/claude-sonnet-4-6');
  return 'Investigate the reported issue and recommend the next action.';
}

TriageAgent.agentName = 'triage-agent';
```

## Interacting with your agent

There are several ways to interact with an agent, and all of them deliver messages into the same agent instances. From your terminal, `flue run` runs one agent directly. From your own code, `init()` returns a client for an instance that runs in process, with no HTTP involved. To reach an agent from a browser or another service, your server mounts it and the Flue Agent SDK connects to it.

### CLI

The easiest way to interact with your agent is locally, with the `flue run` CLI command:

```bash
flue run src/agents/triage-agent.ts --message "Triage issue 17307"
```

This runs one agent module directly, with no server and no application build. Pass `--id` to name the conversation so you can continue it across invocations. Without it, each run starts a fresh conversation and prints its generated ID:

```bash
flue run src/agents/triage-agent.ts --id issue-17307 --message "Look at issue 17307"
flue run src/agents/triage-agent.ts --id issue-17307 --message "Any update?"
```

Conversations persist between runs, in your project's configured storage or in a local cache directory without one. See the [`flue run` reference](/docs/cli/run/) for agent selection, structured output, and the full flag list.

### `dispatch()`

Use `dispatch(...)` from your application code to deliver a message to an agent instance. It is the primary way code talks to agents: webhook routes, queue consumers, [schedules](/docs/guide/schedules/), and [channels](/docs/guide/channels/) all use it. For example, an application route can verify an incoming support-system webhook and dispatch the comment to the agent for that ticket:

```ts title="src/app.ts"
import { dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { SupportAssistant } from './agents/support-assistant.ts';
import { verifySupportWebhook } from './shared/support-webhooks.ts';

const app = new Hono();

app.post('/webhooks/support-comments', async (c) => {
  const event = await verifySupportWebhook(c.req.raw);
  const receipt = await dispatch(SupportAssistant, {
    id: event.ticketId,
    message: {
      kind: 'signal',
      type: 'support.comment.created',
      body: event.text,
      attributes: { commentId: event.commentId },
    },
  });

  return c.json(receipt, 202);
});

export default app;
```

Your application chooses the agent instance before dispatching the event. `dispatch(...)` resolves once the message is admitted and does not wait for the agent's answer. To wait for the reply, get the instance's client with `init()` and read the submission:

```ts
import { init } from '@flue/runtime';

const agent = init(SupportAssistant, { id: 'ticket-8472' });
const reply = await agent.read(await agent.dispatch('Summarize the open issues.'));
console.log(reply.status, reply.text);
```

These calls make no HTTP request. Registration comes from the `'use agent'` scan, so an agent used only from your own code needs no mount at all. `init()` returns the same [`FlueClient`](/docs/sdk/flue-client/) the Flue Agent SDK creates for a URL, so the calls are the same in app code and remote code. See the [Agent API reference](/docs/reference/agent-api/#init) for receipts, idempotency keys, and the client's other methods.

### Standalone scripts

You can also run agents outside of a Flue application, with no server and no `app.ts`, using the `start()` API. It boots the Flue runtime inside your own Node.js process, which is useful for cron jobs, one-off scripts, and tests:

```ts title="scripts/nightly.ts"
import { init } from '@flue/runtime';
import { sqlite, start } from '@flue/runtime/node';
import { Reporter } from '../src/agents/reporter.ts';

await using flue = await start({
  agents: [Reporter],
  db: sqlite('./data'),
});

const reporter = init(Reporter, { id: 'nightly-2026-07-16' });
const receipt = await reporter.dispatch('Produce the nightly report.');
const reply = await reporter.read(receipt);
console.log(reply.text);
```

Provider credentials come from the process environment. The `db` option decides whether instances outlive the script: omit it to keep them in memory, or pass a storage like `sqlite()` so a later run can continue the same conversation. Inside a running Flue application, skip `start()` and call `init()` or `dispatch()` directly. The [Workflows](/docs/guide/workflows/) guide covers this scripting surface in depth.

### From your server and the SDK

To reach an agent from a browser, another backend service, or another Worker, expose it from your server. Your application's `app.ts` is a plain Hono app, and `createAgentRouter(...)` builds a router for one agent that you mount at any path:

```ts title="src/app.ts"
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { SupportAssistant } from './agents/support-assistant.ts';

const app = new Hono();
app.route('/agents/support-assistant', createAgentRouter(SupportAssistant));
export default app;
```

Each agent instance then has its own URL, ending in its ID. The [Flue Agent SDK](/docs/sdk/overview/) connects to that URL from anywhere `fetch` runs:

```ts
import { createFlueClient } from '@flue/sdk';

const conversation = createFlueClient({
  url: 'https://example.com/agents/support-assistant/ticket-8472',
  token: userToken,
});
const receipt = await conversation.dispatch('Can you summarize the open issues in my case?');
const reply = await conversation.read(receipt);
```

Anyone who can reach an instance URL can talk to that instance. Protect the mount with your application's normal middleware: verify the caller, and check that they're allowed to access that instance ID. See [Routing](/docs/guide/routing/) for mounting and protection, and [Calling Agents](/docs/guide/calling-agents/) for clients in Node.js services and other Workers.

## Next steps

- [Agent Hooks](/docs/guide/agent-hooks/): compose your agent's capabilities with tools, skills, state, and event hooks.
- [Agent API](/docs/reference/agent-api/): look up `init()`, `dispatch()`, and the agent statics.
- [Workflows](/docs/guide/workflows/) and [Schedules](/docs/guide/schedules/): drive agents from scripts, CI jobs, and timers.
- [Routing](/docs/guide/routing/): expose agents from your own server, behind your own authentication.
- [Channels](/docs/guide/channels/): deliver verified provider events into agent instances.
