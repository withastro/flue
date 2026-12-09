---
{
  "kind": "sandbox",
  "version": 1,
  "website": "https://getfloo.com",
  "aliases": ["floo-sandbox"]
}
---

# Add a Flue Sandbox Adapter: Floo

You are an AI coding agent installing the Floo sandbox adapter for a
Flue project. Follow these instructions exactly. Confirm with the user only
when something is genuinely ambiguous (e.g. an unusual project layout).

## What this adapter does

Wraps an already-initialized Floo sandbox into Flue's `SandboxFactory`
interface. The user owns the Floo sandbox lifecycle; this adapter just
adapts the sandbox.

Floo sandboxes keep their files in a workspace that needs no machine; a
micro-VM attaches only while a command runs, and the sandbox keeps its
files, env, and id between machines.

Floo's published SDK today is the Python package `floo-sandbox` on PyPI
(a Modal-compatible `Sandbox` API: `Sandbox.create(...)`,
`sandbox.filesystem.read_bytes/write_text/write_bytes/stat/list_files`,
`sandbox.exec(...)`). There is no official TypeScript SDK yet, so this
adapter imports no Floo package. Instead it defines `FlooSandbox`, a
minimal structural interface mirroring that SDK's filesystem and exec
surface, which a thin TypeScript client for Floo's sandbox API or a
bridge to the Python SDK must satisfy. The driver code mirrors the
Daytona adapter's structure exactly. The exact TypeScript client surface
needs a live Floo API key to verify.

## Where to write the file

Select the first existing source directory: `<root>/.flue/`, then `<root>/src/`,
then `<root>/`. Write the adapter to `<source-dir>/sandboxes/floo.ts`.

If neither feels right (uncommon layout, multiple workspaces, etc.), ask the
user before writing.

Create any missing parent directories.

## File contents

Write this file verbatim. Do not "improve" it — it conforms to the published
`SandboxDriver` contract.

