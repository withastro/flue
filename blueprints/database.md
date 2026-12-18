---
{ "kind": "database", "version": 3, "root": true }
---

# Generic Database (Flue Storage)

## Goal

You are an AI coding agent being asked to build a Flue **database** integration
for a backend that Flue does not ship a storage for. The deliverable is one
file in the user's project, `db.ts`, that default-exports a `FlueStorage`.

A `FlueStorage` opens one Pi Durable `Storage` per agent instance. Pi's
`Storage` holds every durable fact about an instance — conversations, entries,
tasks, submissions, and documents — and is the only durable unit Flue has.
Flue adds nothing on top: a database integration is a Pi storage keyed by
instance address. It is **not** a place for application business data.

Before writing anything, check whether a built-in storage already fits.
`@flue/runtime/node` exports `memory()`, `sqlite(directory)` (one
`node:sqlite` file per instance), and `jsonl(directory)` (one append-only
directory per instance). A project that can use one of those needs no `db.ts`.

## Starting point

The user invoked `flue add database <url>` or `flue update database <url>` with
this argument as their starting point for the backend's documentation:

`{{URL}}`

It's user-provided and was passed through verbatim — it might be the docs
root, a driver reference, a GitHub repo, a marketing page, or something less
useful. Treat it as a hint, not a verified docs link, and use your judgment on
where to go from there to collect the information you need.

For an update, inspect the user's current `db.ts` before editing. Compare it
with this refreshed complete guide, the backend's current primary sources, and
the current Flue contract. Infer which changes are relevant, apply only those
changes, preserve project-specific customizations, and update the primary
file's `flue-blueprint` marker only after the storage conforms. A URL blueprint
has no backend-specific historical diff; do not assume the CLI compared or
modified the implementation.

## The contract

`db.ts` default-exports this interface, exported as a type from `@flue/runtime`:

```ts
import type { Storage } from '@earendil-works/pi-durable';

/** One agent instance's address. */
interface InstanceAddress {
	agentName: string;
	id: string;
}

interface FlueStorage {
	/** Open (creating when absent) the instance's storage. One process owns it until it closes. */
	open(address: InstanceAddress): Storage | Promise<Storage>;
	/** Whether the instance's storage exists, without creating it. */
	exists(address: InstanceAddress): Promise<boolean>;
}
```

- `open()` is called when an instance is first contacted in a process and
  returns a `Storage` that holds only that instance. The runtime closes it once
  the instance has sat idle and calls `open()` again at the next contact, so
  each call returns a usable `Storage`. Two instances never share one `Storage`.
- `exists()` answers without creating anything; the runtime uses it to decide
  between creating and continuing an instance.
- `agentName` and `id` are arbitrary strings. Escape them before they become
  a file name, database name, table prefix, or key segment (the built-ins
  percent-encode them).
- A Node-target concern only. The Cloudflare target gives every instance its
  own Durable Object SQLite and rejects a `db.ts` at build time.

Pi's `Storage` is the interface in `@earendil-works/pi-durable` (`Storage` in
its `types.ts`): `commit`, the optional `publishing`, `mintId`,
`conversation`, `scanConversations`, `entry`, `findLatestHeadMarker`,
`scanEntries`, `task`, `scanTasks`, `submission`, `scanSubmissions`,
`submissionByRequest`, `findDocument`, `document`, `scanDocuments`, and
`close`. Read it, with its doc comments, from the installed package before
writing code.

## Two ways to build it

### A. The backend speaks SQLite

For a SQLite-dialect backend — libSQL/Turso, a hosted SQLite service, a
different Node SQLite driver, an HTTP SQL API over SQLite — do **not** write a
`Storage`. Pi ships `SqliteStorage` (`@earendil-works/pi-durable/storage/sqlite`),
which owns the schema, migrations, and every query, over a small async
database facade you implement for the driver:

```ts
interface SqliteExecutor {
	exec(sql: string): Promise<void>; // SQL text, no bindings, may hold several statements
	run(sql: string, ...params: SqliteValue[]): Promise<void>;
	runCounted(sql: string, ...params: SqliteValue[]): Promise<number>; // rows changed, as SQLite's changes() counts them
	get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined>;
	all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]>;
}

interface SqliteDatabase extends SqliteExecutor {
	transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T>;
	close(): Promise<void>;
}

type SqliteValue = null | number | bigint | string | Uint8Array;
```

The facade types come from `@earendil-works/chord/sqlite` (re-exported by
`@earendil-works/pi-durable/storage/sqlite`). Then
`SqliteStorage.open(db, { prefix? })` returns the `Storage`. The facade's
rules, from Chord's `sqlite/database.ts`:

- `transaction()` passes the callback a handle; all work inside the
  transaction goes through that handle, which is invalid once the callback
  settles. Queue every other operation and other transactions until it
  finishes (`BEGIN IMMEDIATE` … `COMMIT`).
