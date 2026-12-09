---
title: Calling Agents
description: Call agents from your Flue application, from a Node.js service, or from another Cloudflare Worker, with the same client everywhere.
lastReviewedAt: 2026-10-17
---

An agent instance can be called from three kinds of code: your Flue application itself, a separate backend service, or a browser. All three use the same client, a [`FlueClient`](/docs/sdk/flue-client/) for one instance, with the same calls: `dispatch()` delivers a message, `read()` waits for its reply, and `watch()` follows the conversation. Only how you get the client differs. Code inside the application calls [`init()`](/docs/reference/agent-api/#init) from `@flue/runtime`; everything else calls `createFlueClient()` from the Flue Agent SDK (`@flue/sdk`) with an instance URL that `app.ts` mounts.

This guide covers calling agents from backend code. For browser interfaces, see [React](/docs/guide/react/).

## Inside your Flue application

Routes, webhook handlers, schedules, and tools in your application run where the runtime is already configured. `init(agent, { id })` returns the client for one instance:

```ts title="src/app.ts"
import { dispatch, init } from '@flue/runtime';
import { Hono } from 'hono';
import { Triage } from './agents/triage.ts';

const app = new Hono();

// Fire and forget: deliver a message and return the receipt.
app.post('/webhooks/issues', async (c) => {
  const issue = await c.req.json();
  return c.json(await dispatch(Triage, { id: `issue-${issue.id}`, message: issue.title }));
});

// Deliver and wait for the reply.
app.post('/api/triage/:id', async (c) => {
  const triage = init(Triage, { id: c.req.param('id') });
  const reply = await triage.read(await triage.dispatch(await c.req.text()));
  return c.json({ text: reply.text });
});

export default app;
```

The top-level `dispatch(agent, { id, message })` is shorthand for `init(agent, { id }).dispatch({ message })`.

These calls run in process against the instance, with no HTTP request, and need no mount: an agent that `app.ts` never mounts is still reachable this way. They also skip the application's middleware, so auth you add in front of a mount does not apply to them. Your application code is trusted to address any instance.

Failures are the same as over HTTP: a rejected delivery or a missing instance rejects with `FlueApiError`, which carries the response `status` and an error `type` such as `invalid_request` or `agent_instance_not_found`.

## From another Node.js service

A separate service calls the agent over HTTP. Mount the agent in `app.ts`, protect the mount with middleware (see [Protecting your agents](/docs/guide/routing/#protecting-your-agents)), and give the service a credential. The service creates a client with the absolute instance URL:

```ts
import { createFlueClient } from '@flue/sdk';

const triage = createFlueClient({
  url: `https://agents.example.com/agents/triage/issue-${issueId}`,
  token: process.env.FLUE_TOKEN,
});

const receipt = await triage.dispatch({
  message: 'A new issue was opened.',
  requestId: `issue-${issueId}-opened`,
});
const reply = await triage.read(receipt);
```

From here the code is the same as inside the application. `dispatch()` makes a single request. When a network failure leaves the outcome unknown, dispatch again with the same `requestId`: if the first attempt was admitted, the retry returns its receipt instead of delivering the message twice.

A service that follows a conversation for hours can iterate [`watch()`](/docs/sdk/flue-client/#watch), which yields Pi's conversation view after every change. The client re-attaches after dropped connections and server restarts, yielding the current view each time, and stops when its `signal` aborts. To hold that conversation as display state with this client's own sends, use [`createConversation()`](/docs/sdk/create-conversation/). Both work the same on a client from `init()`.

## From another Cloudflare Worker

A Worker reaches the Flue application's Worker through a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/), without a public route. Bind the Flue application by its Worker name:

```ts title="cloudflare.config.ts"
import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'issue-bot',
    compatibilityDate: '2026-06-01',
    env: { AGENTS: bindings.worker({ worker: 'my-flue-app' }) },
  },
});
```

Then pass the binding's `fetch` to the client:

```ts title="src/index.ts"
import { createFlueClient } from '@flue/sdk';

export default {
  async fetch(request: Request, env: { AGENTS: Fetcher }) {
    const triage = createFlueClient({
      url: 'https://agents.internal/agents/triage/issue-42',
      fetch: env.AGENTS.fetch.bind(env.AGENTS),
    });
    const reply = await triage.read(await triage.dispatch('A new issue was opened.'));
    return Response.json({ text: reply.text });
  },
};
```

The URL's host is never dialed, but the URL must still be absolute, and its path is the mount path in `app.ts`. Requests through the binding pass through the same `app.ts` middleware as public requests, so send a `token` or `headers` if the mount requires them.

## Relative URLs work only in browsers

In a browser, a relative `url` such as `/agents/triage/issue-42` resolves against the page's origin. Node.js, Workers, and other server runtimes have no origin to resolve against, so `createFlueClient()` throws on a relative URL there. Backend code always passes an absolute URL.
