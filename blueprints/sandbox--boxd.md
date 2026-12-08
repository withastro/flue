---
{
  "kind": "sandbox",
  "version": 2,
  "website": "https://boxd.sh",
  "aliases": ["@boxd-sh/sdk"]
}
---

# Add a Flue Sandbox Adapter: boxd

You are an AI coding agent installing the boxd sandbox adapter for a
Flue project. Follow these instructions exactly. Confirm with the user only
when something is genuinely ambiguous (e.g. an unusual project layout).

## What this adapter does

Wraps an already-initialized boxd VM (created with the user's own
`@boxd-sh/sdk` `Compute` client) into Flue's `SandboxFactory` interface. The
user owns the boxd VM lifecycle; this adapter just adapts the VM.

boxd ships microVMs, so each `Box` is a full Linux VM with persistent disk,
not a shared container. Cold start is sub-second and forks are even faster,
which makes it a good fit for per-session agents that want a real OS.

When the `Compute` client is passed in the adapter options (recommended —
the examples below do), the adapter also watches the VM's control-plane
status while a call is in flight and fails fast with `SandboxDiedError`
if the VM is destroyed, stopped, or failed, instead of letting the call
hang forever.

## Where to write the file

Select the first existing source directory: `<root>/.flue/`, then `<root>/src/`,
then `<root>/`. Write the adapter to `<source-dir>/sandboxes/boxd.ts`.

If neither feels right (uncommon layout, multiple workspaces, etc.), ask the
user before writing.

Create any missing parent directories.

## File contents

Write this file verbatim. Do not "improve" it — it conforms to the published
`SandboxDriver` contract.

```ts
// flue-blueprint: sandbox/boxd@2
/**
 * boxd adapter for Flue.
 *
 * Wraps an already-initialized boxd VM (a `Box` from `@boxd-sh/sdk`) into
 * Flue's SandboxFactory interface. The user creates and configures the VM
 * using the boxd SDK directly — Flue just adapts it.
 *
 * @example
 * ```typescript
 * 'use agent';
 * import { Compute } from '@boxd-sh/sdk';
 * import { useModel, useSandbox } from '@flue/runtime';
 * import { boxd } from './sandboxes/boxd';
 *
 * export function Assistant() {
 *   useModel('anthropic/claude-sonnet-4-6');
 *   useSandbox(() => ({
 *     // With `[]` deps, the factory is created once per agent instance, so
 *     // the boxd VM is created on first use, not on every render.
 *     async createSandbox(options) {
 *       const client = new Compute({ apiKey: process.env.BOXD_API_KEY });
 *       const box = await client.box.create({ name: 'my-agent' });
 *       // `client` doubles as the liveness probe: the adapter polls
 *       // `client.box.get()` while a call is in flight so a dying VM
 *       // rejects the call instead of hanging it.
 *       return boxd(box, { client }).createSandbox(options);
 *     },
 *   }), []);
 *   return 'You are a helpful assistant with a full sandbox.';
 * }
 * ```
 */
import { sandboxFromDriver, SandboxDiedError } from '@flue/runtime';
import type { SandboxDriver, SandboxFactory, ExecutionEnv } from '@flue/runtime';
import { NotFoundError } from '@boxd-sh/sdk';
import type { Box as BoxdBox, Compute } from '@boxd-sh/sdk';

export interface BoxdAdapterOptions {
	/**
	 * Default working directory for `exec()` calls when one isn't supplied
	 * per-call. Defaults to `/home/boxd` (the boxd VM default user's home).
	 */
	cwd?: string;
	/**
	 * How long to wait for the in-VM exec endpoint to come up before the
	 * first command, in milliseconds. boxd's `box.create()` returns once
	 * the VM is scheduled, but the agent inside it can take a moment more
	 * before exec calls succeed. Defaults to 30000 (30s); set to 0 to skip
	 * the probe entirely (useful when reusing a box you know is warm).
	 */
	readyTimeoutMs?: number;
	/**
	 * The boxd `Compute` client used to probe the VM's liveness. Strongly
	 * recommended: when provided, the adapter polls `client.box.get()`
	 * while a call is in flight and rejects with `SandboxDiedError` once
	 * the VM reports a terminal status. Without it the adapter cannot
	 * detect VM death, and a call that is in flight when the VM dies can
	 * hang forever — boxd's exec rides a gRPC stream that only settles
	 * when the server ends it, and the SDK sets no request deadline.
	 * Keep the client open while the sandbox is in use.
	 */
	client?: Compute;
}

/**
 * Poll `box.exec(['true'])` until it succeeds or the deadline passes.
 * boxd's create/fork return once the VM is scheduled; the in-VM agent
 * needs another moment before exec calls land. Resolves quietly on a
 * warm box (single successful probe) and throws on timeout.
 */
async function waitForReady(box: BoxdBox, timeoutMs: number): Promise<void> {
	if (timeoutMs <= 0) return;
	const deadline = Date.now() + timeoutMs;
	let lastErr: unknown;
	while (Date.now() < deadline) {
		try {
			const probe = await box.exec(['true']);
			if (probe.exitCode === 0) return;
		} catch (err) {
			lastErr = err;
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(
		`[flue:boxd] VM ${box.name} did not become ready within ${timeoutMs}ms` +
			(lastErr ? `: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ''),
	);
}

