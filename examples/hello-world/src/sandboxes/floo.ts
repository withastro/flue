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
