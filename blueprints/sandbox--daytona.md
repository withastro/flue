---
{
  "kind": "sandbox",
  "version": 4,
  "website": "https://daytona.io",
  "aliases": ["@daytona/sdk"]
}
---

# Add a Flue Sandbox Adapter: Daytona

You are an AI coding agent installing the Daytona sandbox adapter for a
Flue project. Follow these instructions exactly. Confirm with the user only
when something is genuinely ambiguous (e.g. an unusual project layout).

## What this adapter does

Wraps an already-initialized Daytona v2 sandbox (created with the user's own
`@daytona/sdk` 2.x client through `client.v2`) into Flue's `SandboxFactory`
interface. The user owns the Daytona client lifecycle; this adapter just
adapts the sandbox.

This adapter targets `@daytona/sdk` 2.20 or later and the Daytona v2 platform
(`daytona.v2`). It does not support the 0.x SDK or the `daytona.v0`
namespace: their sandbox, process, and filesystem APIs are different.

## Where to write the file

Select the first existing source directory: `<root>/.flue/`, then `<root>/src/`,
then `<root>/`. Write the adapter to `<source-dir>/sandboxes/daytona.ts`.

If neither feels right (uncommon layout, multiple workspaces, etc.), ask the
user before writing.

Create any missing parent directories.

## File contents

Write this file verbatim. Do not "improve" it — it conforms to the published
`SandboxDriver` contract.

