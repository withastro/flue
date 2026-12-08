/** Cloudflare Sandbox: the container of the agent's own Durable Object as a SandboxFactory. */

import { SandboxDiedError } from '../errors.ts';
import type { SandboxDriver, SandboxFactory } from '../sandbox.ts';
import { executionEnvFromDriver } from '../sandbox.ts';
import { getDurableObjectContainer } from './runtime.ts';

/**
 * Options of {@link cloudflareSandbox}: the options of `ctx.container.start()`,
 * plus the two the sandbox applies itself.
 */
export type CloudflareSandboxOptions = ContainerStartupOptions & {
	/** How long the container keeps running after the Durable Object becomes inactive. */
	inactivityTimeoutMs?: number;
	/** The sandbox's working directory inside the container. Defaults to `/`. */
	cwd?: string;
};

/** Seconds between the SIGTERM and the SIGKILL that stop a command. */
const KILL_AFTER_SECONDS = 5;

/**
 * Containers whose inactivity timeout is set in the current Durable Object
 * lifetime. `ctx.container` stays one object while the Durable Object runs,
 * and a restarted Durable Object starts without a timeout.
 */
const timeoutApplied = new WeakSet<Container>();

const decoder = new TextDecoder();

/**
 * The container of the agent instance's Durable Object as a
 * {@link SandboxFactory}. Create it in `useSandbox()`'s function, inside the
 * Durable Object:
 *
 * ```ts
 * useSandbox(
 *   () =>
 *     cloudflareSandbox({
 *       image: getDurableObjectContainer().images.sandbox,
 *       enableInternet: true,
 *       inactivityTimeoutMs: 10 * 60 * 1000,
 *     }),
 *   [],
 * );
 * ```
 */
export function cloudflareSandbox(options: CloudflareSandboxOptions): SandboxFactory {
	const { inactivityTimeoutMs, cwd = '/', ...start } = options;
	return {
		createSandbox: () =>
			executionEnvFromDriver(
				containerDriver(
					getDurableObjectContainer(),
					start as ContainerStartupOptions,
					inactivityTimeoutMs,
				),
				cwd,
			),
	};
}

function containerDriver(
	container: Container,
	start: ContainerStartupOptions,
	inactivityTimeoutMs: number | undefined,
): SandboxDriver {
	async function ensureRunning(): Promise<void> {
		if (!container.running) {
			try {
				container.start(start);
			} catch (error) {
				// A concurrent call started it first.
				if (!container.running) throw error;
			}
			timeoutApplied.delete(container);
		}
		if (inactivityTimeoutMs === undefined || timeoutApplied.has(container)) return;
		timeoutApplied.add(container);
		try {
			await container.setInactivityTimeout(inactivityTimeoutMs);
		} catch (error) {
			timeoutApplied.delete(container);
			throw error;
		}
	}

	/** A failed call while the container is stopped is the container's death. */
	function settleFailure(operation: string, error: unknown): never {
		if (!container.running) throw new SandboxDiedError({ operation, reason: 'stopped' });
		throw error;
	}

	/** Runs `argv` to completion and returns its stdout; a nonzero exit throws its stderr. */
	async function run(
		operation: string,
		argv: string[],
		options?: ContainerExecOptions,
	): Promise<ArrayBuffer> {
		const output = await runForOutput(operation, argv, options);
		if (output.exitCode !== 0) throw failure(argv, output);
		return output.stdout;
	}

	async function runForOutput(
		operation: string,
		argv: string[],
		options?: ContainerExecOptions,
	): Promise<ExecOutput> {
		await ensureRunning();
		try {
			const process = await container.exec(argv, options);
			return await process.output();
		} catch (error) {
			return settleFailure(operation, error);
		}
	}

	return {
		async readFile(path) {
			return new Uint8Array(await run('readFile', ['cat', '--', path]));
		},

		async writeFile(path, content) {
			const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
			await run('writeFile', ['tee', '--', path], {
				stdin: new Blob([bytes as Uint8Array<ArrayBuffer>]).stream(),
				stdout: 'ignore',
			});
		},

		async exec(command, options) {
			const signal = options?.signal;
			signal?.throwIfAborted();
			await ensureRunning();
			// GNU `timeout` stops the command's whole process group, at the
			// deadline or when it receives SIGTERM from kill(). A duration of 0
			// means no deadline.
			const seconds = options?.timeoutMs === undefined ? 0 : Math.ceil(options.timeoutMs / 1000);
			let process: ExecProcess;
			try {
				process = await container.exec(
					['timeout', `--kill-after=${KILL_AFTER_SECONDS}`, String(seconds), 'bash', '-c', command],
					{ cwd: options?.cwd, env: options?.env },
				);
			} catch (error) {
				return settleFailure('exec', error);
			}
			// Signaling an exited process raises an uncaught error in the
			// Durable Object, so the abort listener goes once the process exits.
			let exited = false;
			const kill = (): void => {
				if (!exited) process.kill();
			};
			const settled = (): void => {
				exited = true;
				signal?.removeEventListener('abort', kill);
			};
			process.exitCode.then(settled, settled);
			if (signal?.aborted) kill();
			else signal?.addEventListener('abort', kill, { once: true });
			try {
				const output = await process.output();
				return {
					stdout: decoder.decode(output.stdout),
					stderr: decoder.decode(output.stderr),
					exitCode: output.exitCode,
				};
			} catch (error) {
				return settleFailure('exec', error);
			} finally {
				settled();
			}
		},
	};
}

/**
 * The error of a failed file command: its stderr, such as
 * `cat: /workspace/a.txt: No such file or directory`, whose errno wording
 * the file tools classify.
 */
function failure(argv: string[], output: ExecOutput): Error {
	const stderr = decoder.decode(output.stderr).trim();
	return new Error(stderr || `${argv[0]} exited with code ${output.exitCode}`);
}
