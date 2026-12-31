/**
 * Daytona adapter for Flue.
 *
 * Wraps an already-initialized Daytona v2 sandbox into Flue's SandboxFactory
 * interface. The user creates and configures the sandbox using the Daytona
 * SDK directly — Flue just adapts it: the driver below implements the
 * remote-sandbox contract, and `sandboxFromDriver` serves Pi's `ExecutionEnv`
 * (the agent's `read`/`write`/`edit`/`bash` tools and the `sandbox` that
 * `sandbox: true` tools receive) on top of it.
 *
 * @example
 * ```typescript
 * 'use agent';
 * import { Daytona } from '@daytona/sdk';
 * import { type SandboxFactory, useModel, useSandbox } from '@flue/runtime';
 * import { daytona } from './sandboxes/daytona';
 *
 * // Module scope: each agent instance creates its sandbox once, on first use.
 * const daytonaSandbox: SandboxFactory = {
 *   async createSandbox(options) {
 *     const client = new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
 *     // Daytona gives up on a create it cannot place within two minutes.
 *     const sandbox = await client.v2.create({ createTimeoutSeconds: 120, waitSeconds: 130 });
 *     try {
 *       if (sandbox.state !== 'started') await sandbox.wait();
 *       return await daytona(sandbox).createSandbox(options);
 *     } catch (error) {
 *       // A failed attempt leaves nothing queued or running.
 *       await sandbox.delete().catch(() => {});
 *       throw error;
 *     }
 *   },
 * };
 *
 * export function MyAgent() {
 *   useModel('anthropic/claude-sonnet-4-6');
 *   useSandbox(daytonaSandbox);
 *   return 'You have a Daytona sandbox.';
 * }
 * ```
 */

import type { Sandbox as DaytonaSandbox } from '@daytona/sdk/v2';
import type { FileStat, SandboxDriver, SandboxFactory } from '@flue/runtime';
import { sandboxFromDriver } from '@flue/runtime';

// ─── DaytonaSandboxDriver ──────────────────────────────────────────────────────

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Implements SandboxDriver by wrapping Daytona's TypeScript SDK.
 */
class DaytonaSandboxDriver implements SandboxDriver {
	constructor(private sandbox: DaytonaSandbox) {}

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
		// The Daytona SDK does not expose symlink information, so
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
 * Create a Flue sandbox factory from an initialized Daytona v2 sandbox.
 *
 * The user creates the sandbox using the Daytona SDK directly, then
 * passes it here. Flue wraps it into the agent's execution environment,
 * rooted at the directory the sandbox's commands start in.
 *
 * @param sandbox - An initialized Daytona v2 Sandbox instance.
 */
export function daytona(sandbox: DaytonaSandbox): SandboxFactory {
	return {
		async createSandbox(options) {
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
			return sandboxFromDriver(driver, sandboxCwd).createSandbox(options);
		},
	};
}
