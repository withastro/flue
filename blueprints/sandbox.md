---
{
  "kind": "sandbox",
  "version": 2,
  "root": true
}
---

# Generic Sandbox Adapter

## Goal

You are an AI coding agent being asked to build a Flue **sandbox** adapter
for a provider that Flue does not have a built-in blueprint for. The deliverable
is one file in the user's project that exports a `SandboxFactory` for the
provider, satisfying Flue's published contract.

There's no fixed procedure for getting there — your provider's shape (typed
SDK, multiple packages, HTTP-only, CLI-driven, something else) will dictate
most of how you implement it. The notes below are the things you can't
reasonably infer from the contract or the worked example.

## Starting point

The user invoked `flue add sandbox <url>` or `flue update sandbox <url>` with
this argument as their starting point for the provider's documentation:

`{{URL}}`

It's user-provided and was passed through verbatim — it might be the docs
root, an SDK reference, a GitHub repo, a marketing page, or something less
useful. Treat it as a hint, not a verified docs link, and use your judgment
on where to go from there to collect the necessary information to complete your goal.

For an update, inspect the user's current adapter before editing. Compare it
with this refreshed complete guide, the provider's current primary sources,
and the current Flue contract. Infer which changes are relevant, apply only
those changes, preserve project-specific customizations, and update the primary
file's `flue-blueprint` marker only after the adapter conforms. A URL blueprint
has no provider-specific historical diff; do not assume the CLI compared or
modified the implementation.

## The contract

An agent's sandbox is Pi Durable's execution environment: Pi's
`ExecutionEnv` (`@earendil-works/pi-durable/env`, re-exported from
`@flue/runtime`), the file and shell surface Pi's `read`, `write`, `edit`, and `bash` tools run
against and that `sandbox: true` tools receive as `sandbox`. A
`SandboxFactory` creates the sandbox's environment when the agent instance
first uses it:

```ts
interface SandboxFactory {
	/** On first use; `id` is the instance id. */
	createSandbox(options: { id: string }): ExecutionEnv | Promise<ExecutionEnv>;
}
```

Do not implement `ExecutionEnv` yourself. Implement `SandboxDriver`
(`readFile`, `writeFile`, and `exec`, plus optional `stat`, `readdir`,
`mkdir`, `rm`, and `dispose`; paths are absolute by the time they reach a
driver) and let `sandboxFromDriver(driver, cwd)` build the environment: it
returns a `SandboxFactory` whose environment serves Pi's streaming,
positional, and temp-file operations from the driver's whole-file calls, owns
caller-facing abort and the `exec` deadline, and resolves relative paths
against `cwd`. `readFile` returns the file's bytes. Omit `stat`, `readdir`,
`mkdir`, and `rm` unless the provider has a native file API for them: the
environment runs an omitted one through `exec`, which assumes a POSIX shell
and GNU coreutils in the sandbox. `dispose()`, when present, runs when the
environment is cleaned up; close the provider connection there. There is no
`exists`: the environment answers existence checks from `stat`, so a `stat`
of a missing path must reject
with an error it reads as not found (`code: 'ENOENT'`, or, with no `code`,
a message containing `No such file or directory`); any other `stat` failure
is an error, including a provider's own "not found" for something other than
the file. An adapter that must do async work first (connect,
discover the home directory) wraps it:

```ts
export function provider(client: ProviderClient): SandboxFactory {
	return {
		async createSandbox(request) {
			const cwd = await client.homeDirectory();
			return sandboxFromDriver(new ProviderDriver(client), cwd).createSandbox(request);
		},
	};
}
```

## References

Read these before writing code.

- **Contract** (the `SandboxFactory` / `SandboxDriver` types and
  `sandboxFromDriver`): the `@flue/runtime` type declarations in the user's
  `node_modules`, and `https://flueframework.com/docs/reference/sandbox-api/index.md`.
- **Worked example** (the Daytona adapter — one example of a finished
  adapter; your provider's shape may be quite different):
  `https://flueframework.com/cli/blueprints/daytona.md`

## Flue-specific conventions

These are the things that aren't obvious from the contract or the example.

- **File location.** Select the first existing source directory in this order:
  `<root>/.flue/`, `<root>/src/`, then `<root>/`. Write the adapter to
  `<source-dir>/sandboxes/<name>.ts`. Its first generated line must be
  `// flue-blueprint: sandbox/<provider>@2`, replacing `<provider>` with the
  selected provider slug. Ask the user if their layout is unusual.
- **Imports.** The published surface is `@flue/runtime`. Don't import
  from `@flue/runtime/internal` or any other internal path.
- **Cancellation.** `SandboxDriver.exec()` receives `timeoutMs` in milliseconds
  (primary) and optionally `signal`. Always forward `timeoutMs` to the provider's
  native timeout option when one exists, converting units and rounding up when
  the provider has coarser granularity — that's how the `bash` tool stops a
  command. Forward `signal` only if the provider has a real cancellation
  primitive (`AbortSignal`, process kill, cancel token); otherwise leave it
  alone. The environment built on the driver settles promptly on abort or
  deadline either way and treats a still-running command as an orphan.
- **Liveness.** When the provider's transport leaves in-flight calls pending
  forever after the sandbox dies, poll a cheap status read while a call is
  pending and reject with `SandboxDiedError` (from `@flue/runtime`) once the
  sandbox is gone. There is no per-command deadline in the contract.
- **`rm` flags.** The environment always passes explicit `recursive` and
  `force` booleans. When the provider's delete API has no equivalent, omit
  `rm` so the environment runs it through `exec` rather than rejecting.
- **Credentials.** If the provider needs secrets at runtime, never invent
  values for them. Let the project's conventions (`AGENTS.md`, an existing
  `.env` / `.dev.vars`, a secret manager, CI vars, etc.) decide where they
  belong, and ask the user only if nothing in the project gives a clear
  signal. For local one-shot runs, `flue run` loads the project's `.env` by
  default and `--env <file>` selects one alternate `.env`-format file;
  `vite dev` and the built server read the shell environment (`process.env`).

