---
{
  "kind": "sandbox",
  "version": 2,
  "website": "https://vercel.com/sandbox",
  "aliases": ["@vercel/sandbox"]
}
---

# Add a Flue Sandbox Adapter: Vercel Sandbox

You are an AI coding agent installing the Vercel Sandbox adapter for a
Flue project. Follow these instructions exactly. Confirm with the user only
when something is genuinely ambiguous (e.g. an unusual project layout).

## What this adapter does

Wraps an already-initialized Vercel Sandbox (created with the user's own
`@vercel/sandbox` client) into Flue's `SandboxFactory` interface. The user
owns the Vercel Sandbox lifecycle; this adapter just adapts the sandbox.

## Where to write the file

Select the first existing source directory: `<root>/.flue/`, then `<root>/src/`,
then `<root>/`. Write the adapter to `<source-dir>/sandboxes/vercel.ts`.

If neither feels right (uncommon layout, multiple workspaces, etc.), ask the
user before writing.

Create any missing parent directories.

## File contents

Write this file verbatim. Do not "improve" it — it conforms to the published
`SandboxDriver` contract.

```ts
// flue-blueprint: sandbox/vercel@2
/**
 * Vercel Sandbox adapter for Flue.
 *
 * Wraps an already-initialized Vercel Sandbox into Flue's SandboxFactory
 * interface. The user creates and configures the sandbox using the Vercel
 * SDK directly — Flue just adapts it.
 *
 * @example
 * ```typescript
 * 'use agent';
 * import { Sandbox } from '@vercel/sandbox';
 * import { useModel, useSandbox } from '@flue/runtime';
 * import { vercel } from './sandboxes/vercel';
 *
 * export function Assistant() {
 *   useModel('anthropic/claude-sonnet-4-6');
 *   useSandbox(() => ({
 *     // With `[]` deps, the factory is created once per agent instance, so
 *     // the Vercel sandbox is created on first use, not on every render.
 *     async createSandbox(options) {
 *       const sandbox = await Sandbox.create({ runtime: 'node24' });
 *       return vercel(sandbox).createSandbox(options);
 *     },
 *   }), []);
 *   return 'You are a helpful assistant with a full sandbox.';
 * }
 * ```
 */
import { sandboxFromDriver } from '@flue/runtime';
import type { SandboxDriver, SandboxFactory, ExecutionEnv, FileStat } from '@flue/runtime';
import type { Sandbox as VercelSandbox } from '@vercel/sandbox';

/** A missing path, as an errno-style error the Flue environment reads as not found. */
function notFound(path: string, cause: unknown): Error {
	return Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`, { cause }), {
		code: 'ENOENT',
	});
}

/**
 * Implements SandboxDriver by wrapping the Vercel Sandbox SDK.
 */
class VercelSandboxDriver implements SandboxDriver {
	constructor(private sandbox: VercelSandbox) {}

	async readFile(path: string): Promise<Uint8Array> {
		const buffer = await this.sandbox.fs.readFile(path);
		return new Uint8Array(buffer);
	}

	async writeFile(path: string, content: string | Uint8Array): Promise<void> {
		await this.sandbox.fs.writeFile(path, content);
	}

	async stat(path: string): Promise<FileStat> {
		let stat: Awaited<ReturnType<VercelSandbox['fs']['stat']>>;
		try {
			stat = await this.sandbox.fs.stat(path);
		} catch (error) {
			// The environment answers existence checks from a not-found stat.
			if (!(await this.sandbox.fs.exists(path))) throw notFound(path, error);
			throw error;
		}
		return {
			isFile: stat.isFile(),
			isDirectory: stat.isDirectory(),
			isSymbolicLink: stat.isSymbolicLink(),
			size: stat.size,
			mtime: stat.mtime,
		};
	}

	async readdir(path: string): Promise<string[]> {
		return this.sandbox.fs.readdir(path);
	}

