import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { getOrThrow } from '@earendil-works/pi-durable/env';
import { describe, expect, it, vi } from 'vitest';
import {
	getDurableObjectContainer,
	getDurableObjectSql,
	runWithCloudflareContext,
} from '../src/cloudflare/runtime.ts';
import { cloudflareSandbox } from '../src/cloudflare/sandbox.ts';
import { SandboxDiedError } from '../src/errors.ts';
import type { SandboxFactory } from '../src/sandbox.ts';

const identity = {
	className: 'FlueAssistantAgent',
	name: 'customer-123',
	id: 'durable-object-id',
};

interface ScriptedOutput {
	stdout?: string;
	stderr?: string;
	exitCode?: number;
}

/**
 * A small explicit fake of `ctx.container`: records starts, inactivity
 * timeouts, and exec calls, and answers each exec with `respond(argv)`.
 */
function fakeContainer(options: {
	running?: boolean;
	respond?: (argv: string[], options?: ContainerExecOptions) => ScriptedOutput;
}) {
	const encoder = new TextEncoder();
	const calls: Array<{ argv: string[]; options?: ContainerExecOptions }> = [];
	const starts: ContainerStartupOptions[] = [];
	const timeouts: Array<number | bigint> = [];
	const state = { running: options.running ?? false };
	const container = {
		get running() {
			return state.running;
		},
		images: { sandbox: 'registry.cloudflare.com/account/sandbox@sha256:abc' },
		start(startOptions: ContainerStartupOptions) {
			starts.push(startOptions);
			state.running = true;
		},
		async setInactivityTimeout(durationMs: number | bigint) {
			timeouts.push(durationMs);
		},
		async exec(argv: string[], execOptions?: ContainerExecOptions) {
			calls.push({ argv, options: execOptions });
			const result = options.respond?.(argv, execOptions) ?? {};
			const output = {
				stdout: encoder.encode(result.stdout ?? '').buffer,
				stderr: encoder.encode(result.stderr ?? '').buffer,
				exitCode: result.exitCode ?? 0,
			};
			return {
				pid: calls.length,
				exitCode: Promise.resolve(output.exitCode),
				output: async () => output,
				kill: vi.fn(),
			};
		},
	};
	return { container: container as unknown as Container, calls, starts, timeouts, state };
}

/** The environment a factory's sandbox builds inside a Durable Object with `container`. */
async function envIn(container: Container, factory: SandboxFactory) {
	const sql = { exec: vi.fn() } as unknown as SqlStorage;
	return runWithCloudflareContext({ identity, sql, container }, () =>
		factory.createSandbox({ id: 'customer-123' }),
	);
}

describe('getDurableObjectSql()', () => {
	it('returns the hosting Durable Object database when code runs inside its context', () => {
		const sql = { exec: vi.fn() } as unknown as SqlStorage;
		const context = {
			identity: {
				className: 'FlueAssistantAgent',
				name: 'customer-123',
				id: 'durable-object-id',
			},
			sql,
		};

		const result = runWithCloudflareContext(context, () => getDurableObjectSql());

		expect(result).toBe(sql);
	});

	it('isolates interleaved Durable Object contexts when asynchronous work overlaps', async () => {
		let resumeFirst: () => void = () => {};
		const firstPaused = new Promise<void>((resolve) => {
			resumeFirst = resolve;
		});
		const identity = {
			className: 'FlueAssistantAgent',
			name: 'customer-123',
			id: 'durable-object-id',
		};
		const firstSql = { exec: vi.fn() } as unknown as SqlStorage;
		const secondSql = { exec: vi.fn() } as unknown as SqlStorage;

		const first = runWithCloudflareContext({ identity, sql: firstSql }, async () => {
			expect(getDurableObjectSql()).toBe(firstSql);
			await firstPaused;
			expect(getDurableObjectSql()).toBe(firstSql);
		});
		const second = runWithCloudflareContext({ identity, sql: secondSql }, async () => {
			expect(getDurableObjectSql()).toBe(secondSql);
			resumeFirst();
			await Promise.resolve();
			expect(getDurableObjectSql()).toBe(secondSql);
		});

		await Promise.all([first, second]);
	});
});

describe('getDurableObjectContainer()', () => {
	it('returns the hosting Durable Object container when code runs inside its context', () => {
		const { container } = fakeContainer({});
		const sql = { exec: vi.fn() } as unknown as SqlStorage;

		const result = runWithCloudflareContext({ identity, sql, container }, () =>
			getDurableObjectContainer(),
		);

		expect(result).toBe(container);
	});
});