/**
 * Quote a string for safe inclusion in a `bash -c` command.
 */
function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** How often the death detector reads VM status while a call is pending. */
const VM_STATUS_POLL_MS = 5_000;
/** How long a status probe may go unanswered before the VM is presumed dead. */
const VM_PROBE_SILENCE_MS = 10_000;

/**
 * Statuses the boxd SDK itself treats as terminal (its `waitUntilReady`
 * gives up on them): a VM in one of these states is not coming back for
 * the call that was in flight when it got there.
 */
const TERMINAL_VM_STATUSES = new Set(['destroyed', 'failed', 'stopped']);

/**
 * Await a boxd SDK call while watching for VM death. boxd's exec rides a
 * bidi gRPC stream that only settles when the server ends it, and the SDK
 * sets no request deadline — so a call that is in flight when the VM dies
 * can hang an agent forever. While the call is pending, this polls
 * `client.box.get()` (a cheap unary control-plane read) and rejects with
 * {@link SandboxDiedError} once the VM reports a terminal status; a probe
 * that itself goes unanswered for the silence bound means the control
 * plane is unreachable too, and the VM is presumed dead with it.
 *
 * There is deliberately no deadline on the guarded call: any status
 * outside {@link TERMINAL_VM_STATUSES} — including transitional ones like
 * `booting` and `stopping`, the suspend states `standby` and `hibernated`,
 * and unrecognized future values — counts as alive, so a legitimately slow
 * command on a healthy VM is never interrupted.
 *
 * Liveness only: this never races the caller's abort signal. Caller-facing
 * cancellation is owned one layer up, by the execution environment
 * `sandboxFromDriver` builds on this driver — it rejects promptly on abort
 * and consumes this promise's eventual settlement once the caller has
 * already been released.
 */
function raceVmDeath<T>(
	client: Compute,
	vmId: string,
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
			}, VM_PROBE_SILENCE_MS);
			client.box.get(vmId).then(
				(fresh) => {
					if (settled) return;
					clearTimeout(silenceTimer);
					if (TERMINAL_VM_STATUSES.has(fresh.status)) {
						settle(() => reject(new SandboxDiedError({ operation, reason: 'stopped' })));
					} else {
						pollTimer = setTimeout(probe, VM_STATUS_POLL_MS);
					}
				},
				(err: unknown) => {
					if (settled) return;
					clearTimeout(silenceTimer);
					if (err instanceof NotFoundError) {
						// NOT_FOUND for the VM id is the control plane answering
						// "no such VM" (the SDK even re-checks by name before
						// throwing it) — a destroyed VM whose record is gone,
						// not a transport blip. Authoritative death.
						settle(() => reject(new SandboxDiedError({ operation, reason: 'stopped' })));
						return;
					}
					// Any other rejecting probe (connection blip, token refresh
					// hiccup, server error) is an answer, not silence — and not
					// proof of death. Keep polling.
					pollTimer = setTimeout(probe, VM_STATUS_POLL_MS);
				},
			);
		};
		pollTimer = setTimeout(probe, VM_STATUS_POLL_MS);

		// These handlers double as the losing branch's rejection consumer, so
		// a late settlement after death or abort can't surface as an unhandled
		// rejection.
		call.then(
			(value) => settle(() => resolve(value)),
			(error: unknown) => settle(() => reject(error)),
		);
	});
}

/**
 * Implements SandboxDriver by wrapping the boxd TypeScript SDK.
 *
 * boxd's `box.exec()` takes an argv array and has no native `cwd` option,
 * so we route everything through `bash -lc` and prepend `cd <cwd>` when
 * the caller passes one. The SDK has no `stat`, `readdir`, `mkdir`, or
 * `rm`, so the driver omits them and the Flue environment runs them through
 * `exec` (GNU coreutils, default on the boxd Ubuntu image).
 *
 * When a `Compute` client is available, every SDK call goes through the
 * death detector so a call that is in flight when the VM dies settles
 * instead of hanging forever.
 */