```ts
// flue-blueprint: sandbox/daytona@4
/**
 * Daytona adapter for Flue.
 *
 * Wraps an already-initialized Daytona v2 sandbox into Flue's SandboxFactory
 * interface. The user creates and configures the sandbox using the Daytona
 * SDK directly — Flue just adapts it.
 *
 * @example
 * ```typescript
 * 'use agent';
 * import { Daytona } from '@daytona/sdk';
 * import { useModel, useSandbox } from '@flue/runtime';
 * import { daytona } from './sandboxes/daytona';
 *
 * export function Assistant() {
 *   useModel('anthropic/claude-sonnet-4-6');
 *   useSandbox(() => ({
 *     // With `[]` deps, the factory is created once per agent instance, so
 *     // the Daytona sandbox is created on first use, not on every render.
 *     async createSandbox(options) {
 *       const client = new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
 *       // Daytona gives up on a create it cannot place within two minutes.
 *       // Its default lifetime deletes a sandbox about five minutes after it
 *       // starts, busy or not: pause it when idle and delete it after a day.
 *       const sandbox = await client.v2.create({
 *         createTimeoutSeconds: 120,
 *         waitSeconds: 130,
 *         persistent: true,
 *         lifecyclePolicy: {
 *           idleExpirySeconds: 900,
 *           onIdleTimeout: 'pause',
 *           wakeOnRequest: true,
 *           timeoutSeconds: 86_400,
 *           onTimeout: 'delete',
 *         },
 *       });
 *       try {
 *         if (sandbox.state !== 'started') await sandbox.wait();
 *         return await daytona(sandbox).createSandbox(options);
 *       } catch (error) {
 *         // A failed attempt leaves nothing queued or running.
 *         await sandbox.delete().catch(() => {});
 *         throw error;
 *       }
 *     },
 *   }), []);
 *   return 'You are a helpful assistant with a full sandbox.';
 * }
 * ```
 */
import { sandboxFromDriver, SandboxDiedError } from '@flue/runtime';
import type { ExecutionEnv, SandboxDriver, SandboxFactory, FileStat } from '@flue/runtime';
import { DaytonaNotFoundError } from '@daytona/sdk';
import { FileNotFoundError, type Sandbox as DaytonaSandbox } from '@daytona/sdk/v2';

/** How often the death detector reads sandbox state while a call is pending. */
const STATE_POLL_MS = 5_000;
/** How long a state probe may go unanswered before the sandbox is presumed dead. */
const PROBE_SILENCE_MS = 10_000;

/**
 * Sandbox states that mean the sandbox is authoritatively gone. Everything
 * else — transitional states (`starting`, `stopping`, `destroying`, …),
 * `paused`, `unknown`, and any state added in future SDK versions — counts
 * as alive, so a legitimately slow command on a healthy sandbox is never
 * interrupted. A `stopped` sandbox with `startPending` is alive too: it has
 * accepted a start that has not reached `started` yet (it may be waiting for
 * capacity).
 */
const DEAD_STATES: ReadonlySet<string> = new Set(['destroyed', 'stopped', 'error']);

/**
 * Await a Daytona SDK call while watching for sandbox death. `sandbox.exec()`
 * long-polls the process with no HTTP timeout until it ends, so a command
 * that is in flight when the sandbox dies can hang an agent indefinitely.
 * While the call is pending, this polls `sandbox.refreshData()` (one
 * control-plane GET) and rejects with {@link SandboxDiedError} once
 * `sandbox.state` reports a dead state; a probe that itself goes unanswered
 * for the silence bound means the control plane is unreachable too, and the
 * sandbox is presumed dead with it.
 *
 * There is deliberately no deadline: any state outside {@link DEAD_STATES}
 * counts as alive, and a rejecting probe is an answer, not death — a
 * transient control-plane error must not kill a healthy command. The one
 * exception is `DaytonaNotFoundError`: the control plane no longer knows the
 * sandbox.
 *
 * Liveness only: this never races the caller's abort signal. Caller-facing
 * cancellation is owned one layer up, by the execution environment
 * `sandboxFromDriver` builds on this driver — it rejects promptly on abort
 * and consumes this promise's eventual settlement once the caller has
 * already been released.
 */
function raceSandboxDeath<T>(
	sandbox: DaytonaSandbox,
	operation: string,
	call: Promise<T>,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		let pollTimer: ReturnType<typeof setTimeout> | undefined;
		let silenceTimer: ReturnType<typeof setTimeout> | undefined;

		const settle = (complete: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(pollTimer);
			clearTimeout(silenceTimer);
			complete();
		};

		const probe = (): void => {
			silenceTimer = setTimeout(() => {
				settle(() => reject(new SandboxDiedError({ operation, reason: 'probe_silent' })));
			}, PROBE_SILENCE_MS);
			sandbox.refreshData().then(
				() => {
					if (settled) return;
					clearTimeout(silenceTimer);
					const waitingToStart = sandbox.state === 'stopped' && sandbox.startPending;
					if (DEAD_STATES.has(sandbox.state) && !waitingToStart) {
						settle(() => reject(new SandboxDiedError({ operation, reason: 'stopped' })));
					} else {
						pollTimer = setTimeout(probe, STATE_POLL_MS);
					}
				},
				(error: unknown) => {
					if (settled) return;
					clearTimeout(silenceTimer);
					if (error instanceof DaytonaNotFoundError) {
						settle(() => reject(new SandboxDiedError({ operation, reason: 'stopped' })));
					} else {
						// Any other rejecting probe is an answer, not silence — and
						// not proof of death. Keep polling.
						pollTimer = setTimeout(probe, STATE_POLL_MS);
					}
				},
			);
		};
		pollTimer = setTimeout(probe, STATE_POLL_MS);

		// These handlers double as the losing branch's rejection consumer, so a
		// late settlement after death or abort can't surface as an unhandled
		// rejection.
		call.then(
			(value) => settle(() => resolve(value)),
			(error: unknown) => settle(() => reject(error)),
		);
	});
}

/** A missing path, as an errno-style error the Flue environment reads as not found. */
function notFound(path: string, cause: unknown): Error {
	return Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`, { cause }), {
		code: 'ENOENT',
	});
}

/**
 * Implements SandboxDriver by wrapping Daytona's TypeScript SDK. Every SDK call
 * goes through the death detector so a call that is in flight when the
 * sandbox dies settles instead of hanging. The driver omits `mkdir` and
 * `rm`, whose `-p` and `-f` the SDK lacks, so the Flue environment runs them
 * through `exec`.
 */
class DaytonaSandboxDriver implements SandboxDriver {
	constructor(private sandbox: DaytonaSandbox) {}

	private guarded<T>(operation: string, call: Promise<T>): Promise<T> {
		return raceSandboxDeath(this.sandbox, operation, call);
	}

	async readFile(path: string): Promise<Uint8Array> {
		return this.guarded('readFile', this.sandbox.fs.readBytes(path));
	}

