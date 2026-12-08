---
{
  "kind": "sandbox",
  "version": 2,
  "website": "https://islo.dev"
}
---

# Add a Flue Sandbox Adapter: islo

You are an AI coding agent installing the [islo](https://islo.dev) sandbox
adapter for a Flue project. Follow these instructions exactly. Confirm with
the user only when something is genuinely ambiguous (e.g. an unusual project
layout).

## What this adapter does

Wraps an islo sandbox (referenced by name) into Flue's `SandboxFactory`. The
user creates the sandbox once with `islo use <name>`; the adapter adapts
the named sandbox so Flue agents can run shell commands and read/write files
inside it.

islo is CLI-first — there is no npm SDK. The adapter shells out to the
local `islo` binary via `node:child_process`. **This means it requires a
Node.js runtime with shell access wherever the agent runs**, including the
user's deploy target. It works on Node servers, containers, and CI runners
(GitHub Actions, GitLab CI) where the islo CLI can be installed on `PATH`.
It does **not** work in JS-only edge runtimes such as Cloudflare Workers or
Vercel Edge — there's no `child_process` and no way to install a native
binary. Tell the user this up front if their target is an edge runtime;
they'll need a different sandbox provider.

## Where to write the file

Select the first existing source directory: `<root>/.flue/`, then `<root>/src/`,
then `<root>/`. Write the adapter to `<source-dir>/sandboxes/islo.ts`.

If neither feels right (uncommon layout, multiple workspaces, etc.), ask the
user before writing.

Create any missing parent directories.

## File contents

Write this file verbatim. Do not "improve" it — it conforms to the published
`SandboxDriver` contract, and the shell quoting in particular is load-bearing.

```ts
// flue-blueprint: sandbox/islo@2
/**
 * islo adapter for Flue. Adapts a named islo sandbox to Flue's SandboxDriver
 * by shelling out to the islo CLI. The user owns the sandbox lifecycle.
 *
 * @example
 * ```ts
 * 'use agent';
 * import { useModel, useSandbox } from '@flue/runtime';
 * import { islo } from './sandboxes/islo';
 *
 * export function Assistant() {
 *   useModel('anthropic/claude-sonnet-4-6');
 *   useSandbox(() => islo('my-sandbox'), []);
 *   return 'You are a helpful assistant with a full sandbox.';
 * }
 * ```
 */
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { sandboxFromDriver } from '@flue/runtime';
import type { SandboxDriver, SandboxFactory, ExecutionEnv } from '@flue/runtime';

export interface IsloAdapterOptions {
	/** Default cwd inside the sandbox. Defaults to `/workspace`. */
	cwd?: string;
	/** Path to the islo binary. Defaults to `"islo"` (resolved via PATH). */
	cliPath?: string;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Implements SandboxDriver via the islo CLI. Every operation runs as
 * `islo --output json use <name> -- bash -lc <cmd>`. With `--output json`,
 * the CLI writes the remote command's stdout straight to local stdout,
 * remote stderr to local stderr, and propagates the exit code — so we
 * don't need any wrapper protocol. The CLI does append a trailing
 * `\nExit code: N\n` line to stderr on non-zero exits; we strip it.
 *
 * File ops route through `exec()`. Binary content goes via base64 inline
 * (single-quote-safe alphabet) because the CLI decodes stdout as UTF-8.
 * The driver omits `stat`, `readdir`, `mkdir`, and `rm`, so the Flue
 * environment runs them through `exec` with GNU coreutils.
 */
class IsloSandboxDriver implements SandboxDriver {
	constructor(
		private name: string,
		private cliPath: string,
	) {}

	async exec(
		command: string,
		options?: {
			cwd?: string;
			env?: Record<string, string>;
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		const cd = options?.cwd ? `cd ${q(options.cwd)} && ` : '';
		const envPrefix = options?.env
			? Object.entries(options.env)
					.map(([k, v]) => `${k}=${q(v)}`)
					.join(' ') + ' '
			: '';
		// Enforce timeout via GNU coreutils `timeout(1)` inside the sandbox.
		// islo's API has a `timeout_secs` field but it's currently advisory
		// only ("Optional client-side timeout hint. Currently accepted for
		// API compatibility." — islo API docs), so we have to enforce it
		// remotely. Assumes the sandbox image ships GNU coreutils, which is
		// true for the default islo runner and almost every standard Linux
		// image. On exceedance, `timeout` exits 124, which propagates through
		// the CLI as our exit code.
		const tmo =
			typeof options?.timeoutMs === 'number' ? `timeout ${options.timeoutMs / 1000} ` : '';
		const remote = `${envPrefix}${tmo}bash -lc ${q(cd + command)}`;

		const args = ['--output', 'json', 'use', this.name, '--', 'bash', '-lc', remote];
		// The islo CLI has no cancellation primitive, so `options?.signal` is
		// deliberately not forwarded here — the execution environment built
		// on this driver owns caller-facing abort and rejects promptly on
		// it. The spawned child becomes an orphan: it keeps
		// running to completion against the sandbox, and its result below is
		// simply never observed by the caller that already moved on.
		return new Promise((resolve, reject) => {
			const child = spawn(this.cliPath, args, {
				env: process.env,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
			const out: Buffer[] = [];
			const err: Buffer[] = [];
			child.stdout.on('data', (c) => out.push(c));
			child.stderr.on('data', (c) => err.push(c));
			child.on('error', (e) =>
				reject(
					new Error(
						`[flue:islo] failed to spawn '${this.cliPath}': ${e.message}. ` +
							`Install the islo CLI: https://docs.islo.dev/getting-started/installation`,
					),
				),
			);
			child.on('close', (code, signal) => {
				resolve({
					stdout: Buffer.concat(out).toString('utf-8'),
					stderr: Buffer.concat(err)
						.toString('utf-8')
						.replace(/\n*Exit code: \d+\n?$/, ''),
					// A CLI ended by a signal reports 128 + the signal number, as a shell does.
					exitCode: code ?? (signal ? 128 + constants.signals[signal] : 1),
				});
			});
		});
	}

	async readFile(path: string): Promise<Uint8Array> {
		const r = await this.exec(`base64 < ${q(path)}`);
		if (r.exitCode !== 0) throw new Error(`[flue:islo] readFile ${path}: ${r.stderr}`);
		return Uint8Array.from(Buffer.from(r.stdout.replace(/\s+/g, ''), 'base64'));
	}

	async writeFile(path: string, content: string | Uint8Array): Promise<void> {
		const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content);
		const b64 = buf.toString('base64'); // single-quote-safe alphabet
		const r = await this.exec(
			`mkdir -p "$(dirname ${q(path)})" && printf %s '${b64}' | base64 -d > ${q(path)}`,
		);
		if (r.exitCode !== 0) throw new Error(`[flue:islo] writeFile ${path}: ${r.stderr}`);
	}
}