	async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
		await this.sandbox.fs.mkdir(path, options);
	}

	async rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
		await this.sandbox.fs.rm(path, options);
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
		// Vercel's SDK accepts an AbortSignal directly, so we forward both
		// `timeoutMs` (synthesized as a signal) and the caller's `signal`.
		// Compose them with AbortSignal.any so whichever fires first wins:
		//   - timeout-only  → recoverable 124-shape ShellResult.
		//   - caller-only   → rethrow so the host abort propagates.
		//   - both          → if the caller's signal fired, propagate;
		//                     otherwise treat as timeout.
		const timeoutSignal =
			typeof options?.timeoutMs === 'number'
				? AbortSignal.timeout(options.timeoutMs)
				: undefined;
		const callerSignal = options?.signal;
		const signal =
			callerSignal && timeoutSignal
				? AbortSignal.any([callerSignal, timeoutSignal])
				: (callerSignal ?? timeoutSignal);

		try {
			const response = await this.sandbox.runCommand({
				cmd: 'bash',
				args: ['-c', command],
				cwd: options?.cwd,
				env: options?.env,
				signal,
			});
			const [stdout, stderr] = await Promise.all([
				response.stdout({ signal }),
				response.stderr({ signal }),
			]);
			return { stdout, stderr, exitCode: response.exitCode };
		} catch (err) {
			// If the caller's signal fired, rethrow so the host abort wins.
			if (callerSignal?.aborted) throw err;
			const aborted =
				timeoutSignal?.aborted &&
				(err === timeoutSignal.reason ||
					(err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')));
			if (aborted) {
				return {
					stdout: '',
					stderr: `[flue:vercel] Command timed out after ${options?.timeoutMs} milliseconds.`,
					exitCode: 124,
				};
			}
			throw err;
		}
	}
}

/**
 * Create a Flue sandbox factory from an initialized Vercel Sandbox.
 * The user owns the sandbox lifecycle; Flue wraps it into a Sandbox
 * for agent use.
 */
export function vercel(sandbox: VercelSandbox): SandboxFactory {
	return {
		async createSandbox(request): Promise<ExecutionEnv> {
			const sandboxCwd = '/vercel/sandbox';
			const driver = new VercelSandboxDriver(sandbox);
			// `sandboxFromDriver` builds the Pi execution environment over the
			// driver, at `sandboxCwd`.
			return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
		},
	};
}
```

## Required dependencies

This adapter imports from `@vercel/sandbox`, so the user's project needs to
depend on it directly. If their `package.json` does not already list it,
add it:

```bash
npm install @vercel/sandbox@^2.2.1
```

(Use the user's package manager — `pnpm add`, `yarn add`, etc. if their
lockfile indicates a different one.)

## Authentication

Vercel Sandbox uses Vercel's OIDC token system, not a simple API key. The
SDK reads `VERCEL_OIDC_TOKEN` from the environment automatically.

There are two paths, depending on where the sandbox runs:

- **In a Vercel deployment.** No setup needed — the platform injects the
  token automatically.
- **Locally or in a non-Vercel environment.** The user has to link their
  Vercel project and pull a development token:

  ```bash
  npx vercel link
  npx vercel env pull
  ```

  This drops a `.vercel/.env.development.local` (or similar) file with
  `VERCEL_OIDC_TOKEN` populated. For one-shot runs, point `flue run` at it
  with `--env .vercel/.env.development.local` (by default `flue run` loads
  the project's `.env`). `vite dev` and the built server read the shell
  environment (`process.env`), so export the token there for those.

  For non-Vercel CI or other environments where OIDC isn't available, the
  user can use a Vercel access token instead. Direct them to Vercel's
  [authentication docs](https://vercel.com/docs/vercel-sandbox/concepts/authentication)
  for setup — **never invent a token value yourself**.

Tell the user which path applies to them; don't assume.

## Wiring it into an agent

Here's what using this adapter looks like inside a Flue agent. If the
user is already working on an agent that this adapter is meant to plug
into, you can finish that work by wiring the adapter into it. Otherwise,
share this snippet so they can wire it up themselves.

```ts
'use agent';
import { Sandbox } from '@vercel/sandbox';
import { useModel, useSandbox } from '@flue/runtime';
import { vercel } from '../sandboxes/vercel'; // adjust path to match the user's layout