	async writeFile(path: string, content: string | Uint8Array): Promise<void> {
		await this.guarded(
			'writeFile',
			typeof content === 'string'
				? this.sandbox.fs.writeText(path, content)
				: this.sandbox.fs.writeBytes(path, content),
		);
	}

	async stat(path: string): Promise<FileStat> {
		let info: Awaited<ReturnType<DaytonaSandbox['fs']['stat']>>;
		try {
			info = await this.guarded('stat', this.sandbox.fs.stat(path));
		} catch (error) {
			// The environment answers existence checks from a not-found stat.
			if (error instanceof FileNotFoundError) throw notFound(path, error);
			throw error;
		}
		return {
			isFile: !info.isDir,
			isDirectory: info.isDir,
			size: info.size,
			mtime: new Date(info.modifiedAt),
		};
	}

	async readdir(path: string): Promise<string[]> {
		const { items } = await this.guarded('readdir', this.sandbox.fs.list(path));
		return items.map((entry) => entry.name);
	}

	async exec(
		command: string,
		options?: {
			cwd?: string;
			env?: Record<string, string>;
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		// Daytona's exec does not accept an AbortSignal, so it is deliberately
		// not forwarded here — the execution environment built on this driver
		// owns caller-facing abort and rejects promptly while the sandbox keeps
		// running the command. `executionTimeoutSeconds` is the server-side
		// deadline that kills the process tree; round up to whole seconds so
		// it is never shorter than the requested one.
		const result = await this.guarded(
			'exec',
			this.sandbox.exec(command, {
				...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
				...(options?.env !== undefined ? { env: options.env } : {}),
				...(typeof options?.timeoutMs === 'number'
					? { executionTimeoutSeconds: Math.ceil(options.timeoutMs / 1000) }
					: {}),
			}),
		);
		return {
			stdout: result.stdout,
			stderr: result.stderr,
			// A process ended by a signal or the deadline reports no exit code.
			exitCode: result.exitCode ?? (result.reason === 'exited' ? 0 : 1),
		};
	}
}

/**
 * Create a Flue sandbox factory from an initialized Daytona v2 sandbox.
 * The user owns the sandbox lifecycle; Flue wraps it into a Sandbox
 * for agent use.
 */
export function daytona(sandbox: DaytonaSandbox): SandboxFactory {
	return {
		async createSandbox(request): Promise<ExecutionEnv> {
			const driver = new DaytonaSandboxDriver(sandbox);
			// The SDK has no working-directory accessor. A command starts in the
			// image's working directory, so ask the shell.
			const pwd = await driver.exec('pwd');
			const sandboxCwd = pwd.stdout.trim();
			if (pwd.exitCode !== 0 || !sandboxCwd.startsWith('/')) {
				throw new Error(
					`[flue:daytona] could not read the sandbox working directory: ${pwd.stderr}`,
				);
			}
			// `sandboxFromDriver` builds the Pi execution environment over the
			// driver, at `sandboxCwd`.
			return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
		},
	};
}
```

## Required dependencies

This adapter imports from `@daytona/sdk` 2.20 or later (it reads
`sandbox.startPending`, added in 2.20.0), so the user's project needs to
depend on it directly. If their `package.json` does not already list it, add
it. If it lists an older 2.x version, raise it to `^2.20.0`. If it lists a
0.x version, upgrade it and migrate the code that creates the sandbox
(`client.create()` becomes `client.v2.create()`):

```bash
npm install @daytona/sdk@^2.20.0
```

(Use the user's package manager — `pnpm add`, `yarn add`, etc. if their
lockfile indicates a different one.)

## Authentication

This adapter needs `DAYTONA_API_KEY` at runtime. **Never invent a value
for it** — it must come from the user.

Use your judgment for where it should live. The project's conventions, an
`AGENTS.md`, or an existing setup (`.env`, `.dev.vars`, a secret manager,
CI vars, etc.) will usually tell you the right answer. If nothing in the
project gives you a clear signal, ask the user instead of guessing.

For reference: `flue run` loads the project's `.env` by default, and
`--env <file>` selects one alternate `.env`-format file. `vite dev` and the
built server read the shell environment (`process.env`).

## Wiring it into an agent

Here's what using this adapter looks like inside a Flue agent. If the
user is already working on an agent that this adapter is meant to plug
into, you can finish that work by wiring the adapter into it. Otherwise,
share this snippet so they can wire it up themselves.

```ts
'use agent';
import { Daytona } from '@daytona/sdk';
import { useModel, useSandbox } from '@flue/runtime';
import { daytona } from '../sandboxes/daytona'; // adjust path to match the user's layout

export function Assistant() {
	useModel('anthropic/claude-sonnet-4-6');
	useSandbox(() => ({
		// With `[]` deps, the factory is created once per agent instance, so
		// the Daytona sandbox is created on first use, not on every render.
		async createSandbox(options) {
			const client = new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
			// Without an image, Daytona boots its platform default Linux image.
			// Daytona can queue a create until it has capacity. Have it give up on
			// a create it cannot place within two minutes, and wait a little
			// longer than that so the SDK reports Daytona's answer.
			// Flue keeps this one sandbox for the whole agent instance, but
			// Daytona's default lifetime deletes a sandbox about five minutes
			// after it starts, busy or not. Set the lifetime explicitly: pause the
			// sandbox after 15 idle minutes (the next command wakes it), and delete
			// it a day after it last started or woke.
			const sandbox = await client.v2.create({
				createTimeoutSeconds: 120,
				waitSeconds: 130,
				persistent: true,
				lifecyclePolicy: {
					idleExpirySeconds: 900,
					onIdleTimeout: 'pause',
					wakeOnRequest: true,
					timeoutSeconds: 86_400,
					onTimeout: 'delete',
				},
			});
			try {
				if (sandbox.state !== 'started') await sandbox.wait();
				return await daytona(sandbox).createSandbox(options);
			} catch (error) {
				// Flue calls `createSandbox()` again on the next use: delete this
				// sandbox so a failed attempt leaves nothing queued or running.
				await sandbox.delete().catch(() => {});
				throw error;
			}
		},
	}), []);
	return 'You are a helpful assistant with a full sandbox.';
}
```

Without a `lifecyclePolicy`, the sandbox gets Daytona's default lifetime
(unless the Daytona project's lifecycle defaults set another): Daytona
deletes it about five minutes after it starts, even while a command is
running, and Flue keeps using the deleted sandbox until the agent instance
closes. The policy above keeps it while the agent works and pauses it in
between.
`persistent: true` lets Daytona pause an idle sandbox, keeping its files,
and `wakeOnRequest: true` resumes it on the agent's next command. A command
that arrives while Daytona is still pausing the sandbox, or while it takes
more than about a minute to wake it, may fail; sending it again should
work. Daytona cannot pause a sandbox that has volumes attached. Daytona caps
`timeoutSeconds`: if it rejects the create as out of range, lower it.

To delete an idle sandbox instead of pausing it, leave out `persistent` and
`wakeOnRequest` and use `onIdleTimeout: 'delete'`. Nothing is kept then:
Flue does not create a new sandbox for an agent instance that is still open,
so the agent's later commands fail until the instance is reopened.

`client.v2.create(image, options)` takes a registered image name or `img_…`
id, not a registry reference: register a registry image first with
`client.v2.images.pull('python:3.12', { name: 'py312' })`, then
`client.v2.create('py312')`.

The `'use agent'` directive at the top is what registers the module with
the application. Mount `createAgentRouter(...)` (from `@flue/runtime/routing`) in
`app.ts` only if the agent needs
an HTTP endpoint — `flue run` and `dispatch()` work without a mount.

## Verify

1. Run the user's typechecker (`npx tsc --noEmit` is a safe default) and
   confirm the new file has no errors.
2. Confirm the import path you used for the adapter matches where you
   actually wrote the file.
3. Tell the user the next steps: install `@daytona/sdk` 2.20 or later (if you didn't),
   make sure `DAYTONA_API_KEY` is available at runtime (per the
   Authentication section above), and run
   `flue run <path-to-the-agent-module> --message "..."` (or `vite dev`
   for the full application) to try it.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.

### Version 2 — 2026-11-18

Flue's sandbox contract changed. `SandboxFactory.createSandbox()` returns Pi's `ExecutionEnv` directly, and `SandboxEnvironments` is gone. `SandboxDriver` has seven methods: `readFile` returns the file's bytes, in place of the string `readFile` and `readFileBuffer`, and `exists` is gone. The environment answers existence checks from `stat`, so `stat` rejects a missing path with an error Flue reads as not found (`code: 'ENOENT'`, or, with no `code`, a message containing `No such file or directory`); any other `stat` failure propagates. Upgrade `@flue/runtime` to the version with this contract.

```diff
--- a/src/sandboxes/daytona.ts
+++ b/src/sandboxes/daytona.ts
@@ -1,4 +1,4 @@
-// flue-blueprint: sandbox/daytona@1
+// flue-blueprint: sandbox/daytona@2
 /**
  * Daytona adapter for Flue.
  *
@@ -30,9 +30,9 @@
  * ```
  */
 import { sandboxFromDriver, SandboxDiedError } from '@flue/runtime';
-import type { SandboxDriver, SandboxFactory, SandboxEnvironments, FileStat } from '@flue/runtime';
+import type { ExecutionEnv, SandboxDriver, SandboxFactory, FileStat } from '@flue/runtime';
 import { DaytonaNotFoundError } from '@daytona/sdk';
-import type { Sandbox as DaytonaSandbox } from '@daytona/sdk/v2';
+import { FileNotFoundError, type Sandbox as DaytonaSandbox } from '@daytona/sdk/v2';
 