/**
 * Create a Flue sandbox factory from an islo sandbox name. The user owns
 * the sandbox lifecycle (`islo use <name>` to create, `islo rm <name>` to
 * delete); this factory just adapts it.
 */
export function islo(name: string, options?: IsloAdapterOptions): SandboxFactory {
	const cliPath = options?.cliPath ?? 'islo';
	return {
		async createSandbox(request): Promise<ExecutionEnv> {
			const sandboxCwd = options?.cwd ?? '/workspace';
			const driver = new IsloSandboxDriver(name, cliPath);
			// `sandboxFromDriver` builds the Pi execution environment over the
			// driver, at `sandboxCwd`.
			return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
		},
	};
}
```

## Required dependencies

None. The adapter only uses `@flue/runtime` (already in the project) and
Node's built-in `child_process` and `os`.

## Required runtime: the islo CLI

The host must have the islo CLI on `PATH` — both on the user's machine for
local development and on whatever target they deploy to (a Node server,
container, or CI runner). The CLI is a native binary distributed for macOS
and Linux on `x86_64` and `aarch64`.

Direct the user to the official install instructions at
[docs.islo.dev/getting-started/installation](https://docs.islo.dev/getting-started/installation).
**Don't pipe the install script yourself** — the user should review and run
it. After install, they can verify with `islo --version`.

For container or CI deployments, the user will need to add the install step
to their image build or CI workflow.

## Authentication

The adapter inherits whatever authentication the islo CLI already has.
Two options for the user:

- **Interactive login** (dev): `islo login` — opens a browser, caches a
  token in the OS keychain. The adapter uses it via the CLI.
- **API key** (CI/server): `islo api-key create my-flue-key --show` and
  set `ISLO_API_KEY` in the environment. The CLI exchanges it for a
  short-lived session token on first call.

**Never invent a key value** — it must come from the user. For local
one-shot runs, `flue run` loads the project's `.env` (or one alternate
file via `--env <file>`) — put `ISLO_API_KEY` there. `vite dev` and the
built server read the shell environment (`process.env`).

## Provisioning the sandbox

The adapter adapts an existing sandbox. Tell the user to create one:

```bash
islo use my-sandbox -- true                                 # provision and exit
islo use my-sandbox --image docker.io/library/python:latest -- true
```

Pause idle sandboxes with `islo pause <name>` to save credit; the next
`exec()` resumes automatically.

## Wiring it into an agent

Here's what using this adapter looks like inside a Flue agent. If the
user is already working on an agent that this adapter is meant to plug
into, you can finish that work by wiring the adapter into it. Otherwise,
share this snippet so they can wire it up themselves.

```ts
'use agent';
import { useModel, useSandbox } from '@flue/runtime';
import { islo } from '../sandboxes/islo'; // adjust path to match the user's layout