class BoxdSandboxDriver implements SandboxDriver {
	constructor(
		private box: BoxdBox,
		private client?: Compute,
	) {}

	/**
	 * Await a boxd SDK call under the death detector when a `Compute`
	 * client is available; bare await otherwise (accepted limitation —
	 * see {@link BoxdAdapterOptions.client}).
	 */
	private guarded<T>(operation: string, call: Promise<T>): Promise<T> {
		if (!this.client) return call;
		return raceVmDeath(this.client, this.box.id, operation, call);
	}

	async readFile(path: string): Promise<Uint8Array> {
		return this.guarded('readFile', this.box.readFile(path));
	}

	async writeFile(path: string, content: string | Uint8Array): Promise<void> {
		await this.guarded('writeFile', this.box.writeFile(path, content));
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
		return this.runShell('exec', command, options);
	}

	private async runShell(
		operation: string,
		command: string,
		options?: {
			cwd?: string;
			env?: Record<string, string>;
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		const wrapped = options?.cwd
			? `cd ${shellQuote(options.cwd)} && ${command}`
			: command;
		// Flue and boxd both express command timeouts in milliseconds. boxd's
		// exec does not accept an AbortSignal, so it is deliberately not
		// forwarded here — the execution environment built on this driver
		// owns caller-facing abort and rejects promptly while the VM keeps
		// running the command.
		const result = await this.guarded(
			operation,
			this.box.exec(['bash', '-lc', wrapped], {
				env: options?.env,
				timeoutMs: options?.timeoutMs,
			}),
		);
		return {
			stdout: result.stdout,
			stderr: result.stderr,
			exitCode: result.exitCode,
		};
	}
}

/**
 * Create a Flue sandbox factory from an initialized boxd VM.
 * The user owns the VM lifecycle; Flue wraps it into a Sandbox
 * for agent use.
 */
export function boxd(box: BoxdBox, options?: BoxdAdapterOptions): SandboxFactory {
	let readyPromise: Promise<void> | undefined;
	return {
		async createSandbox(request): Promise<ExecutionEnv> {
			const sandboxCwd = options?.cwd ?? '/home/boxd';
			// Probe once per box, not once per session.
			readyPromise ??= waitForReady(box, options?.readyTimeoutMs ?? 30_000);
			await readyPromise;
			const driver = new BoxdSandboxDriver(box, options?.client);
			// `sandboxFromDriver` builds the Pi execution environment over the
			// driver, at `sandboxCwd`.
			return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
		},
	};
}
```

## Required dependencies

This adapter imports from `@boxd-sh/sdk`, so the user's project needs to
depend on it directly. If their `package.json` does not already list it,
add it:

```bash
npm install @boxd-sh/sdk@^0.1.5
```

(Use the user's package manager — `pnpm add`, `yarn add`, etc. if their
lockfile indicates a different one.)

## Authentication

This adapter needs `BOXD_API_KEY` at runtime (a long-lived API key that
starts with `bxk_`). The boxd `Compute` client also accepts a short-lived
JWT via `BOXD_TOKEN` if the user prefers. **Never invent a value for
either** — they must come from the user.

API keys are issued from the boxd dashboard at `https://boxd.sh/account`.

Use your judgment for where the secret should live. The project's
conventions, an `AGENTS.md`, or an existing setup (`.env`, `.dev.vars`, a
secret manager, CI vars, etc.) will usually tell you the right answer. If
nothing in the project gives you a clear signal, ask the user instead of
guessing.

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
import { Compute } from '@boxd-sh/sdk';
import { useModel, useSandbox } from '@flue/runtime';
import { boxd } from '../sandboxes/boxd'; // adjust path to match the user's layout

export function Assistant() {
	useModel('anthropic/claude-sonnet-4-6');
	useSandbox(() => ({
		// With `[]` deps, the factory is created once per agent instance, so
		// the boxd VM is created on first use, not on every render.
		async createSandbox(options) {
			const client = new Compute({ apiKey: process.env.BOXD_API_KEY });
			const box = await client.box.create({ name: `agent-${Date.now()}` });
			// Pass the client through: the adapter uses it to watch VM status
			// while calls are in flight, so a call that is in flight when the
			// VM dies fails fast with SandboxDiedError instead of hanging.
			// Keep the client open while the sandbox is in use.
			return boxd(box, { client }).createSandbox(options);
		},
	}), []);
	return 'You are a helpful assistant with a full sandbox.';
}
```

The `'use agent'` directive at the top is what registers the module with
the application. Mount `createAgentRouter(...)` (from `@flue/runtime/routing`) in
`app.ts` only if the agent needs
an HTTP endpoint — `flue run` and `dispatch()` work without a mount.

Tip: forking is significantly faster than `create()` on boxd. If the user
runs many short-lived agents off the same base image, point them at
`client.box.fork(<base>, { name: ... })` and bake their tooling into the source
VM once.

## Verify

1. Run the user's typechecker (`npx tsc --noEmit` is a safe default) and
   confirm the new file has no errors.
2. Confirm the import path you used for the adapter matches where you
   actually wrote the file.
3. Tell the user the next steps: install `@boxd-sh/sdk` (if you didn't),
   make sure `BOXD_API_KEY` is available at runtime (per the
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
--- a/src/sandboxes/boxd.ts
+++ b/src/sandboxes/boxd.ts
@@ -1,4 +1,4 @@
-// flue-blueprint: sandbox/boxd@1
+// flue-blueprint: sandbox/boxd@2
 /**
  * boxd adapter for Flue.
  *
@@ -32,7 +32,7 @@
  * ```
  */
 import { sandboxFromDriver, SandboxDiedError } from '@flue/runtime';
-import type { SandboxDriver, SandboxFactory, SandboxEnvironments, FileStat } from '@flue/runtime';
+import type { SandboxDriver, SandboxFactory, ExecutionEnv, FileStat } from '@flue/runtime';
 import { NotFoundError } from '@boxd-sh/sdk';
 import type { Box as BoxdBox, Compute } from '@boxd-sh/sdk';
 
@@ -198,7 +198,7 @@
  * boxd's `box.exec()` takes an argv array and has no native `cwd` option,
  * so we route everything through `bash -lc` and prepend `cd <cwd>` when
  * the caller passes one. Filesystem operations that don't have a direct
- * SDK analogue (`stat`, `readdir`, `mkdir`, `rm`, `exists`) are implemented
+ * SDK analogue (`stat`, `readdir`, `mkdir`, `rm`) are implemented
  * via shell commands, the same pattern the Daytona adapter uses.
  *
  * When a `Compute` client is available, every SDK call goes through the
@@ -221,12 +221,7 @@
 		return raceVmDeath(this.client, this.box.id, operation, call);
 	}
 
