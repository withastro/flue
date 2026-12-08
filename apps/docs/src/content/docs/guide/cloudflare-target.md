---
title: Cloudflare
description: Understand the Cloudflare-specific runtime behavior and APIs for Flue applications.
lastReviewedAt: 2026-07-21
---

The Cloudflare target builds your agents into a Cloudflare Worker. Each agent becomes a Durable Object class, and each agent instance runs in its own Durable Object with its own SQLite storage, so instances persist, resume interrupted work, and can be addressed from anywhere in the Worker.

This guide covers the generated Durable Objects, `wrangler.jsonc` and migrations, local development, how agent work runs, the instance's SQLite database, service bindings, Workers AI, Cloudflare Sandbox, and the `cloudflare.ts` entrypoint. The build runs through Vite: `flue()` plus the official `@cloudflare/vite-plugin` in `vite.config.ts`, with `flue()` first. See [Deploy](/docs/guide/deploy/#deploy-on-cloudflare) for the plugin setup and [Deploy Agents on Cloudflare](/docs/ecosystem/deploy/cloudflare/) for a deployment walkthrough.

## Generated Durable Objects

Flue generates a Durable Object class and a binding for each agent found by the [`'use agent'` scan](/docs/guide/building-agents/#use-agent-directive), one per exported agent function, so a module with several agents produces several classes. Both names come from the agent's identity, meaning the exported function's name or its [`agentName` static](/docs/guide/building-agents/#use-agent-directive):

```txt
export function SupportChat() {…}   ->  FlueSupportChatAgent
                                        env.FLUE_SUPPORT_CHAT_AGENT
```

Camel-case boundaries split in the binding name, so `SupportChat` yields `FLUE_SUPPORT_CHAT_AGENT`, and a kebab-case `agentName` like `support-chat` generates the same pair. Cloudflare identifies the Durable Object by its class name in migrations, and your application code reaches the Durable Object namespace through the binding on `env`. Because both come from the identity, renaming the agent function changes its storage identity unless `agentName` pins it. Renaming the file changes nothing. See [Managing migrations](#managing-migrations).

Each Durable Object is named by the instance id and holds that instance's storage: its conversations, pending work, and state. The Cloudflare target does not use `db.ts`, and a source-root `db.ts` is rejected at build time.

Do not declare Flue's generated `FLUE_*` bindings in `wrangler.jsonc`. Declare migrations for generated classes, and declare bindings only for resources your application owns, such as your own Durable Objects, R2 buckets, Queues, Hyperdrive configs, Browser Rendering bindings, or Send Email bindings.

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

## `wrangler.jsonc`

Your project's `wrangler.jsonc` configures your Worker's name, compatibility settings, bindings, and Durable Object migrations. The Cloudflare Vite plugin reads it and calls `flueWorkerConfig()`, which adds the generated Worker entry (`main`), one Durable Object binding per agent, and the `nodejs_compat` compatibility flag. Flue never writes the file, and `compatibility_date` must be `2026-04-01` or later.

Cloudflare requires an explicit migration whenever a Worker adds, renames, or removes a Durable Object class, so your `wrangler.jsonc` must list every generated class in its migrations:

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "my-flue-worker",
  "compatibility_date": "2026-06-01",
  "migrations": [
    {
      "tag": "v1",
      "new_sqlite_classes": ["FlueSupportChatAgent"],
    },
  ],
}
```

### Managing migrations

Migration history stays in your hands, because it is an ordered, append-only record of your deployments. Adding an agent takes three changes: the exported agent function in a `'use agent'` module, the mount in `app.ts` (unless the agent is dispatch-only), and a new migration entry with a unique tag:

```jsonc
{
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["FlueSupportChatAgent"] },
    { "tag": "v2", "new_sqlite_classes": ["FlueTriageAgent"] },
  ],
}
```

Never rewrite or reorder deployed migration entries. Generated agent classes require Durable Object SQLite, so introduce them through `new_sqlite_classes`. Use Cloudflare's `renamed_classes` and `deleted_classes` migration fields when changing deployed class names or removing classes.

For example, when you remove an agent that was previously deployed, append a `deleted_classes` migration so Cloudflare knows the class is no longer exported. Without this entry, Wrangler fails because the migration history references a class the Worker no longer provides:

```jsonc
{
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["FlueSupportChatAgent", "FlueTriageAgent"] },
    { "tag": "v2", "deleted_classes": ["FlueTriageAgent"] },
  ],
}
```

Use `renamed_classes` when a deployed class changes its name, which for Flue agents means the agent's **identity** changed: the function was renamed, or its `agentName` was edited:

```jsonc
{
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["FlueSupportChatAgent"] },
    {
      "tag": "v2",
      "renamed_classes": [{ "from": "FlueSupportChatAgent", "to": "FlueSupportAssistantAgent" }],
    },
  ],
}
```

Renaming keeps the class's stored instances under the new name. Mounting an agent at a different URL in `app.ts` needs no migration, since the mount path is not part of the storage identity.

## Local development

`vite dev` runs your Worker in workerd through the Cloudflare plugin, with the same localhost CORS defaults as the Node target. Flue keeps the generated entry current: adding or removing a `'use agent'` file, or an agent export within one, regenerates it, and the Cloudflare plugin picks up the change. Editing an agent's body regenerates nothing. `vite preview` and deployment come from the Cloudflare plugin. See [Deploy Agents on Cloudflare](/docs/ecosystem/deploy/cloudflare/).

The plugin registers agents and mounts no routes. Your [`app.ts`](/docs/guide/routing/) remains the route map.

## Durable agent execution

The Worker runs `app.ts`, and every request for an agent instance, whether a mounted route, `dispatch(...)`, `init()`, or a channel delivery, is forwarded to the instance's Durable Object over HTTP. The Durable Object stores the message, answers the request, and runs the agent's work inside the object.

The client that sent a message doesn't own the work. If it disconnects after the message is stored, the work continues, and the client can read the reply or the conversation later.

The generated class is built on the Cloudflare Agents SDK, whose Pi Durable integration opens the instance's harness, resumes interrupted work when the object starts, and keeps a wake scheduled while work is pending. An instance evicted mid-response therefore resumes without waiting for a new request. Agent work is mostly waiting on I/O and stays well below the default 30-second CPU limit per invocation. Raise [`limits.cpu_ms`](https://developers.cloudflare.com/durable-objects/platform/limits/) in `wrangler.jsonc` if an agent computes heavily.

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

An agent that needs git, package installation, native binaries, or a real filesystem can run a Linux container on its own Durable Object. Declare a `containers` entry for the agent's generated class in `wrangler.jsonc`, then attach the container with `cloudflareSandbox()`. Each agent instance gets its own container:

```jsonc title="wrangler.jsonc (excerpt)"
{
  "containers": [
    {
      "class_name": "FlueAssistantAgent",
      "scheduling_policy": "durable_object",
      "images": { "sandbox": { "dockerfile": "./Dockerfile" } },
    },
  ],
}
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