## Wrapping up

- Typecheck the project (`npx tsc --noEmit` is safe). Fix anything you broke.
- If the user is mid-task on an agent that this adapter is meant to plug
  into, finish that wiring. Otherwise share a small snippet showing how to
  wire it up — call `useSandbox(sandbox)` once in the agent's function
  body with a factory created at module scope (a static sandbox can never
  change, and an inline one is a new value at every render), or
  `useSandbox(() => factory, deps)` when the factory reads render values, and
  export the capitalized agent function from a module whose first statement
  is the `'use agent';` directive.
- Tell the user what commands to run next: any new deps you added, any env
  vars they need to set, and `flue run <path-to-the-agent-module> --message "..."`
  (or `vite dev` for the full application).

## Hard rules

- Never invent API keys, tokens, or secrets.
- Don't modify files outside the adapter path you've chosen unless the
  user agreed (e.g. `package.json` to add a dep).
- The published surface is `@flue/runtime`. Don't import from
  `@flue/runtime/internal` or anywhere else.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.

### Version 2 — 2026-11-18

Flue's sandbox contract changed. `SandboxFactory.createSandbox()` returns Pi's `ExecutionEnv` directly, and `SandboxEnvironments` is gone. `SandboxDriver` has seven methods: `readFile` returns the file's bytes, in place of the string `readFile` and `readFileBuffer`, and `exists` is gone. The environment answers existence checks from `stat`, so `stat` rejects a missing path with an error Flue reads as not found (`code: 'ENOENT'`, or, with no `code`, a message containing `No such file or directory`); any other `stat` failure propagates. Upgrade `@flue/runtime` to the version with this contract. The diff shows the change on an illustrative adapter; apply the same change to the user's adapter, whatever its provider calls.

```diff
--- a/src/sandboxes/provider.ts
+++ b/src/sandboxes/provider.ts
@@ -1,4 +1,4 @@
-// flue-blueprint: sandbox/provider@1
+// flue-blueprint: sandbox/provider@2
 import { sandboxFromDriver } from '@flue/runtime';
-import type { FileStat, SandboxDriver, SandboxEnvironments, SandboxFactory } from '@flue/runtime';
+import type { ExecutionEnv, FileStat, SandboxDriver, SandboxFactory } from '@flue/runtime';
 
@@ -10,10 +10,6 @@ class ProviderDriver implements SandboxDriver {
 	constructor(private client: ProviderClient) {}
 
-	async readFile(path: string): Promise<string> {
-		return this.client.readText(path);
-	}
-
-	async readFileBuffer(path: string): Promise<Uint8Array> {
+	async readFile(path: string): Promise<Uint8Array> {
 		return this.client.readBytes(path);
 	}
 
@@ -30,9 +26,16 @@ class ProviderDriver implements SandboxDriver {
 	async stat(path: string): Promise<FileStat> {
-		const info = await this.client.stat(path);
+		let info: ProviderFileInfo;
+		try {
+			info = await this.client.stat(path);
+		} catch (error) {
+			// The environment answers existence checks from a not-found stat.
+			if (error instanceof ProviderNotFoundError) {
+				throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`), {
+					code: 'ENOENT',
+				});
+			}
+			throw error;
+		}
 		return { isFile: info.isFile, isDirectory: info.isDirectory, size: info.size };
 	}
-
-	async exists(path: string): Promise<boolean> {
-		return this.client.exists(path);
-	}
 
@@ -60,7 +55,7 @@ class ProviderDriver implements SandboxDriver {
 export function provider(client: ProviderClient): SandboxFactory {
 	return {
-		async createSandbox(request): Promise<SandboxEnvironments> {
+		async createSandbox(request): Promise<ExecutionEnv> {
 			const cwd = await client.homeDirectory();
 			return sandboxFromDriver(new ProviderDriver(client), cwd).createSandbox(request);
 		},
```