-	async readFile(path: string): Promise<string> {
-		const bytes = await this.guarded('readFile', this.box.readFile(path));
-		return new TextDecoder('utf-8').decode(bytes);
-	}
-
-	async readFileBuffer(path: string): Promise<Uint8Array> {
+	async readFile(path: string): Promise<Uint8Array> {
 		return this.guarded('readFile', this.box.readFile(path));
 	}
 
@@ -242,6 +237,8 @@
 			`stat -c '%F|%s|%Y' ${shellQuote(path)}`,
 		);
 		if (result.exitCode !== 0) {
+			// stat's stderr (`No such file or directory`) is how the environment
+			// tells a missing path, which answers its existence checks.
 			throw new Error(`[flue:boxd] stat failed for ${path}: ${result.stdout || result.stderr}`);
 		}
 		const fields = result.stdout.trim().split('|');
@@ -279,11 +276,6 @@
 			);
 		}
 		return result.stdout.split('\n').filter((line) => line.length > 0);
-	}
-
-	async exists(path: string): Promise<boolean> {
-		const result = await this.runShell('exists', `test -e ${shellQuote(path)}`);
-		return result.exitCode === 0;
 	}
 
 	async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
@@ -358,14 +350,14 @@
 export function boxd(box: BoxdBox, options?: BoxdAdapterOptions): SandboxFactory {
 	let readyPromise: Promise<void> | undefined;
 	return {
-		async createSandbox(request): Promise<SandboxEnvironments> {
+		async createSandbox(request): Promise<ExecutionEnv> {
 			const sandboxCwd = options?.cwd ?? '/home/boxd';
 			// Probe once per box, not once per session.
 			readyPromise ??= waitForReady(box, options?.readyTimeoutMs ?? 30_000);
 			await readyPromise;
 			const driver = new BoxdSandboxDriver(box, options?.client);
-			// `sandboxFromDriver` builds the Pi execution environments over the
-			// driver, one per working directory, based at `sandboxCwd`.
+			// `sandboxFromDriver` builds the Pi execution environment over the
+			// driver, at `sandboxCwd`.
 			return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
 		},
 	};
```
