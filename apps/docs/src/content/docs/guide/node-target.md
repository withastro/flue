---
title: Node.js
description: Understand the Node.js-specific runtime behavior and APIs for Flue applications.
lastReviewedAt: 2026-07-21
---

The Node.js target builds your agents into a standard Node.js server. The built server runs anywhere Node runs: a local machine, a container, a VM, a CI runner, or a managed hosting service. Node is also the target where agents can work directly on the host filesystem and shell through `local()`.

This guide covers the built server, local development, state and durability, sandboxes, and environment configuration. For a deployment walkthrough, see [Deploy Agents on Node.js](/docs/ecosystem/deploy/node/). To run agents on a cron schedule, see [Schedules](/docs/guide/schedules/).

## The built server

[Deploy](/docs/guide/deploy/) explains how Vite builds your application, meaning the `app.ts` route map plus every scanned [`'use agent'` module](/docs/guide/building-agents/#use-agent-directive), into a self-starting server entry at `dist/server.mjs`. The server imports a non-listening `dist/app.mjs` chunk, which is what `vite preview` serves and what a custom host can import to embed the application in its own server:

```bash
vite build
node dist/server.mjs
```

The server handles HTTP for whatever `app.ts` mounts, agent dispatch, and live conversation streams. It listens on port `3000` by default. Set `PORT` to change it.

The build externalizes your application dependencies from the bundle. Deploy the built artifact alongside its `node_modules`, or package it inside a container that installs dependencies first.

## Local development

`vite dev` loads `app.ts` through Vite's module graph and serves it on Vite's own server (default port `5173`), with Vite's reload on edits, `--port`, and environment handling. Flue also:

- Watches for `'use agent'` changes, so adding or removing a marked module or an agent export updates the registered agent set without a manual restart.
- Restarts the dev server when `flue.config.*` changes.
- Loads your project's `.env` file set (`.env`, `.env.local`, `.env.<mode>`, `.env.<mode>.local`) into the application's environment, with shell-exported values taking precedence, so model-provider keys work without a shell export.
- Stores agent instances in SQLite files under `node_modules/.cache/flue/dev-storage` when the project has no `db.ts`, so history survives code reloads. The directory resets when the dev server cold-starts.
- Applies CORS defaults that allow credentialed requests from localhost origins, so a separately served SPA can talk to it. Deployed servers leave CORS to the application.

`vite preview` serves the built artifact. It imports `dist/app.mjs` directly, with no Vite transformation, so preview serves what `node dist/server.mjs` would serve, including production storage defaults and the real process environment. Run `vite build` first, since preview fails with that guidance when no artifact exists. Preview also applies the same localhost CORS defaults as `vite dev` (override them with Vite's `preview.cors`), and `node dist/server.mjs` has no CORS layer.

## State and durability

Without `db.ts`, the Node server keeps agent instances in process memory, and a restart loses them. With a durable storage in `db.ts`, instances survive restarts.

The server opens an instance's storage the first time the instance receives a request or a dispatched message, and closes it again after ten minutes with nothing to do: no request or event stream open, no running work, and no queued messages. The next request or dispatch reopens it. Direct prompts and `dispatch(...)` inputs for one instance share its storage, so a message that arrives while the agent is working waits for the current response, or joins it when sent with `whenBusy: 'steer'`.

Interrupted work resumes when the instance is opened again. After a restart, an instance continues its unfinished work on its next request or dispatch, and the server does nothing with storage at boot. During `vite dev`, a reload closes the old application's instances, and their work resumes when the reloaded application next opens them.

Each instance needs one owner process at a time. Flue does not coordinate between processes, so a shared backend supports replacing a process or host and does not make two processes serving the same instance safe. Multi-replica deployments must route each instance to one owner and avoid overlapping owners during replacement.

See [Database](/docs/guide/database/) for `db.ts` and the built-in storages. See [Durability](/docs/guide/durability/) for recovery behavior.

## `local()` sandbox

Node is the only target with the built-in `local()` sandbox factory. It gives an agent direct access to the host filesystem and shell, which suits development tools, CI tasks, coding agents, and self-hosted automation where the host environment already provides isolation.

```ts title="src/agents/repository-reviewer.ts"
'use agent';
import { useModel, useSandbox } from '@flue/runtime';
import { local } from '@flue/runtime/node';

const host = local();

export function RepositoryReviewer() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(host);
  return 'Review the repository in the working directory.';
}
```

`local()` uses `process.cwd()` as the working directory by default. Shell commands run as real processes through the host shell, and file operations read and write the real filesystem.

By default, only shell-essential environment variables reach the agent's shell, and API keys, tokens, and credentials are excluded. Pass specific values through `env` when a command needs them:

```ts
const host = local({ env: { GH_TOKEN: process.env.GH_TOKEN } });
```

Passing `env: { ...process.env }` exposes the full host environment to the model's shell. Do this only in trusted environments.

## Remote sandboxes

When agent work needs isolation per instance, a Linux toolchain, or a provider-managed environment, use a remote sandbox adapter instead of `local()`. Remote sandboxes run on external infrastructure and connect through the [Sandbox Adapter API](/docs/reference/sandbox-api/).

See the [Ecosystem](/docs/ecosystem/) catalog for available integrations, including [Daytona](/docs/ecosystem/sandboxes/daytona/), [E2B](/docs/ecosystem/sandboxes/e2b/), and [Modal](/docs/ecosystem/sandboxes/modal/).

## Environment and secrets

Local development loads your project's `.env` files automatically, with shell-exported values taking precedence:

- [`flue run`](/docs/cli/run/) loads the project-root `.env`. Use `--env <path>` to select one alternate file.
- `vite dev` loads Vite's standard file set from the project root: `.env`, `.env.local`, `.env.<mode>`, and `.env.<mode>.local`.

The built server reads only the environment supplied when it starts, because deployed environments own their configuration:

```bash
# Production
set -a; source .env; set +a
node dist/server.mjs
```

Use the environment variable name your provider expects, such as `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. Do not commit `.env` files.

## Reference

### `local(...)`

```ts
import { local } from '@flue/runtime/node';

function local(options?: LocalSandboxOptions): SandboxFactory;
```

Creates a sandbox factory that binds directly to the host filesystem and shell. Attach it in the agent function with `useSandbox(() => local(), [])`.

**`LocalSandboxOptions`:**

- `cwd` is the working directory. It defaults to `process.cwd()`.
- `env` adds environment variables on top of the default shell-essential allowlist. Set a key to `undefined` to remove a default. A per-command `env` on `exec()` layers on top of this.

The environment is read from `process.env` when the sandbox is created. Later changes to `process.env` are not reflected.

### Storages

```ts
import { jsonl, memory, sqlite } from '@flue/runtime/node';

function sqlite(directory: string): FlueStorage;
function jsonl(directory: string, options?: { fsync?: boolean }): FlueStorage;
function memory(): FlueStorage;
```

`sqlite()` keeps one SQLite file per instance under `directory`, `jsonl()` keeps one append-only JSONL directory per instance under `directory`, and `memory()` keeps instances in process memory. Default-export one from `db.ts`, or pass it to `start({ db })`. See [Database](/docs/guide/database/).