 /** How often the death detector reads sandbox state while a call is pending. */
 const STATE_POLL_MS = 5_000;
@@ -127,6 +127,13 @@
 	});
 }
 
+/** A missing path, as an errno-style error the Flue environment reads as not found. */
+function notFound(path: string, cause: unknown): Error {
+	return Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`, { cause }), {
+		code: 'ENOENT',
+	});
+}
+
 /**
  * Implements SandboxDriver by wrapping Daytona's TypeScript SDK. Every SDK call
  * goes through the death detector so a call that is in flight when the
@@ -139,11 +146,7 @@
 		return raceSandboxDeath(this.sandbox, operation, call);
 	}
 
-	async readFile(path: string): Promise<string> {
-		return this.guarded('readFile', this.sandbox.fs.readText(path));
-	}
-
-	async readFileBuffer(path: string): Promise<Uint8Array> {
+	async readFile(path: string): Promise<Uint8Array> {
 		return this.guarded('readFile', this.sandbox.fs.readBytes(path));
 	}
 
@@ -157,7 +160,14 @@
 	}
 
 	async stat(path: string): Promise<FileStat> {
-		const info = await this.guarded('stat', this.sandbox.fs.stat(path));
+		let info: Awaited<ReturnType<DaytonaSandbox['fs']['stat']>>;
+		try {
+			info = await this.guarded('stat', this.sandbox.fs.stat(path));
+		} catch (error) {
+			// The environment answers existence checks from a not-found stat.
+			if (error instanceof FileNotFoundError) throw notFound(path, error);
+			throw error;
+		}
 		return {
 			isFile: !info.isDir,
 			isDirectory: info.isDir,
@@ -169,17 +179,6 @@
 	async readdir(path: string): Promise<string[]> {
 		const { items } = await this.guarded('readdir', this.sandbox.fs.list(path));
 		return items.map((entry) => entry.name);
-	}
-
-	async exists(path: string): Promise<boolean> {
-		try {
-			await this.guarded('exists', this.sandbox.fs.stat(path));
-			return true;
-		} catch (error) {
-			// Sandbox death is an infrastructure failure, not a missing path.
-			if (error instanceof SandboxDiedError) throw error;
-			return false;
-		}
 	}
 
 	async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
@@ -246,7 +245,7 @@
  */
 export function daytona(sandbox: DaytonaSandbox): SandboxFactory {
 	return {
-		async createSandbox(request): Promise<SandboxEnvironments> {
+		async createSandbox(request): Promise<ExecutionEnv> {
 			const driver = new DaytonaSandboxDriver(sandbox);
 			// The SDK has no working-directory accessor. A command starts in the
 			// image's working directory, so ask the shell.
@@ -257,8 +256,8 @@
 					`[flue:daytona] could not read the sandbox working directory: ${pwd.stderr}`,
 				);
 			}
-			// `sandboxFromDriver` builds the Pi execution environments over the
-			// driver, one per working directory, based at `sandboxCwd`.
+			// `sandboxFromDriver` builds the Pi execution environment over the
+			// driver, at `sandboxCwd`.
 			return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
 		},
 	};
```

### Version 3 — 2026-12-31

Daytona can queue a create or start until it has capacity, and `@daytona/sdk` 2.20.0 is the first release that exposes a pending start (`sandbox.startPending`). Raise `@daytona/sdk` to `^2.20.0` (`npm install @daytona/sdk@^2.20.0`).

The death detector no longer reports a `stopped` sandbox with `startPending` as dead: it has accepted a start that has not reached `started` yet. The agent wiring passes `createTimeoutSeconds` so Daytona gives up on a create it cannot place, waits a little longer than that, and deletes the sandbox when waiting for it or adapting it fails, so an attempt Flue retries on the next use leaves nothing queued or running. Apply the wiring change to every agent that creates a Daytona sandbox (the path below is the wiring section's example).

```diff
--- a/package.json
+++ b/package.json
@@ -1,2 +1,2 @@
   "dependencies": {
-    "@daytona/sdk": "^2.0.0",
+    "@daytona/sdk": "^2.20.0",
--- a/src/sandboxes/daytona.ts
+++ b/src/sandboxes/daytona.ts
@@ -1,4 +1,4 @@
-// flue-blueprint: sandbox/daytona@2
+// flue-blueprint: sandbox/daytona@3
 /**
  * Daytona adapter for Flue.
  *
@@ -20,9 +20,16 @@
  *     // the Daytona sandbox is created on first use, not on every render.
  *     async createSandbox(options) {
  *       const client = new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
- *       const sandbox = await client.v2.create();
- *       if (sandbox.state !== 'started') await sandbox.wait();
- *       return daytona(sandbox).createSandbox(options);
+ *       // Daytona gives up on a create it cannot place within two minutes.
+ *       const sandbox = await client.v2.create({ createTimeoutSeconds: 120, waitSeconds: 130 });
+ *       try {
+ *         if (sandbox.state !== 'started') await sandbox.wait();
+ *         return await daytona(sandbox).createSandbox(options);
+ *       } catch (error) {
+ *         // A failed attempt leaves nothing queued or running.
+ *         await sandbox.delete().catch(() => {});
+ *         throw error;
+ *       }
  *     },
  *   }), []);
  *   return 'You are a helpful assistant with a full sandbox.';
@@ -44,7 +51,9 @@
  * else — transitional states (`starting`, `stopping`, `destroying`, …),
  * `paused`, `unknown`, and any state added in future SDK versions — counts
  * as alive, so a legitimately slow command on a healthy sandbox is never
- * interrupted.
+ * interrupted. A `stopped` sandbox with `startPending` is alive too: it has
+ * accepted a start that has not reached `started` yet (it may be waiting for
+ * capacity).
  */
 const DEAD_STATES: ReadonlySet<string> = new Set(['destroyed', 'stopped', 'error']);
 
@@ -96,7 +105,8 @@
 				() => {
 					if (settled) return;
 					clearTimeout(silenceTimer);
-					if (DEAD_STATES.has(sandbox.state)) {
+					const waitingToStart = sandbox.state === 'stopped' && sandbox.startPending;
+					if (DEAD_STATES.has(sandbox.state) && !waitingToStart) {
 						settle(() => reject(new SandboxDiedError({ operation, reason: 'stopped' })));
 					} else {
 						pollTimer = setTimeout(probe, STATE_POLL_MS);
--- a/src/agents/assistant.ts
+++ b/src/agents/assistant.ts
@@ -11,9 +11,19 @@
 		async createSandbox(options) {
 			const client = new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
 			// Without an image, Daytona boots its platform default Linux image.
-			const sandbox = await client.v2.create();
-			if (sandbox.state !== 'started') await sandbox.wait();
-			return daytona(sandbox).createSandbox(options);
+			// Daytona can queue a create until it has capacity. Have it give up on
+			// a create it cannot place within two minutes, and wait a little
+			// longer than that so the SDK reports Daytona's answer.
+			const sandbox = await client.v2.create({ createTimeoutSeconds: 120, waitSeconds: 130 });
+			try {
+				if (sandbox.state !== 'started') await sandbox.wait();
+				return await daytona(sandbox).createSandbox(options);
+			} catch (error) {
+				// Flue calls `createSandbox()` again on the next use: delete this
+				// sandbox so a failed attempt leaves nothing queued or running.
+				await sandbox.delete().catch(() => {});
+				throw error;
+			}
 		},
 	}), []);
 	return 'You are a helpful assistant with a full sandbox.';
```

### Version 4 — 2026-12-31

The agent wiring created the sandbox without a lifecycle policy, so it got Daytona's default lifetime: unless the Daytona project's lifecycle defaults set another, Daytona deletes the sandbox about five minutes after it starts, even mid-command, and Flue keeps using the deleted sandbox until the agent instance closes. The wiring now creates a persistent sandbox with an explicit lifetime: Daytona pauses it after 15 idle minutes, the agent's next command wakes it (`wakeOnRequest`), and Daytona deletes it a day after it last started or woke. Apply the wiring change to every agent that creates a Daytona sandbox (the path below is the wiring section's example). The options need `@daytona/sdk` 2.20 or later, which Version 3 already requires.

A command that arrives while Daytona is still pausing the sandbox, or while it takes more than about a minute to wake it, may fail; sending it again should work. Daytona cannot pause a sandbox with volumes attached. To delete an idle sandbox instead of pausing it, leave out `persistent` and `wakeOnRequest` and use `onIdleTimeout: 'delete'`. Nothing is kept then, and the agent's later commands fail until the instance is reopened.

```diff
--- a/src/sandboxes/daytona.ts
+++ b/src/sandboxes/daytona.ts
@@ -1,4 +1,4 @@
-// flue-blueprint: sandbox/daytona@3
+// flue-blueprint: sandbox/daytona@4
 /**
  * Daytona adapter for Flue.
  *
@@ -21,7 +21,20 @@
  *     async createSandbox(options) {
  *       const client = new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
  *       // Daytona gives up on a create it cannot place within two minutes.
- *       const sandbox = await client.v2.create({ createTimeoutSeconds: 120, waitSeconds: 130 });
+ *       // Its default lifetime deletes a sandbox about five minutes after it
+ *       // starts, busy or not: pause it when idle and delete it after a day.
+ *       const sandbox = await client.v2.create({
+ *         createTimeoutSeconds: 120,
+ *         waitSeconds: 130,
+ *         persistent: true,
+ *         lifecyclePolicy: {
+ *           idleExpirySeconds: 900,
+ *           onIdleTimeout: 'pause',
+ *           wakeOnRequest: true,
+ *           timeoutSeconds: 86_400,
+ *           onTimeout: 'delete',
+ *         },
+ *       });
  *       try {
  *         if (sandbox.state !== 'started') await sandbox.wait();
  *         return await daytona(sandbox).createSandbox(options);
--- a/src/agents/assistant.ts
+++ b/src/agents/assistant.ts
@@ -14,7 +14,23 @@
 			// Daytona can queue a create until it has capacity. Have it give up on
 			// a create it cannot place within two minutes, and wait a little
 			// longer than that so the SDK reports Daytona's answer.
-			const sandbox = await client.v2.create({ createTimeoutSeconds: 120, waitSeconds: 130 });
+			// Flue keeps this one sandbox for the whole agent instance, but
+			// Daytona's default lifetime deletes a sandbox about five minutes
+			// after it starts, busy or not. Set the lifetime explicitly: pause the
+			// sandbox after 15 idle minutes (the next command wakes it), and delete
+			// it a day after it last started or woke.
+			const sandbox = await client.v2.create({
+				createTimeoutSeconds: 120,
+				waitSeconds: 130,
+				persistent: true,
+				lifecyclePolicy: {
+					idleExpirySeconds: 900,
+					onIdleTimeout: 'pause',
+					wakeOnRequest: true,
+					timeoutSeconds: 86_400,
+					onTimeout: 'delete',
+				},
+			});
 			try {
 				if (sandbox.state !== 'started') await sandbox.wait();
 				return await daytona(sandbox).createSandbox(options);
```