- When the callback rejects, roll back and reject with the same error. If
  rollback itself fails, reject with a different error (an `AggregateError`)
  so callers cannot mistake the callback error for a guaranteed rollback.
- `runCounted()` runs one statement like `run()` and resolves with the rows
  it inserted, updated, or deleted, as SQLite's `changes()` counts them. Take
  the count from the driver's statement result when it has one; otherwise
  read `SELECT changes()` right after the statement, on the same connection
  or transaction handle.
- Return `BLOB` columns as `Uint8Array` and integers as numbers or bigints the
  driver produces; `SqliteStorage` handles both.

Chord's own facades are the worked examples: `sqlite/node` (`NodeSqliteDatabase`
over `node:sqlite`, with the serial operation queue) and `sqlite/cloudflare`
(`DurableObjectSqliteDatabase`). Read them in
`node_modules/@earendil-works/chord/` and copy their structure.

Give each instance its own database (file, remote database name, or
connection) derived from the escaped address. Use the `prefix` option only
when the backend cannot multiplex databases; the prefix must be a valid SQLite
identifier that does not start with `sqlite_`, so derive it from the address
with a deterministic sanitizer, never by interpolating the raw strings.

### B. Anything else

For PostgreSQL, MySQL, MongoDB, Redis, a key-value service, or an HTTP data
API, implement Pi's `Storage` directly. Model the semantics on `MemoryStorage`
(`storage/memory.ts`, the reference implementation) and the record layout on
`SqliteStorage` (`storage/sqlite/storage.ts` and `schema.ts`). The invariants
that matter most:

- `commit(batches, receive, context)` stores a group of commits in one call.
  Each batch is one atomic commit with its own seq, checked against the state
  the batches before it left. The first batch Pi's own checks refuse is not
  stored, nor anything after it; the call resolves the tagged `CommitResult`:
  `{ kind: 'stored', stored }` when every batch was stored, or
  `{ kind: 'refused', stored, refused }` with the count of batches before the
  refused one. Any other failure (a driver or I/O error, a
  failed transaction commit) rejects the whole call and stores nothing.
  `receive(index, seq)` is called once per stored batch, in order, once they
  are durable. Once the call resolves, later reads through this storage
  observe it. Use the backend's real transaction or conditional-write
  primitive, not application memory; storing the whole call in one
  transaction is the simplest correct shape. `MemoryStorage` and
  `SqliteStorage` show the batch loop.
- `mintId()` returns ids greater than every id minted since the storage was
  opened and every id stored, including across reopen. Scans order by id,
  and Pi's harness relies on it.
- Every `scan*` honors `query.order`, `limit`, and the returned cursor.
- Task kinds, request ids, and document kinds and keys arrive as plain,
  well-formed text without NUL. Store and compare them as plain text.
- `close()` releases backend resources; every later call rejects.

If the backend cannot express one of these safely, say so instead of shipping
a lossy version.

## Verify with Pi's conformance suite

Every storage, whichever route you took, must pass Pi's storage conformance
cases before it is wired in. Add a Vitest file (next to the project's other
tests, or under `test/` if it has none):

```ts
import { registerStorageConformance } from '@earendil-works/pi-durable/testing';
import { describe, expect, it } from 'vitest';
import storage from '../src/db.ts';

registerStorageConformance({ describe, expect, it }, '<Backend> storage', async (use) => {
	const instance = await storage.open({ agentName: 'Conformance', id: crypto.randomUUID() });
	try {
		await use(instance);
	} finally {
		await instance.close(BACKGROUND_CONTEXT);
	}
});
```

(`BACKGROUND_CONTEXT` comes from `@earendil-works/chord/context`; add
`@earendil-works/chord` as a dev dependency at the version
`@earendil-works/pi-durable` depends on.) Run
it against the real backend — a local container or a development database the
user points you at, never production. Pi's own `test/sqlite-storage.test.ts`
also registers the suite over a storage that closes and reopens its database
between calls; do the same when persistence across reopen is part of what
you built.

## Flue-specific conventions

- **File location.** Select the first existing source directory in this
  order: `<root>/.flue/`, `<root>/src/`, then `<root>/`, and write `db.ts`
  there. Its first generated line must be
  `// flue-blueprint: database/<provider>@3`, replacing `<provider>` with the
  selected provider slug. Flue discovers the file at build time and passes the
  default export to the generated Node server. Ask the user if their layout is
  unusual.
- **Dependencies.** `db.ts` imports from `@earendil-works/pi-durable`, which
  the project must list itself: add it at the exact version `@flue/runtime`
  resolves (read `node_modules/@flue/runtime/package.json`; currently `1.10.0`),
  plus the backend's driver. Import only from `@flue/runtime` and the
  published `@earendil-works/pi-durable` subpaths; never from
  `@flue/runtime/internal`.
