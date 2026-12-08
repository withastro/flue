---
title: Data Persistence API
description: The FlueStorage contract, InstanceAddress, the built-in memory(), sqlite(), and jsonl() storages, and Pi's storage conformance suite.
lastReviewedAt: 2026-07-21
---

Every agent instance persists in one Pi Durable `Storage`: its conversations, entries, documents, submissions, and tasks. A `FlueStorage` opens the `Storage` of each instance by address. On Node, `db.ts` default-exports one, and [`start()`](/docs/reference/agent-api/#start) takes one as `db`. On Cloudflare, each instance's Durable Object SQLite storage is its Pi `Storage`, and a `db.ts` is a build error. For configuring a database in a project, see [Database](/docs/guide/database/).

`FlueStorage` and `InstanceAddress` are type exports of `@flue/runtime`, as is Pi's `Storage`. `memory()`, `sqlite()`, and `jsonl()` are exported from `@flue/runtime/node`.

## `FlueStorage`

```ts
import type { Storage } from '@flue/runtime';

interface FlueStorage {
  open(address: InstanceAddress): Storage | Promise<Storage>;
  exists(address: InstanceAddress): Promise<boolean>;
}
```

- `open(address)` — returns the instance's Pi `Storage`, creating it when absent. The runtime opens an instance on its first contact in the process, then keeps the storage until the instance closes: on `stop()`, at the end of a `flue run`, when a dev reload replaces the application, when the Pi Harness closes after a storage failure, or after ten minutes idle. An instance is idle while no request to it is in flight, no event stream watches it, and Pi has no live task or unsettled submission for it. The next contact opens it again, so `open()` returns a usable `Storage` for an address whose previous `Storage` was closed.
- `exists(address)` — whether the instance's storage exists, without creating it. The instance's read and abort routes, which every `FlueClient` uses (including the one `init()` returns), call it before opening an instance. An instance counts as existing only when its storage exists and records an admitted message.

One process owns an instance's storage while it is open. The runtime does not coordinate between processes; two processes opening the same storage at once is unsupported.

## `InstanceAddress`

```ts
interface InstanceAddress {
  agentName: string;
  id: string;
}
```

- `agentName` — the agent's [identity](/docs/reference/agent-api/#the-use-agent-directive).
- `id` — the instance id.

## `memory()`

```ts
function memory(): FlueStorage;
```

A Pi `MemoryStorage` per instance, kept in a map for the life of the `FlueStorage` value; closing an instance leaves its contents in place for the next open. Nothing survives the process. The default of `start()` and of a built Node server without `db.ts`.

## `sqlite()`

```ts
function sqlite(directory: string): FlueStorage;
```

One SQLite database file per instance at `<directory>/<agentName>/<id>.sqlite`, opened with Pi's Node SQLite storage (`@earendil-works/pi-durable/storage/sqlite/node`). `open()` creates the agent directory. `exists()` checks for the file.

## `jsonl()`

```ts
function jsonl(directory: string, options?: { fsync?: boolean }): FlueStorage;
```

One append-only JSONL directory per instance at `<directory>/<agentName>/<id>/`, opened with Pi's Node JSONL storage (`@earendil-works/pi-durable/storage/jsonl/node`). `open()` creates the directory. `exists()` checks for it.

- `fsync` — flush every affected file to disk before each commit's main record. Default `false`.

## Path segments

`sqlite()` and `jsonl()` encode `agentName` and `id` as single path segments with `encodeURIComponent`, then replace `.` with `%2E` and `*` with `%2A`. No id escapes `directory` or collides with another id.

## Custom storages

Any object implementing `FlueStorage` works. Its `open()` returns any implementation of Pi's `Storage` interface, such as a Pi storage over another database. Pi's conformance suite is the executable specification of that interface:

```ts
import { describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { registerStorageConformance } from '@earendil-works/pi-durable/testing';

registerStorageConformance({ describe, expect, it }, 'my storage', async (use) => {
  const storage = await openMyStorage();
  try {
    await use(storage);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
});
```

`registerStorageConformance(runner, name, withStorage)` registers the cases with a Vitest- or Jest-compatible runner. `withStorage` receives a callback and calls it with a fresh `Storage`.
