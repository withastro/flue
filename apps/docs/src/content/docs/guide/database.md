---
title: Database
description: Configure where Flue stores agent instances on Node.js, from the in-memory default to SQLite and custom backends.
lastReviewedAt: 2026-07-21
---

A Flue database is the storage that holds your agent instances: their conversations, persistent state, and pending work. You choose it with a single file, `db.ts`, which default-exports a storage.

This guide covers what Flue stores, the `db.ts` entry module, the defaults, the built-in Node.js storages, and building a storage for another backend.

The database is a **Node.js** concern. On the Cloudflare target, every agent instance is a Durable Object with its own built-in SQLite storage, so there is nothing to configure, and a `db.ts` file is rejected at build time. See [Cloudflare](/docs/guide/cloudflare-target/) for how storage works there.

## What Flue stores

Each agent instance has its own [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) storage. One instance's storage holds everything durable about it:

- **Conversations.** The instance's root conversation, plus the child conversations its [subagents](/docs/guide/subagents/) and harness tools create. Each conversation is an append-only log of user messages, assistant output, tool calls and results, and compaction summaries.
- **Submissions.** Each message delivered to the instance is stored before the agent processes it, with its status and reply. Stored submissions are what let interrupted work resume after a restart.
- **Tasks.** The model requests and tool calls in progress, so a restart can continue them.
- **Documents.** Flue's own records for the instance, including [persistent state](/docs/guide/agent-hooks/#persisted-state) and its initial data.

Flue does not store sandbox files and installed dependencies (see [Sandboxes](/docs/guide/sandboxes/)), the side effects of external API calls, provider credentials, or your application's own data. Conversation storage and workspace storage are separate concerns. When a tool writes to your application's database, Flue stores only the tool call and the result it returned.

## The `db.ts` entry module

To choose a storage, create a `db.ts` file in your project's [source directory](/docs/guide/project-layout/#source-directory) and default-export it:

```ts title="src/db.ts"
import { sqlite } from '@flue/runtime/node';

export default sqlite('./data/agents');
```

Like `app.ts`, `db.ts` is found by convention. `vite dev`, `vite build`, and `flue run` all resolve it from the source root (`.flue/`, `src/`, or the project root). To place it elsewhere, set the `db` path in your config file. See [Configuration](/docs/reference/configuration/).

The module is ordinary TypeScript, so it can read paths and connection strings from the environment. Flue opens an instance's storage the first time that instance receives a request or a dispatched message, and closes it after the instance has sat idle for ten minutes.

Standalone scripts using [`start()`](/docs/guide/building-agents/#standalone-scripts) don't go through the build, so they don't pick up `db.ts`. Pass the storage directly with the `db` option instead.

## Defaults

Without a `db.ts`, a built server keeps instances in memory. Everything works within the process lifetime, and **a restart loses every instance**, including its conversations, pending work, and state. Use it in production only for disposable agents.

The development commands use a cache directory instead:

- `vite dev` stores instances in SQLite files under `node_modules/.cache/flue/dev-storage`. History survives code reloads and resets when the dev server cold-starts.
- `flue run` stores instances in SQLite files under `node_modules/.cache/flue/run` and never resets them, so `--id` continues conversations across invocations.

With a `db.ts`, all three commands use your storage, so development runs against the same storage as production.

## Built-in storages

`@flue/runtime/node` exports three storages that need no extra dependencies:

- `sqlite(directory)` keeps one SQLite file per instance, at `<directory>/<agent>/<id>.sqlite`, using Node's built-in `node:sqlite` module.
- `jsonl(directory, { fsync })` keeps one append-only directory of JSONL files per instance, at `<directory>/<agent>/<id>/`. Pass `fsync: true` to flush every write to disk.
- `memory()` keeps instances in memory for the life of the process.

```ts title="src/db.ts"
import { sqlite } from '@flue/runtime/node';

export default sqlite(process.env.FLUE_DATA_DIR ?? './data/agents');
```

The SQLite and JSONL storages create their directories as needed. Both cover a single-host deployment: instances survive process restarts and redeploys on the same machine, and they don't survive the loss of the host or its disk. Put the directory on a persistent volume when your host replaces machines on deploy.

## Other backends

To store instances in another backend, generate a storage with the database [blueprint](/docs/cli/add/), passing a link to the backend's documentation:

```sh
flue add database https://www.postgresql.org/docs/current/
```

The blueprint is a Markdown implementation guide that your coding agent applies. It builds a `db.ts` that implements Pi Durable's storage contract on your chosen backend, with your choice of driver, pooling, and credentials, and verifies it against Pi's storage conformance tests.

A storage is an object with two methods. `open(address)` returns the Pi `Storage` for one instance, given its agent name and id, creating it when absent. `exists(address)` reports whether an instance's storage exists without creating it:

```ts title="src/db.ts"
import type { FlueStorage } from '@flue/runtime';
import { openPostgresStorage, postgresStorageExists } from './shared/postgres-storage.ts';

export default {
  open: ({ agentName, id }) => openPostgresStorage(`${agentName}/${id}`),
  exists: ({ agentName, id }) => postgresStorageExists(`${agentName}/${id}`),
} satisfies FlueStorage;
```

Run `registerStorageConformance` from `@earendil-works/pi-durable/testing` against your implementation. It is the acceptance suite Pi's own storages pass.

## One process per instance

A storage keeps an instance's data. It does not coordinate between processes. Each agent instance must be served by one Node.js process at a time, because two processes with the same instance open would both write to it. A shared backend lets a replacement process continue an instance after the previous one stops, and it does not make active-active replicas safe. Route each instance id to a single owner process, or run a single process. See [Durability](/docs/guide/durability/) for how interrupted work resumes.

## Choosing a database

- **Local development** works with the defaults. Add `db.ts` only to develop against production storage.
- **A single-host Node.js deployment** fits `sqlite()` or `jsonl()` on a persistent disk.
- **State that must survive host loss** needs a storage on an external backend, built with `flue add database`, with each instance routed to one owner process.
- **A Cloudflare deployment** needs no configuration, since Durable Object SQLite is automatic.

## Next steps

- [Durability](/docs/guide/durability/): how interrupted work resumes, and the one-owner rule.
- [Data Persistence API](/docs/reference/data-persistence-api/): the `FlueStorage` contract.
- [Deploy Agents on Node.js](/docs/ecosystem/deploy/node/): provisioning storage alongside your server.
- [Project Layout](/docs/guide/project-layout/): where `db.ts` and the other entry modules live.