- **Schema setup.** `SqliteStorage.open()` applies Pi's migrations itself. A
  hand-written `Storage` creates its own tables, collections, or indexes
  idempotently the first time `open()` runs against a backend, and records a
  schema version so a database written by a newer layout refuses to open
  rather than corrupting state.
- **Credentials.** Never invent connection strings or secrets. Read them from
  the environment (commonly `DATABASE_URL`) and let the project's conventions
  (`AGENTS.md`, an existing `.env`, a secret manager, CI vars) decide where
  they live; ask only if nothing in the project gives a clear signal. For
  local dev, `flue run` loads the project's `.env` by default and `--env
  <file>` selects an alternate `.env`-format file; `vite dev` and the built
  server read the shell environment.

## Wrapping up

- Typecheck the project (`npx tsc --noEmit` is safe). Fix anything you broke.
- Run the conformance test against the real backend and make it pass.
- Build the project (`vite build`) for its Node target so `db.ts` is
  discovered and wired into the generated server.
- Tell the user what to run next: the deps you added, the env vars the
  storage reads, and how to point it at a real database.

## Hard rules

- Never invent connection strings, credentials, or secrets.
- One Pi `Storage` per agent instance; never share one between instances.
- Don't store the application's business data in the storage — it holds Flue
  runtime state only.
- Don't modify files outside the `db.ts` path and the test file you've chosen
  unless the user agreed (e.g. `package.json` to add a dependency).
- Don't import from `@flue/runtime/internal` or any unpublished path.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.

### Version 2 — 2026-11-18

Pi Durable 1.5 changed both storage contracts. A SQLite facade adds
`runCounted()`, which `SqliteStorage` uses to check its writes. A hand-written
`Storage` replaces `commit(writes, adopt, context)` with the group commit
`commit(batches, receive, context)`, which stores several commits in one call
and resolves with a `CommitResult`. Tests that seeded a storage by calling
`commit()` directly call `commitWrites(storage, writes, context)` from
`@earendil-works/pi-durable/testing` instead. Upgrade `@earendil-works/pi-durable`
to the version `@flue/runtime` resolves.

A SQLite facade (route A):

```diff
--- a/src/db.ts
+++ b/src/db.ts
@@
-// flue-blueprint: database/<provider>@1
+// flue-blueprint: database/<provider>@2
@@
 class DriverExecutor implements SqliteExecutor {
 	async run(sql: string, ...params: SqliteValue[]): Promise<void> {
 		await this.driver.execute(sql, params);
 	}
+
+	async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
+		const result = await this.driver.execute(sql, params);
+		return result.rowsAffected;
+	}
```

A hand-written `Storage` (route B):

```diff
--- a/src/db.ts
+++ b/src/db.ts
@@
-// flue-blueprint: database/<provider>@1
+// flue-blueprint: database/<provider>@2
@@
-	async commit(writes, adopt, context) {
-		const seq = await this.transaction((tx) => {
-			check(tx, writes); // throws when Pi's rules refuse the commit
-			return apply(tx, writes);
-		});
-		adopt(seq);
-		return seq;
-	}
+	async commit(batches, receive, context) {
+		let refused: { error: unknown } | undefined;
+		const seqs = await this.transaction((tx) => {
+			const stored: Seq[] = [];
+			for (const writes of batches) {
+				try {
+					check(tx, writes); // only Pi's own checks; reads the earlier batches' writes
+				} catch (error) {
+					refused = { error };
+					break; // keep the batches before it
+				}
+				stored.push(apply(tx, writes)); // a throw rejects the call and rolls all of it back
+			}
+			return stored;
+		});
+		seqs.forEach((seq, index) => receive(index, seq));
+		return refused === undefined
+			? { stored: seqs.length }
+			: { stored: seqs.length, refused: refused.error };
+	}
```

### Version 3 — 2026-12-07

Pi Durable 1.6 tagged `CommitResult`, the value a hand-written `Storage`'s
`commit()` resolves with. A SQLite facade (route A) needs no code change:
`SqliteStorage` migrates its own tables (schema version 3 stores task kinds,
request ids, and document kinds and keys as plain text instead of JSON string
literals, so hand-written queries against the database say
`kind = 'pi.tool'`). Upgrade `@earendil-works/pi-durable` to the version
`@flue/runtime` resolves.

A hand-written `Storage` (route B):

```diff
--- a/src/db.ts
+++ b/src/db.ts
@@
-// flue-blueprint: database/<provider>@2
+// flue-blueprint: database/<provider>@3
@@
 		seqs.forEach((seq, index) => receive(index, seq));
 		return refused === undefined
-			? { stored: seqs.length }
-			: { stored: seqs.length, refused: refused.error };
+			? { kind: 'stored', stored: seqs.length }
+			: { kind: 'refused', stored: seqs.length, refused: refused.error };
 	}
```
