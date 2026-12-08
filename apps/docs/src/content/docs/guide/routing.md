---
title: Routing
description: Expose agents from your own server. Mount them in app.ts, connect with the Flue Agent SDK, and protect the mount.
lastReviewedAt: 2026-07-21
---

Your application owns its server. `app.ts` is a plain [Hono](https://hono.dev/) app that you write, and Flue gives you a router per agent, `createAgentRouter(...)`, to mount wherever you like. Registering an agent with the [`'use agent'` directive](/docs/guide/building-agents/#use-agent-directive) makes it reachable from your own code through `dispatch()` and `init()`. Serving it over HTTP, so a browser or another service can reach it, is a separate decision you make in `app.ts`. Flue never mounts an agent automatically.

This guide covers the route map in `app.ts`, mounting agents with `createAgentRouter(...)`, connecting to a mounted agent with the Flue Agent SDK, and protecting the mount.

## `app.ts` is the route map

Every Flue application has one HTTP entrypoint: `src/app.ts`. Its default export is the server, and every agent, channel, and custom route your application serves is mounted there explicitly. Flue does not generate routes from filenames or directory conventions, so every route comes from `app.ts`. The scaffolded version is a complete application:

```ts title="src/app.ts"
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { Hello } from './agents/hello.ts';

const app = new Hono();

app.route('/agents/hello', createAgentRouter(Hello));

export default app;
```

The same `app.ts` works on both targets. On Node.js, the [built server](/docs/guide/node-target/) serves whatever it exports. On [Cloudflare](/docs/guide/cloudflare-target/), the same export becomes the Worker's fetch handler. See [Deploy](/docs/guide/deploy/).

Flue uses [Hono](https://hono.dev/) by convention, and the default export only needs a fetch-compatible shape. The routers Flue gives you expose `.fetch` themselves, so they mount in any fetch-based framework. The `Fetchable` interface is available when you need to type a custom application entry:

```ts
import type { Fetchable } from '@flue/runtime/routing';

const app: Fetchable = {
  fetch(request, env, ctx) {
    return new Response('Not found', { status: 404 });
  },
};

export default app;
```

A Hono application already satisfies this interface. On Cloudflare, `env` contains bindings and `ctx` is the execution context. On Node.js, `env` contains the Hono Node adapter bindings and `ctx` is `undefined`.

Because it's a plain router, `app.ts` also holds the rest of your application's HTTP: health checks, webhook receivers that [`dispatch(...)`](/docs/guide/building-agents/#dispatch) into agents, static assets for a chat UI, and [channel](#mounting-a-channel) mounts all compose alongside your agent routes.

## Mounting an agent

`createAgentRouter(agent)` from `@flue/runtime/routing` builds the HTTP surface for one agent, a small sub-router you mount at any path.

```ts title="src/app.ts"
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { Support } from './agents/support.ts';
import { Triage } from './agents/triage.ts';

const app = new Hono();

app.route('/agents/support', createAgentRouter(Support));
app.route('/api/assistants/triage', createAgentRouter(Triage));

export default app;
```

Mounts have these properties:

- **The URL is yours.** `/agents/<name>` is a convention. Mount under `/api`, behind a versioned prefix, or anywhere else, and clients address whatever URL you choose.
- **The mount path is separate from the agent's identity.** Instances are keyed by the agent's durable identity, meaning its function name or an `agentName` static override. You can move a mount without a data migration, and mounting the same agent at two paths serves the same instances from both.
- **It's a pure factory.** `createAgentRouter(...)` has no side effects and no options, so call it any number of times, or never. Everything else about the agent, such as its model and initial-data schema, is declared on the agent module itself.
- **Mounting decides exposure.** The [`'use agent'` scan](/docs/guide/building-agents/#use-agent-directive) registers the agent, and the router builds an HTTP surface over an agent that is already registered. An agent that is registered and never mounted is unreachable over HTTP, and `dispatch(...)` and [schedules](/docs/guide/schedules/) can still drive it (see [Dispatch-only agents](#dispatch-only-agents) below).

## The instance URL

Each agent instance lives at the mount path plus an instance id you choose: `/agents/support/ticket-8472`. The id is the same identifier described in the [Agents guide](/docs/guide/building-agents/), such as a user id, a ticket number, or any other string, and the instance is created by the first message it receives.

The [Flue Agent SDK](/docs/sdk/overview/) connects to that URL. A [`createFlueClient(...)`](/docs/sdk/create-flue-client/) client addresses one instance and works from anywhere `fetch` runs: a browser, a Node.js service, or another Worker.

```ts
import { createFlueClient } from '@flue/sdk';

const conversation = createFlueClient({
  url: 'https://example.com/agents/support/ticket-8472',
  token: userToken,
});

const receipt = await conversation.dispatch('Can you summarize the open issues in my case?');
const reply = await conversation.read(receipt);
console.log(reply.status, reply.text);
```

`dispatch()` resolves as soon as the message is stored, before the agent answers, and `read()` resolves with the reply once the agent has answered. The client also follows the conversation (`watch()`), reads it (`view()`), and aborts running work (`abort()`). It takes no agent name or deployment address: the URL is the whole contract, so the mount layout never leaks into client configuration. For chat UIs, [`useFlueAgent({ url })`](/docs/guide/react/) from `@flue/react` wraps the same client. For backend callers, see [Calling Agents](/docs/guide/calling-agents/).

Relative to the mount, the router serves these routes, which the SDK wraps:

- `POST /:id` delivers one message and responds `202` with a receipt.
- `GET /:id` reads the conversation's Pi view as JSON, or follows it as a live stream.
- `GET /:id/submissions/:submissionId` reads the reply to one delivered message.
- `POST /:id/submissions/:submissionId/abort` withdraws one message that is still queued.
- `POST /:id/abort` aborts the running work and any queued messages.

Request and response shapes, the view stream, and the error envelope are documented in the [HTTP Protocol](/docs/reference/http-protocol/) reference.

## Protecting your agents

A mounted agent has no built-in authentication: **anyone who can reach an instance URL can talk to that instance**, which includes sending it messages, reading its full history, and aborting its work. Treat a mount like any other sensitive endpoint and protect it with your application's normal middleware, added in `app.ts` before the mount it applies to.

Production applications need both of these checks:

1. **Authentication** identifies the caller.
2. **Authorization** checks that the caller may access _this instance id_.

Instance ids are path segments the caller chooses. Without an ownership check, any authenticated user can read another user's conversation by guessing its id.

```ts title="src/app.ts"
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { Support } from './agents/support.ts';
import { canAccessTicket, verifySession } from './shared/auth.ts';

const app = new Hono();

app.use('/agents/support/*', async (c, next) => {
  const user = await verifySession(c.req.raw); // your application's auth
  if (!user) return c.json({ error: 'unauthorized' }, 401);

  // The instance id is the first path segment after the mount.
  const [instanceId] = c.req.path.slice('/agents/support/'.length).split('/');
  if (!(await canAccessTicket(user, instanceId))) {
    return c.json({ error: 'forbidden' }, 403);
  }
  return next();
});
app.route('/agents/support', createAgentRouter(Support));

export default app;
```

Because the middleware pattern ends in `/*`, it covers every route the agent router serves, including sends, reads, and aborts. Middleware guards HTTP callers only: `init()` and `dispatch()` in your own code run in process and do not pass through it. This is ordinary Hono composition, so anything your framework supports works here: shared middleware over a broader prefix (`app.use('/agents/*', requireUser)`), bearer tokens, session cookies, signature verification, and per-route rate limits.

Two related patterns help:

- **Server-issued ids.** Derive ids from the authenticated principal (`user-${user.id}`) or issue them from your own database, and the ownership check becomes a simple equality test.
- **Private agents.** An agent that only your own backend should reach needs no public mount. Keep it dispatch-only (below), or on Cloudflare, reach a private Worker over a [service binding](/docs/guide/cloudflare-target/#calling-a-private-agent-over-a-service-binding).

## CORS

Cross-origin access is an application concern, and the agent router sets no `Access-Control-*` headers of its own. In [local development](/docs/guide/node-target/#local-development), `vite dev` and `vite preview` apply permissive localhost CORS defaults so a separately served SPA works, which means a cross-origin setup that works locally can fail after deployment unless you configure CORS yourself.

If browsers on another origin call your agents in production, add your framework's CORS middleware in `app.ts`:

```ts title="src/app.ts"
import { cors } from 'hono/cors';

app.use(
  '/agents/*',
  cors({
    origin: 'https://app.example.com',
    credentials: true,
    exposeHeaders: ['flue-protocol'],
  }),
);
```

Exposing `flue-protocol` lets the Flue Agent SDK check the server's [protocol version](/docs/reference/http-protocol/#protocol-version) in the browser.

Same-origin deployments, where `app.ts` serves both the UI and the agent mounts, need no CORS configuration.

## Mounting a channel

A channel is a Hono sub-app in your project that verifies a provider's webhooks and dispatches into agents. Mount it like any other router:

```ts title="src/app.ts"
import { slack } from './channels/slack.ts';

app.route('/channels/slack', slack);
// Slack's Events API endpoint is now POST /channels/slack/events
```

The channel module declares its route suffixes (`/events`, `/webhook`, `/interactions`, and others), and you choose the mount point. See [Channels](/docs/guide/channels/#mounting).

## Mounting a directory of agents

Per-route mounting keeps the route map explicit, and you can also generate it. Vite's `import.meta.glob` enumerates the agent modules so you can mount each exported agent:

```ts title="src/app.ts"
import type { Agent } from '@flue/runtime';
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';

const app = new Hono();

const modules = import.meta.glob<Record<string, Agent>>('./agents/*.ts', { eager: true });
for (const mod of Object.values(modules)) {
  for (const [exportName, agent] of Object.entries(mod)) {
    if (typeof agent !== 'function' || !/^[A-Z]/.test(exportName)) continue; // agents are the capitalized exports
    app.route(`/agents/${agent.agentName ?? exportName}`, createAgentRouter(agent));
  }
}

export default app;
```

The glob only enumerates the modules, and each mount is as explicit as a hand-written one. Skip or filter the glob for agents that should stay dispatch-only.

## Dispatch-only agents

Registration comes from the `'use agent'` scan, so any registered agent can receive messages through server-side [`dispatch(...)`](/docs/guide/building-agents/#dispatch) from a webhook route in `app.ts`, a [channel](/docs/guide/channels/), or a [schedule](/docs/guide/schedules/), without being mounted. An internal agent that only reacts to application events doesn't need to be reachable from outside:

```ts title="src/app.ts"
import { dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { InvoiceAuditor } from './agents/invoice-auditor.ts';
import { verifyBillingWebhook } from './shared/billing.ts';

const app = new Hono();

// InvoiceAuditor has no createAgentRouter mount. It is registered,
// and only this verified webhook can reach it.
app.post('/webhooks/billing', async (c) => {
  const event = await verifyBillingWebhook(c.req.raw);
  const receipt = await dispatch(InvoiceAuditor, {
    id: event.invoiceId,
    message: {
      kind: 'signal',
      type: 'billing.invoice.flagged',
      body: event.summary,
    },
  });
  return c.json(receipt, 202);
});

export default app;
```

The webhook route belongs to your application. It decides which requests are valid and which agent instance receives the accepted message. Mounting and dispatching also compose: a support agent might be mounted for its chat UI and also receive webhook signals through `dispatch(...)`, and both deliver into the same instances. To observe a dispatch-only agent's conversations over HTTP, for example from an internal dashboard, add a mount behind admin-only middleware.

## Next steps

- [Calling Agents](/docs/guide/calling-agents/): call a mounted agent from a Node.js service or another Worker.
- [Agent SDK](/docs/sdk/overview/): the client that wraps an instance URL.
- [React](/docs/guide/react/): build a chat UI on a mounted agent.
- [Channels](/docs/guide/channels/): verified provider webhooks that deliver events into agents.
- [HTTP Protocol](/docs/reference/http-protocol/): the wire protocol of an instance URL.
- [Deploy](/docs/guide/deploy/): build `app.ts` and your agents into a deployable server.