describe('cloudflareSandbox()', () => {
	it('starts a stopped container with the start options and sets its inactivity timeout when the sandbox is first used', async () => {
		const { container, starts, timeouts } = fakeContainer({ respond: () => ({ stdout: 'hi' }) });
		const env = await envIn(
			container,
			cloudflareSandbox({
				image: 'cloudflare/debian-trixie',
				entrypoint: ['sleep', 'infinity'],
				enableInternet: false,
				instance: 'standard-1',
				inactivityTimeoutMs: 600_000,
				cwd: '/workspace',
			}),
		);

		getOrThrow(await env.readTextFile('notes.txt', BACKGROUND_CONTEXT));
		getOrThrow(await env.readTextFile('notes.txt', BACKGROUND_CONTEXT));

		expect(starts).toEqual([
			{
				image: 'cloudflare/debian-trixie',
				entrypoint: ['sleep', 'infinity'],
				enableInternet: false,
				instance: 'standard-1',
			},
		]);
		expect(timeouts).toEqual([600_000]);
	});

	it('reads file bytes from cat and resolves relative paths against the root when no cwd is given', async () => {
		const { container, calls } = fakeContainer({
			respond: () => ({ stdout: 'hello from Cloudflare' }),
		});
		const env = await envIn(
			container,
			cloudflareSandbox({ image: 'cloudflare/debian-trixie', enableInternet: false }),
		);

		const text = getOrThrow(await env.readTextFile('notes.txt', BACKGROUND_CONTEXT));

		expect(text).toBe('hello from Cloudflare');
		expect(calls[0]?.argv).toEqual(['cat', '--', '/notes.txt']);
	});

	it('writes file bytes through the standard input of tee when a file is written', async () => {
		const { container, calls } = fakeContainer({});
		const env = await envIn(
			container,
			cloudflareSandbox({
				image: 'cloudflare/debian-trixie',
				enableInternet: false,
				cwd: '/workspace',
			}),
		);

		getOrThrow(
			await env.writeFile('copy.bin', new Uint8Array([0, 255, 128, 65]), BACKGROUND_CONTEXT),
		);

		expect(calls[0]?.argv).toEqual(['tee', '--', '/workspace/copy.bin']);
		expect(calls[0]?.options?.stdout).toBe('ignore');
		const stdin = calls[0]?.options?.stdin as ReadableStream;
		expect(new Uint8Array(await new Response(stdin).arrayBuffer())).toEqual(
			new Uint8Array([0, 255, 128, 65]),
		);
	});

	it('reports not_found when a read targets a missing file', async () => {
		const { container } = fakeContainer({
			respond: () => ({
				stderr: 'cat: /workspace/missing.txt: No such file or directory\n',
				exitCode: 1,
			}),
		});
		const env = await envIn(
			container,
			cloudflareSandbox({
				image: 'cloudflare/debian-trixie',
				enableInternet: false,
				cwd: '/workspace',
			}),
		);

		const result = await env.readTextFile('missing.txt', BACKGROUND_CONTEXT);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe('not_found');
	});

	it('reports a missing path as absent when stat finds no such file', async () => {
		const { container, calls } = fakeContainer({
			respond: () => ({
				stderr: "stat: cannot statx '/workspace/missing.txt': No such file or directory\n",
				exitCode: 1,
			}),
		});
		const env = await envIn(
			container,
			cloudflareSandbox({
				image: 'cloudflare/debian-trixie',
				enableInternet: false,
				cwd: '/workspace',
			}),
		);

		expect(getOrThrow(await env.exists('missing.txt', BACKGROUND_CONTEXT))).toBe(false);
		expect(calls[0]?.argv.at(-1)).toContain("'/workspace/missing.txt'");
	});

	it('runs a command under timeout with its deadline, cwd, and env when a command executes', async () => {
		const { container, calls } = fakeContainer({
			respond: () => ({ stdout: 'done', stderr: 'warning', exitCode: 3 }),
		});
		const env = await envIn(
			container,
			cloudflareSandbox({
				image: 'cloudflare/debian-trixie',
				enableInternet: false,
				cwd: '/workspace',
			}),
		);
		const output: Array<[string, string]> = [];

		const result = getOrThrow(
			await env.exec(
				'pnpm test',
				{
					cwd: '/workspace/check',
					env: { NODE_ENV: 'test' },
					timeout: 12,
					onOutput: (text, _context, info) => output.push([info.stream, text]),
				},
				BACKGROUND_CONTEXT,
			),
		);

		expect(result.exitCode).toBe(3);
		expect(output).toEqual([
			['stdout', 'done'],
			['stderr', 'warning'],
		]);
		expect(calls[0]).toEqual({
			argv: ['timeout', '--kill-after=5', '12', 'bash', '-c', 'pnpm test'],
			options: { cwd: '/workspace/check', env: { NODE_ENV: 'test' } },
		});
	});

	it('kills the running command when the caller aborts', async () => {
		let exit: (code: number) => void = () => {};
		const exitCode = new Promise<number>((resolve) => {
			exit = resolve;
		});
		let markStarted: () => void = () => {};
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const kill = vi.fn(() => exit(124));
		const container = {
			running: true,
			async exec() {
				markStarted();
				return {
					pid: 7,
					exitCode,
					output: async () => ({
						stdout: new ArrayBuffer(0),
						stderr: new ArrayBuffer(0),
						exitCode: await exitCode,
					}),
					kill,
				};
			},
		} as unknown as Container;
		const env = await envIn(
			container,
			cloudflareSandbox({ image: 'cloudflare/debian-trixie', enableInternet: false }),
		);
		const controller = new AbortController();

		const running = env.exec(
			'sleep 600',
			undefined,
			withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
		);
		await started;
		controller.abort('stop during execution');

		const result = await running;
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe('aborted');
		expect(kill).toHaveBeenCalledTimes(1);
	});

	it('fails a command as shell_unavailable with SandboxDiedError when the container stops mid-exec', async () => {
		const state = { running: true };
		const container = {
			get running() {
				return state.running;
			},
			async exec() {
				return {
					pid: 7,
					exitCode: new Promise<number>(() => {}),
					output: async () => {
						state.running = false;
						throw new Error('Container exited');
					},
					kill: vi.fn(),
				};
			},
		} as unknown as Container;
		const env = await envIn(
			container,
			cloudflareSandbox({ image: 'cloudflare/debian-trixie', enableInternet: false }),
		);

		const result = await env.exec('sleep 600', undefined, BACKGROUND_CONTEXT);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe('shell_unavailable');
			expect(result.error.cause).toBeInstanceOf(SandboxDiedError);
			expect(result.error.cause).toMatchObject({ meta: { operation: 'exec', reason: 'stopped' } });
		}
	});
});