export function Assistant() {
	useModel('anthropic/claude-sonnet-4-6');
	useSandbox(() => ({
		// With `[]` deps, the factory is created once per agent instance, so
		// the Vercel sandbox is created on first use, not on every render.
		async createSandbox(options) {
			const sandbox = await Sandbox.create({ runtime: 'node24' });
			return vercel(sandbox).createSandbox(options);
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
3. Tell the user the next steps: install `@vercel/sandbox` (if you didn't),
   make sure `VERCEL_OIDC_TOKEN` is available at runtime (per the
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
--- a/src/sandboxes/vercel.ts
+++ b/src/sandboxes/vercel.ts
@@ -1,4 +1,4 @@
-// flue-blueprint: sandbox/vercel@1
+// flue-blueprint: sandbox/vercel@2
 /**
  * Vercel Sandbox adapter for Flue.
  *
@@ -28,8 +28,15 @@
  * ```
  */
 import { sandboxFromDriver } from '@flue/runtime';
-import type { SandboxDriver, SandboxFactory, SandboxEnvironments, FileStat } from '@flue/runtime';
+import type { SandboxDriver, SandboxFactory, ExecutionEnv, FileStat } from '@flue/runtime';
 import type { Sandbox as VercelSandbox } from '@vercel/sandbox';
+
+/** A missing path, as an errno-style error the Flue environment reads as not found. */
+function notFound(path: string, cause: unknown): Error {
+	return Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`, { cause }), {
+		code: 'ENOENT',
+	});
+}
 
 /**
  * Implements SandboxDriver by wrapping the Vercel Sandbox SDK.
@@ -37,11 +44,7 @@
 class VercelSandboxDriver implements SandboxDriver {
 	constructor(private sandbox: VercelSandbox) {}
 
-	async readFile(path: string): Promise<string> {
-		return this.sandbox.fs.readFile(path, 'utf8');
-	}
-
-	async readFileBuffer(path: string): Promise<Uint8Array> {
+	async readFile(path: string): Promise<Uint8Array> {
 		const buffer = await this.sandbox.fs.readFile(path);
 		return new Uint8Array(buffer);
 	}
@@ -51,7 +54,14 @@
 	}
 
 	async stat(path: string): Promise<FileStat> {
-		const stat = await this.sandbox.fs.stat(path);
+		let stat: Awaited<ReturnType<VercelSandbox['fs']['stat']>>;
+		try {
+			stat = await this.sandbox.fs.stat(path);
+		} catch (error) {
+			// The environment answers existence checks from a not-found stat.
+			if (!(await this.sandbox.fs.exists(path))) throw notFound(path, error);
+			throw error;
+		}
 		return {
 			isFile: stat.isFile(),
 			isDirectory: stat.isDirectory(),
@@ -63,10 +73,6 @@
 
 	async readdir(path: string): Promise<string[]> {
 		return this.sandbox.fs.readdir(path);
-	}
-
-	async exists(path: string): Promise<boolean> {
-		return this.sandbox.fs.exists(path);
 	}
 
 	async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
@@ -142,11 +148,11 @@
  */
 export function vercel(sandbox: VercelSandbox): SandboxFactory {
 	return {
-		async createSandbox(request): Promise<SandboxEnvironments> {
+		async createSandbox(request): Promise<ExecutionEnv> {
 			const sandboxCwd = '/vercel/sandbox';
 			const driver = new VercelSandboxDriver(sandbox);
-			// `sandboxFromDriver` builds the Pi execution environments over the
-			// driver, one per working directory, based at `sandboxCwd`.
+			// `sandboxFromDriver` builds the Pi execution environment over the
+			// driver, at `sandboxCwd`.
 			return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
 		},
 	};
```
