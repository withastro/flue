---
title: Flue Agent SDK
description: The Flue Agent SDK (@flue/sdk) connects to a mounted agent instance from browsers, Node.js services, and other Workers. Installation, a minimal round trip, the conversation store, and the reference pages.
lastReviewedAt: 2026-10-17
---

The **Flue Agent SDK** (`@flue/sdk`) is the TypeScript client for a Flue agent instance. A client wraps a single **instance URL**, the path where your `app.ts` mounts the agent's router (`createAgentRouter(...)`) plus an instance id, and exposes typed methods to dispatch messages, read replies, and follow the conversation. Inside a Flue application, [`init()`](/docs/reference/agent-api/#init) returns the same client.

The package is ESM-only and runs anywhere `fetch` is available: browsers, Node.js services, Cloudflare Workers (including over a service binding), and other edge runtimes. Its dependencies are `@earendil-works/pi-durable` and `@earendil-works/pi-ai`, whose types describe the conversation view and the transcript's messages, and `@earendil-works/chord`, which applies the view's changes. `@flue/react` builds the [`useFlueAgent()`](/docs/sdk/use-flue-agent/) hook on its conversation store.

## Installation

```sh
npm install @flue/sdk
```

## A minimal round trip

```ts
import { createFlueClient } from '@flue/sdk';

const instance = createFlueClient({
  url: 'https://example.com/agents/support/ticket-8472',
  token: process.env.FLUE_TOKEN,
});

const receipt = await instance.dispatch('Summarize the open issues in my case.');
const reply = await instance.read(receipt);

if (reply.status === 'done') console.log(reply.text);
```

`dispatch()` resolves when the instance admits the message, before the agent answers. `read()` waits for the submission to settle and resolves with its reply, whatever its status.

## Following a conversation

To keep a live conversation as state, for a user interface in any framework or a long-running backend process, wrap the client in a conversation store:

```ts
import { createConversation } from '@flue/sdk';

const conversation = createConversation(instance);
const unsubscribe = conversation.subscribe(() => render(conversation.getSnapshot()));
await conversation.send('What changed since yesterday?');
```

The store follows the conversation view while it has subscribers, projects it into messages and a status, and shows each `send()` at once until the transcript holds it. `send()` takes what `dispatch()` takes. See [createConversation(...)](/docs/sdk/create-conversation/).

## One instance per client

A client addresses exactly one agent instance by URL. The application's route map (`app.ts`) decides where agents are mounted, so there is no deployment-wide client and no agent-name addressing.

- A new instance is a client with a fresh id appended to the mount URL. The instance is created by the first message it receives; `createFlueClient()` performs no I/O.
- There is no API to enumerate instances or delete one.
- Auth is whatever the application's routes require. The client attaches a bearer `token` or arbitrary `headers` to every request, including view-stream reconnections.

## The HTTP surface it wraps

Each method wraps one route of the instance URL. The wire format is the [HTTP Protocol](/docs/reference/http-protocol/).

- [`dispatch()`](/docs/sdk/flue-client/#dispatch) : `POST <url>`.
- [`read()`](/docs/sdk/flue-client/#read) : `GET <url>/submissions/<id>?wait=30`, repeated until the reply settles.
- [`abortSubmission()`](/docs/sdk/flue-client/#abortsubmission) : `POST <url>/submissions/<id>/abort`.
- [`abort()`](/docs/sdk/flue-client/#abort) : `POST <url>/abort`.
- [`view()`](/docs/sdk/flue-client/#view) : `GET <url>` as JSON.
- [`watch()`](/docs/sdk/flue-client/#watch) : `GET <url>` as `text/event-stream`, re-attached after network failures.

Inside your Flue application, `init(agent, { id })` from `@flue/runtime` returns this same `FlueClient`, running each request in process against the instance's HTTP surface instead of over the network (see the [Agent API](/docs/reference/agent-api/#init)). App code and remote code make the same calls. See [Calling Agents](/docs/guide/calling-agents/) for both, including calls from another Node.js service or Cloudflare Worker.

## Pages in this section

- [createFlueClient(...)](/docs/sdk/create-flue-client/): constructing a client with `url`, `fetch`, `headers`, `token`.
- [FlueClient](/docs/sdk/flue-client/): the instance methods and their request and result types.
- [createConversation(...)](/docs/sdk/create-conversation/): a live conversation store with optimistic sends and a status.
- [conversationMessages(...)](/docs/sdk/conversation-messages/): projecting Pi's conversation view into display messages.
- [useFlueAgent()](/docs/sdk/use-flue-agent/): the `@flue/react` hook.
- [Errors](/docs/sdk/errors/): `FlueApiError`, `FlueProtocolError`, and the construction error.
