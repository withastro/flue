---
title: Cloudflare
description: Understand the Cloudflare-specific runtime behavior and APIs for Flue applications.
lastReviewedAt: 2026-07-21
---

The Cloudflare target builds your agents into a Cloudflare Worker. Each agent becomes a Durable Object class, and each agent instance runs in its own Durable Object with its own SQLite storage, so instances persist, resume interrupted work, and can be addressed from anywhere in the Worker.

This guide covers the generated Durable Objects, `cloudflare.config.ts`, renaming and removing agents, local development, how agent work runs, the instance's SQLite database, service bindings, Workers AI, Cloudflare Sandbox, and the `cloudflare.ts` entrypoint. The build runs through Vite: `flue()` plus the official `@cloudflare/vite-plugin` in `vite.config.ts`, with `flue()` first. See [Deploy](/docs/guide/deploy/#deploy-on-cloudflare) for the plugin setup and [Deploy Agents on Cloudflare](/docs/ecosystem/deploy/cloudflare/) for a deployment walkthrough.

## Generated Durable Objects

Flue generates a Durable Object class for each agent found by the [`'use agent'` scan](/docs/guide/building-agents/#use-agent-directive), one per exported agent function, so a module with several agents produces several classes. The class name comes from the agent's identity, meaning the exported function's name or its [`agentName` static](/docs/guide/building-agents/#use-agent-directive):

```txt
export function SupportChat() {…}   ->  FlueSupportChatAgent
```

A kebab-case `agentName` like `support-chat` generates the same class. Flue declares each class in the Worker's `exports`, and the generated Worker entry reaches the agent's Durable Object namespace there, so agents need no binding on `env`. Cloudflare identifies the Durable Object by its class name. Because the name comes from the identity, renaming the agent function changes its storage identity unless `agentName` pins it. Renaming the file changes nothing. See [Renaming and removing agents](#renaming-and-removing-agents).

Each Durable Object is named by the instance id and holds that instance's storage: its conversations, pending work, and state. The Cloudflare target does not use `db.ts`, and a source-root `db.ts` is rejected at build time.

Generated classes need no entry in `cloudflare.config.ts`. Declare bindings there only for resources your application owns, such as your own Durable Objects, R2 buckets, Queues, Hyperdrive configs, Browser Rendering bindings, or Send Email bindings.

### Placing instances

Cloudflare creates a Durable Object near the first request that reaches it, and the object stays there. To control where an agent's instances live, set the agent's `cloudflare` static:

```ts title="src/agents/support.ts"
'use agent';
import { useModel } from '@flue/runtime';

export function Support() {
  useModel('anthropic/claude-sonnet-4-6');
  return 'Help the customer.';
}
Support.cloudflare = { locationHint: 'apac' };
```

`locationHint` is Cloudflare's own [location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint) (`'wnam'`, `'enam'`, `'weur'`, `'eeur'`, `'apac'`, `'oc'`, ...): it asks Cloudflare to create a new instance's object in that region. Every path that reaches an instance, including mounted routes, `dispatch()`, `init()`, and `cloudflare.ts` handlers, addresses its Durable Object with the hint, so the first contact places it regardless of which path it came through. The hint is best-effort and read only when the object is created, so changing it leaves existing instances where they are.

## `cloudflare.config.ts`

Your project's `cloudflare.config.ts` configures your Worker's name, compatibility settings, bindings, triggers, and exports. It sits at the project root, and the Cloudflare target requires it. The Cloudflare Vite plugin loads it and passes it through `flueWorkerConfig()`, which adds the generated Worker entry, one SQLite-backed Durable Object export per agent, and the `nodejs_compat` compatibility flag. Flue never writes the file, the file imports nothing from Flue, and `compatibilityDate` must be `2026-04-01` or later:

```ts title="cloudflare.config.ts"
import { defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
  },
});
```

Adding an agent needs no change to this file. An `exports` entry you write for a generated class replaces Flue's, which is how a [container](#cloudflare-sandbox) attaches to an agent's Durable Object. It must stay a live SQLite-backed Durable Object: `exports.durableObject({ storage: 'sqlite', ... })`.

### Renaming and removing agents

Cloudflare keeps the storage of every Durable Object class the Worker has deployed. When a deployed agent's class leaves the Worker, because the agent's identity changed or the agent was removed, `cf deploy` fails with an `orphaned_provisioned_namespace` error for the old class. Nothing is deleted, and the previous version keeps serving.

Resolve it with an `exports` entry under the old class name. For a rename, which for Flue agents means the function was renamed or its `agentName` was edited, declare the old class `renamed` to the new one. The stored instances move to the new class:

```ts title="cloudflare.config.ts"
import { defineConfig, exports } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    exports: {
      FlueSupportChatAgent: exports.durableObject({
        state: 'renamed',
        renamedTo: 'FlueSupportAssistantAgent',
      }),
    },
  },
});
```

For a removed agent whose stored instances you no longer need, declare the old class `deleted`:

```ts
exports: {
  FlueTriageAgent: exports.durableObject({ state: 'deleted' }),
},
```

> **Warning:** The deploy error suggests a `deleted` entry. A `deleted` entry destroys every instance stored in the class, and there is no undo. For a rename, use `renamed`.

After the deploy that applies the entry, later deploys report it as a stale tombstone, and you can remove it from `exports`. Flue rejects a `renamed` or `deleted` entry for a class whose agent still exists. Mounting an agent at a different URL in `app.ts` needs none of this, since the mount path is not part of the storage identity.

## Local development

`vite dev` runs your Worker in workerd through the Cloudflare plugin, with the same localhost CORS defaults as the Node target. Flue keeps the generated entry current: adding or removing a `'use agent'` file, or an agent export within one, regenerates it, and the Cloudflare plugin picks up the change. Editing an agent's body regenerates nothing. `vite preview` comes from the Cloudflare plugin, and `cf deploy` builds and deploys the Worker. See [Deploy Agents on Cloudflare](/docs/ecosystem/deploy/cloudflare/).

The plugin registers agents and mounts no routes. Your [`app.ts`](/docs/guide/routing/) remains the route map.

## Durable agent execution

The Worker runs `app.ts`, and every request for an agent instance, whether a mounted route, `dispatch(...)`, `init()`, or a channel delivery, is forwarded to the instance's Durable Object over HTTP. The Durable Object stores the message, answers the request, and runs the agent's work inside the object.

The client that sent a message doesn't own the work. If it disconnects after the message is stored, the work continues, and the client can read the reply or the conversation later.

The generated class is built on the Cloudflare Agents SDK, whose Pi Durable integration opens the instance's harness, resumes interrupted work when the object starts, and keeps a wake scheduled while work is pending. An instance evicted mid-response therefore resumes without waiting for a new request. Agent work is mostly waiting on I/O and stays well below the default 30-second CPU limit per invocation. Raise the [CPU limit](https://developers.cloudflare.com/durable-objects/platform/limits/) with `limits.cpuMs` in `cloudflare.config.ts` if an agent computes heavily.

For the full recovery model, see [Durability](/docs/guide/durability/).

## The instance's SQLite database

Each agent instance's Durable Object has its own SQLite database, and [`getDurableObjectSql()`](#getdurableobjectsql) returns it inside the agent's tools, hooks, and extensions. A tool can keep its own tables there, next to the instance's conversations:

```ts
'use agent';
import { defineTool, useModel, useTool } from '@flue/runtime';
import { getDurableObjectSql } from '@flue/runtime/cloudflare';
import * as v from 'valibot';

const rememberNote = defineTool({
  name: 'remember_note',
  description: 'Save a note and return every note saved so far.',
  input: v.object({ text: v.string() }),
  async run({ data }) {
    const sql = getDurableObjectSql();
    sql.exec('CREATE TABLE IF NOT EXISTS app_notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL)');
    sql.exec('INSERT INTO app_notes (text) VALUES (?)', data.text);
    const notes = sql.exec<{ text: string }>('SELECT text FROM app_notes ORDER BY id').toArray();
    return notes.map((note) => note.text).join('\n');
  },
});

export function NoteTaker() {
  useModel('anthropic/claude-haiku-4-5');
  useTool(rememberNote);
  return 'Save what the user asks you to remember.';
}
```

The database belongs to one agent instance, so its rows live and die with that instance. Some table prefixes are reserved:

- `pi_` holds Pi Durable's tables: the instance's conversations, submissions, and documents.
- `cf_` belongs to the Cloudflare Agents SDK.
- `_cf_` belongs to Durable Objects.

Writing to a reserved table can corrupt the instance. Give your tables a prefix of their own.

Worker bindings come from `import { env } from 'cloudflare:workers'`, which works anywhere in the Worker.

## Calling a private agent over a service binding

A Flue Worker deployed without a public route can still be reached from another Worker through a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/). The Flue Agent SDK client sends every request through its `fetch` option, so point that option at the binding instead of the network:

```ts
import { createFlueClient } from '@flue/sdk';

type Env = { AGENT_APP: Fetcher };

export default {
  async fetch(request: Request, env: Env) {
    const ticket = createFlueClient({
      // The host is never dialed; only the pathname and query select a route.
      // The URL must be absolute, so any placeholder origin works. The path is
      // wherever the agent app's app.ts mounts the agent, plus the instance id.
      url: 'https://agent.internal/agents/support/ticket-42',
      fetch: (input, init) => env.AGENT_APP.fetch(new Request(input, init)),
    });

    const receipt = await ticket.dispatch('Summarize this ticket.');
    return Response.json(receipt);
  },
};
```

The binding carries the same HTTP requests the public routes use, so every client operation works over it, including `dispatch()`, `read()`, `abort()`, `view()`, and the `watch()` stream.

## Workers AI and AI Gateway

[Workers AI](https://developers.cloudflare.com/workers-ai/) runs AI models on Cloudflare's infrastructure without API keys or external provider accounts. Flue connects to Workers AI on the Cloudflare target, so a Workers AI model needs only its model name. With a [`providers` list](/docs/reference/provider-api/), include `'cloudflare'` to keep it:

```ts
export function Assistant() {
  useModel('cloudflare/@cf/moonshotai/kimi-k2.6');
  return 'Help the user with their question.';
}
```

Authorization and billing follow the Worker account, including the [Workers AI free tier](https://developers.cloudflare.com/workers-ai/platform/pricing/).

Flue routes all `cloudflare/...` models through [AI Gateway](https://developers.cloudflare.com/ai-gateway/) by default, which provides caching, request logging, rate limiting, and budget controls in the Cloudflare dashboard.

To customize the gateway or target a named gateway, register the `cloudflare` provider yourself in `app.ts`. See [Cloudflare Workers AI](/docs/guide/models/#cloudflare-workers-ai-cloudflare-only) for examples.

## Cloudflare Sandbox

An agent that needs git, package installation, native binaries, or a real filesystem can run a Linux container on its own Durable Object. Define the container in `cloudflare.config.ts`, attach it to the agent's generated class with an `exports` entry, then start it with `cloudflareSandbox()`. Each agent instance gets its own container:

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

```ts
'use agent';
import { useModel, useSandbox } from '@flue/runtime';
import { cloudflareSandbox, getDurableObjectContainer } from '@flue/runtime/cloudflare';

export function Assistant() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(
    () =>
      cloudflareSandbox({
        image: getDurableObjectContainer().images.sandbox,
        enableInternet: true,
        inactivityTimeoutMs: 10 * 60 * 1000,
        cwd: '/workspace',
      }),
    [],
  );
  return 'Work in the repository checked out in /workspace.';
}
```

The options are those of Cloudflare's `ctx.container.start()`, plus `inactivityTimeoutMs` and `cwd`. See [Cloudflare Sandbox](/docs/ecosystem/sandboxes/cloudflare/) for images, lifetime, and network access.

## The `cloudflare.ts` entrypoint

Your project may include a source-root `cloudflare.ts` file for Worker-level Cloudflare code that is separate from agent modules.

Any **named export** from this file becomes a top-level Worker export. This is how you add your own Durable Objects, Workflows, and other classes to the same Worker. For example, a cache Durable Object that your agents can reach through `env`:

```ts title="src/cloudflare.ts"
import { DurableObject } from 'cloudflare:workers';

// This class becomes a Worker export. Declare it in the exports of
// cloudflare.config.ts so Cloudflare creates its namespace.
export class SalesforceAuthCache extends DurableObject {
  async refreshIfNeeded() {
    return await this.ctx.storage.get('token');
  }
}
```

After exporting the class, declare it in the Worker's `exports`, plus a binding if your code reaches it through `env`:

```ts title="cloudflare.config.ts"
import { bindings, defineConfig, exports } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    env: {
      SALESFORCE_AUTH_CACHE: bindings.durableObject({
        worker: 'my-flue-worker',
        exportName: 'SalesforceAuthCache',
      }),
    },
    exports: {
      SalesforceAuthCache: exports.durableObject({ storage: 'sqlite' }),
    },
  },
});
```

Your agents can then reach it through `env.SALESFORCE_AUTH_CACHE`. A Durable Object class exported from `cloudflare.ts` without an `exports` entry fails when the Worker starts, because Cloudflare would deploy it with no namespace. A named export that collides with a generated agent class fails the build.

The **default export** may contribute non-HTTP Worker handlers. For example, a `scheduled` handler that runs on a cron trigger:

```ts title="src/cloudflare.ts"
export default {
  async scheduled(_controller, env) {
    await env.SALESFORCE_AUTH_CACHE.getByName('default').refreshIfNeeded();
  },
};
```

Use `app.ts` for custom HTTP routes and middleware. `cloudflare.ts` must not define a default `fetch` handler, because HTTP composition stays in `app.ts`.

Use `cloudflare.ts` for Worker-level events such as inbound email, queues, or cron handlers. To deliver input to an agent from one of these handlers, import the agent function and call `dispatch(Agent, { id, message })`, which needs no mount and bypasses HTTP middleware. See [Schedules](/docs/guide/schedules/) for a Cron Trigger example.

The generated agent Durable Object classes can't be extended or wrapped. Code that needs its own Durable Object lifecycle belongs in a class you export from `cloudflare.ts`.

### Trace agent runs

The generated agent classes run on the Cloudflare Agents SDK's `PiHarness`, which can trace Pi's runs as OpenTelemetry GenAI spans: an `invoke_agent` span for each run, with a `chat` span for each model request and an `execute_tool` span for each tool call. The SDK marks this tracing as experimental. To turn it on, export `piHarness` from `cloudflare.ts` with the SDK's `tracing` option:

```ts title="src/cloudflare.ts"
import { env } from 'cloudflare:workers';

export const piHarness = {
  tracing: { exporter: env.OTLP },
};
```

`env.OTLP` is an OTLP binding, declared in `cloudflare.config.ts`:

```ts title="cloudflare.config.ts"
import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    // ...
    env: { OTLP: bindings.otlp() },
  },
});
```

The OTLP binding has no local simulator, so `vite dev` sends no traces unless you declare it with `bindings.otlp({ dev: { remote: true } })` or use another exporter locally.

Flue passes `piHarness.tracing` unchanged to the `PiHarness` of every agent class in the Worker, and opens Pi through the harness's `instrument()`, which adds tracing to Pi's options. Spans name each agent by its identity, the exported function's name or its `agentName` static, as in `invoke_agent TriageAgent`. Flue doesn't check or default the tracing options: the options, their defaults, and what the spans record are the Agents SDK's, and may change with it. `exporter` is required: an OTLP binding of your Worker (`env.OTLP` above), or anything with its `ingest()`. Spans record content by default: model input and output messages, system instructions, tool definitions, tool call arguments and results, and error text. To leave it out, add `content: false` to `tracing` (`{ exporter: env.OTLP, content: false }`), and turn single kinds back on, such as `messages: true`, if you want them. Without a `piHarness` export, nothing is traced.

Flue doesn't type-check the `piHarness` export. To have TypeScript check it against the SDK, add `agents` as a dependency of your app, in the range `@flue/vite` uses (`^0.37.1`), then `import type { PiHarnessTracing } from 'agents/harness/pi'` and end the export with `satisfies { tracing: PiHarnessTracing }`.

For every option, see "Trace runs" in `docs/harnesses/pi.md` and "Pi tracing" in `docs/observability.md`, both shipped in the [`agents`](https://www.npmjs.com/package/agents) package (0.37 or later).

## Reference

### `getDurableObjectIdentity()`

```ts
import { getDurableObjectIdentity } from '@flue/runtime/cloudflare';

function getDurableObjectIdentity(): FlueDurableObjectIdentity;
```

Returns the identity of the agent's Durable Object. It is valid only inside an agent's Durable Object: its tools, hooks, extensions, and sandbox creation.

The returned `FlueDurableObjectIdentity` includes:

- `className` is the generated class name, such as `"FlueSupportChatAgent"`.
- `name` is the instance id the Durable Object was addressed by.
- `id` is the Durable Object ID as a string.

It throws when called outside a generated Durable Object context.

### `getDurableObjectSql()`

```ts
import { getDurableObjectSql } from '@flue/runtime/cloudflare';

function getDurableObjectSql(): SqlStorage;
```

Returns the SQLite database of the agent instance's Durable Object, its `ctx.storage.sql`. It is valid in the same places as `getDurableObjectIdentity()`, and throws anywhere else, including Worker-scope code in `app.ts` and `cloudflare.ts`.

Table names starting with `pi_`, `cf_`, or `_cf_` are reserved for Pi Durable, the Cloudflare Agents SDK, and Durable Objects. See [The instance's SQLite database](#the-instances-sqlite-database).

### `getDurableObjectContainer()`

```ts
import { getDurableObjectContainer } from '@flue/runtime/cloudflare';

function getDurableObjectContainer(): Container;
```

Returns the container of the agent instance's Durable Object, its `ctx.container`. Its `images` map holds the images of the container attached to the class's `exports` entry, which [`cloudflareSandbox()`](/docs/reference/sandbox-api/#cloudflaresandbox) starts. It is valid in the same places as `getDurableObjectIdentity()`, including a `useSandbox()` function, and throws anywhere else or when the class has no container.