```ts
// flue-blueprint: sandbox/floo@1
/**
 * Floo adapter for Flue.
 *
 * Wraps an already-initialized Floo sandbox into Flue's SandboxFactory
 * interface. Floo sandboxes (https://getfloo.com) keep their files in a
 * workspace that needs no machine; a micro-VM attaches only while a command
 * runs. The user creates and configures the sandbox using Floo's SDK
 * directly — Flue just adapts it: the driver below implements the
 * remote-sandbox contract, and `sandboxFromDriver` serves Pi's
 * `ExecutionEnv` (the agent's `read`/`write`/`edit`/`bash` tools and the
 * `sandbox` that `sandbox: true` tools receive) on top of it.
 *
 * Floo's published SDK today is the Python package `floo-sandbox` on PyPI
 * (a Modal-compatible `Sandbox` API: `Sandbox.create(...)`,
 * `sandbox.filesystem.read_bytes/write_text/write_bytes/stat/list_files`,
 * and `sandbox.exec(...)`, authenticated with the `FLOO_API_KEY`
 * environment variable). There is no official TypeScript SDK yet, so this
 * adapter does not import one: {@link FlooSandbox} is the minimal
 * structural shape of that same sandbox, which a thin TypeScript client or
 * a bridge to the Python SDK must satisfy. The method shapes below mirror
 * the Daytona adapter in this directory so the driver code is identical in
 * structure; the exact TypeScript client surface needs a live Floo API key
 * to verify.
 *
 * @example
 * ```typescript
 * 'use agent';
 * import { type SandboxFactory, useModel, useSandbox } from '@flue/runtime';
 * import { floo } from './sandboxes/floo';
 *
 * // Module scope: each agent instance creates its sandbox once, on first use.
 * const flooSandbox: SandboxFactory = {
 *   async createSandbox(options) {
 *     // `createFlooSandbox` stands for the application's own Floo client or
 *     // bridge: it returns a sandbox created with FLOO_API_KEY set.
 *     const sandbox = await createFlooSandbox();
 *     return floo(sandbox).createSandbox(options);
 *   },
 * };
 *
 * export function MyAgent() {
 *   useModel('anthropic/claude-sonnet-4-6');
 *   useSandbox(flooSandbox);
 *   return 'You have a Floo sandbox.';
 * }
 * ```
 */

import type { FileStat, SandboxDriver, SandboxFactory } from '@flue/runtime';
import { sandboxFromDriver } from '@flue/runtime';

// ─── FlooSandbox ───────────────────────────────────────────────────────────────

/**
 * The minimal structural shape of a Floo sandbox, mirroring the filesystem
 * and exec surface of the Python `floo-sandbox` SDK (`Sandbox.filesystem`
 * and `Sandbox.exec`). A TypeScript client for Floo's sandbox API, or a
 * bridge to the Python SDK, provides an object of this shape; this adapter
 * never constructs one itself.
 */
export interface FlooSandbox {
	fs: {
		readBytes(path: string): Promise<Uint8Array>;
		writeText(path: string, content: string): Promise<void>;
		writeBytes(path: string, content: Uint8Array): Promise<void>;
		stat(path: string): Promise<{ isDir: boolean; size: number; modifiedAt: string }>;
		list(path: string): Promise<{ items: { name: string }[] }>;
	};
	exec(
		command: string,
		options?: {
			cwd?: string;
			env?: Record<string, string>;
			executionTimeoutSeconds?: number;
		},
	): Promise<{
		stdout: string;
		stderr: string;
		exitCode: number | null;
		reason?: string;
	}>;
}

// ─── FlooSandboxDriver ─────────────────────────────────────────────────────────

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Implements SandboxDriver by wrapping a Floo sandbox.
 */
class FlooSandboxDriver implements SandboxDriver {
	constructor(private sandbox: FlooSandbox) {}

	async readFile(path: string): Promise<Uint8Array> {
		return this.sandbox.fs.readBytes(path);
	}

	async writeFile(path: string, content: string | Uint8Array): Promise<void> {
		if (typeof content === 'string') {
			await this.sandbox.fs.writeText(path, content);
		} else {
			await this.sandbox.fs.writeBytes(path, content);
		}
	}

	async stat(path: string): Promise<FileStat> {
		const info = await this.sandbox.fs.stat(path);
		// The Floo filesystem does not expose symlink information, so
		// `isSymbolicLink` is omitted rather than fabricated.
		return {
			isFile: !info.isDir,
			isDirectory: info.isDir,
			size: info.size,
			mtime: new Date(info.modifiedAt),
		};
	}

	async readdir(path: string): Promise<string[]> {
		const { items } = await this.sandbox.fs.list(path);
		return items.map((entry) => entry.name);
	}

	async exec(
		command: string,
		options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		// `executionTimeoutSeconds` is the server-side deadline that kills the
		// process tree, in whole seconds. Round up so the provider deadline is
		// never shorter than the requested one.
		const result = await this.sandbox.exec(command, {
			...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
			...(options?.env !== undefined ? { env: options.env } : {}),
			...(options?.timeoutMs !== undefined
				? { executionTimeoutSeconds: Math.ceil(options.timeoutMs / 1000) }
				: {}),
		});
		return {
			stdout: result.stdout,
			stderr: result.stderr,
			// A process ended by a signal or the deadline reports no exit code.
			exitCode: result.exitCode ?? (result.reason === 'exited' ? 0 : 1),
		};
	}
}

// ─── Sandbox Adapter ────────────────────────────────────────────────────────

/**
 * Create a Flue sandbox factory from an initialized Floo sandbox.
 *
 * The user creates the sandbox using Floo's SDK directly, then
 * passes it here. Flue wraps it into the agent's execution environment,
 * rooted at the directory the sandbox's commands start in.
 *
 * @param sandbox - An initialized Floo Sandbox instance.
 */
export function floo(sandbox: FlooSandbox): SandboxFactory {
	return {
		async createSandbox(options) {
			const driver = new FlooSandboxDriver(sandbox);
			// There is no working-directory accessor. A command starts in the
			// sandbox workspace's working directory, so ask the shell.
			const pwd = await driver.exec('pwd');
			const sandboxCwd = pwd.stdout.trim();
			if (pwd.exitCode !== 0 || !sandboxCwd.startsWith('/')) {
				throw new Error(
					`[flue:floo] could not read the sandbox working directory: ${pwd.stderr}`,
				);
			}
			return sandboxFromDriver(driver, sandboxCwd).createSandbox(options);
		},
	};
}
```

## Required dependencies

This adapter imports only from `@flue/runtime`, so there is no Floo
package to add to the user's `package.json`. Creating the sandbox it
adapts requires Floo's Python SDK:

```bash
pip install floo-sandbox
```

(Or the user's own TypeScript client for Floo's sandbox API, satisfying
the `FlooSandbox` interface the adapter defines.)

## Authentication

This adapter needs `FLOO_API_KEY` at runtime (a person's key also needs
`FLOO_ORG_ID` naming the org it acts in). **Never invent a value for
it** — it must come from the user.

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
import { useModel, useSandbox } from '@flue/runtime';
import { floo } from '../sandboxes/floo'; // adjust path to match the user's layout

export function Assistant() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(() => ({
    // With `[]` deps, the factory is created once per agent instance, so
    // the Floo sandbox is created on first use, not on every render.
    async createSandbox(options) {
      // `createFlooSandbox` stands for the application's own Floo client
      // or bridge: it returns a sandbox created with FLOO_API_KEY set.
      const sandbox = await createFlooSandbox();
      return floo(sandbox).createSandbox(options);
    },
  }), []);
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
3. Tell the user the next steps: make sure `FLOO_API_KEY` is available at
   runtime (per the Authentication section above), confirm their Floo
   client or bridge satisfies the `FlooSandbox` interface with a live key,
   and run
   `flue run <path-to-the-agent-module> --message "..."` (or `vite dev`
   for the full application) to try it.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-12-08

Initial version.