// This class becomes a Worker export. Declare its binding and
// migration in wrangler.jsonc so Cloudflare knows about it.
export class SalesforceAuthCache extends DurableObject {
  async refreshIfNeeded() {
    return await this.ctx.storage.get('token');
  }
}
```

After exporting the class, declare its Durable Object binding and migration in `wrangler.jsonc`. Your agents can then reach it through `env.SALESFORCE_AUTH_CACHE`. A named export that collides with a generated agent class fails the build.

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

## Reference

### `getDurableObjectIdentity()`

```ts
import { getDurableObjectIdentity } from '@flue/runtime/cloudflare';

function getDurableObjectIdentity(): FlueDurableObjectIdentity;
```

Returns the identity of the agent's Durable Object. It is valid only inside an agent's Durable Object: its tools, hooks, extensions, and sandbox creation.

The returned `FlueDurableObjectIdentity` includes:

- `bindingName` is the binding name, such as `"FLUE_SUPPORT_CHAT_AGENT"`.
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

Returns the container of the agent instance's Durable Object, its `ctx.container`. Its `images` map holds the images of the class's `containers` entry, which [`cloudflareSandbox()`](/docs/reference/sandbox-api/#cloudflaresandbox) starts. It is valid in the same places as `getDurableObjectIdentity()`, including a `useSandbox()` function, and throws anywhere else or when the class has no `containers` entry.