export function Assistant() {
	useModel('anthropic/claude-sonnet-4-6');
	useSandbox(() => islo('my-sandbox'), []);
	return 'You are a helpful assistant with a full sandbox.';
}
```

The `'use agent'` directive at the top is what registers the module with
the application. Mount `createAgentRouter(...)` (from `@flue/runtime/routing`) in
`app.ts` only if the agent needs
an HTTP endpoint — `flue run` and `dispatch()` work without a mount.

## Verify

1. Run the user's typechecker (`npx tsc --noEmit` is a safe default) and
   confirm the new file has no errors.
2. Confirm the import path you used for the adapter matches where you
   actually wrote the file.
3. Tell the user the next steps: install the islo CLI (if you didn't),
   run `islo login` (or make `ISLO_API_KEY` available at runtime per the
   Authentication section above), pre-provision a sandbox with
   `islo use <name>`, then run
   `flue run <path-to-the-agent-module> --message "..."` (or `vite dev`
   for the full application) to try it.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.

### Version 2 — 2026-11-18

Flue's sandbox contract changed. `SandboxFactory.createSandbox()` returns Pi's `ExecutionEnv` directly, and `SandboxEnvironments` is gone. `SandboxDriver` has seven methods: `readFile` returns the file's bytes, in place of the string `readFile` and `readFileBuffer`, and `exists` is gone. The environment answers existence checks from `stat`, so `stat` rejects a missing path with an error Flue reads as not found (`code: 'ENOENT'`, or, with no `code`, a message containing `No such file or directory`); any other `stat` failure propagates. Upgrade `@flue/runtime` to the version with this contract.

```diff
--- a/src/sandboxes/islo.ts
+++ b/src/sandboxes/islo.ts
@@ -1,4 +1,4 @@
-// flue-blueprint: sandbox/islo@1
+// flue-blueprint: sandbox/islo@2
 /**
  * islo adapter for Flue. Adapts a named islo sandbox to Flue's SandboxDriver
  * by shelling out to the islo CLI. The user owns the sandbox lifecycle.
@@ -18,7 +18,7 @@
  */
 import { spawn } from 'node:child_process';
 import { sandboxFromDriver } from '@flue/runtime';
-import type { SandboxDriver, SandboxFactory, SandboxEnvironments, FileStat } from '@flue/runtime';
+import type { SandboxDriver, SandboxFactory, ExecutionEnv, FileStat } from '@flue/runtime';
 
 export interface IsloAdapterOptions {
 	/** Default cwd inside the sandbox. Defaults to `/workspace`. */
@@ -109,13 +109,7 @@
 		});
 	}
 
-	async readFile(path: string): Promise<string> {
-		const r = await this.exec(`cat -- ${q(path)}`);
-		if (r.exitCode !== 0) throw new Error(`[flue:islo] readFile ${path}: ${r.stderr}`);
-		return r.stdout;
-	}
-
-	async readFileBuffer(path: string): Promise<Uint8Array> {
+	async readFile(path: string): Promise<Uint8Array> {
 		const r = await this.exec(`base64 < ${q(path)}`);
 		if (r.exitCode !== 0) throw new Error(`[flue:islo] readFile ${path}: ${r.stderr}`);
 		return Uint8Array.from(Buffer.from(r.stdout.replace(/\s+/g, ''), 'base64'));
@@ -161,10 +155,6 @@
 		return r.stdout.split('\n').filter(Boolean);
 	}
 
-	async exists(path: string): Promise<boolean> {
-		return (await this.exec(`test -e ${q(path)}`)).exitCode === 0;
-	}
-
 	async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
 		const r = await this.exec(`mkdir ${options?.recursive ? '-p ' : ''}${q(path)}`);
 		if (r.exitCode !== 0) throw new Error(`[flue:islo] mkdir ${path}: ${r.stderr}`);
@@ -185,11 +175,11 @@
 export function islo(name: string, options?: IsloAdapterOptions): SandboxFactory {
 	const cliPath = options?.cliPath ?? 'islo';
 	return {
-		async createSandbox(request): Promise<SandboxEnvironments> {
+		async createSandbox(request): Promise<ExecutionEnv> {
 			const sandboxCwd = options?.cwd ?? '/workspace';
 			const driver = new IsloSandboxDriver(name, cliPath);
-			// `sandboxFromDriver` builds the Pi execution environments over the
-			// driver, one per working directory, based at `sandboxCwd`.
+			// `sandboxFromDriver` builds the Pi execution environment over the
+			// driver, at `sandboxCwd`.
 			return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
 		},
 	};
```
