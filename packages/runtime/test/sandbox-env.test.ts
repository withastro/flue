import { spawn } from 'node:child_process';
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { type ExecutionEnv, getOrThrow } from '@earendil-works/pi-durable/env';
import { createEnvConformance, createExpectAssertions } from '@earendil-works/pi-durable/testing';
import { describe, expect, it } from 'vitest';
import type { SandboxDriver, ShellResult } from '../src/sandbox.ts';
import { executionEnvFromDriver } from '../src/sandbox.ts';

/** A `SandboxDriver` over the local file system and `sh -c`, as a remote adapter would expose them. */
function createNodeDriver(): SandboxDriver {
	return {
		readFile: async (path) => new Uint8Array(await readFile(path)),
		writeFile: (path, content) => writeFile(path, content),
		async stat(path) {
			// Flue's stat convention: the symlink flag of the path itself, the kind and size of what it points to.
			const link = await lstat(path);
			const target = link.isSymbolicLink() ? await stat(path) : link;
			return {
				isFile: target.isFile(),
				isDirectory: target.isDirectory(),
				isSymbolicLink: link.isSymbolicLink(),
				size: target.size,
				mtime: target.mtime,
			};
		},
		readdir: (path) => readdir(path),
		async mkdir(path, options) {
			await mkdir(path, options);
		},
		rm: (path, options) => rm(path, options),
		exec(command, options) {
			return new Promise<ShellResult>((resolve, reject) => {
				const child = spawn('sh', ['-c', command], {
					cwd: options?.cwd,
					env: { ...process.env, ...options?.env },
					stdio: ['ignore', 'pipe', 'pipe'],
				});
				let stdout = '';
				let stderr = '';
				child.stdout.setEncoding('utf8');
				child.stderr.setEncoding('utf8');
				child.stdout.on('data', (chunk: string) => {
					stdout += chunk;
				});
				child.stderr.on('data', (chunk: string) => {
					stderr += chunk;
				});
				const onAbort = () => child.kill('SIGKILL');
				options?.signal?.addEventListener('abort', onAbort, { once: true });
				child.on('error', reject);
				child.on('close', (code) => {
					options?.signal?.removeEventListener('abort', onAbort);
					resolve({ stdout, stderr, exitCode: code ?? 1 });
				});
			});
		},
	};
}

async function withTempEnv(use: (env: ExecutionEnv) => Promise<void>): Promise<void> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'flue-pi-env-')));
	try {
		await use(executionEnvFromDriver(createNodeDriver(), dir));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * Conformance cases the driver contract cannot satisfy: a `SandboxDriver` has no
 * change notification, so `watch` reports `not_supported`.
 */
function unsupported(name: string): boolean {
	return name.startsWith('watch ');
}

describe('executionEnvFromDriver()', () => {
	describe('Pi env conformance', () => {
		const cases = createEnvConformance({
			assertions: createExpectAssertions(expect),
			withEnv: withTempEnv,
		});
		for (const conformanceCase of cases) {
			if (unsupported(conformanceCase.name)) continue;
			it(conformanceCase.name, conformanceCase.run, conformanceCase.timeoutMs);
		}
	});

	it('maps a driver failure to a FileError by its message when no errno code is forwarded', async () => {
		const driver = {
			...createNodeDriver(),
			readFile: async () => {
				throw new Error('provider: No such file or directory');
			},
			stat: async () => {
				throw new Error('provider: Is a directory');
			},
		};
		const env = executionEnvFromDriver(driver, '/work');
		const read = await env.readTextFile('missing.txt', BACKGROUND_CONTEXT);
		expect(read.ok).toBe(false);
		if (!read.ok) {
			expect(read.error.code).toBe('not_found');
			expect(read.error.path).toBe('/work/missing.txt');
		}
		const info = await env.fileInfo('dir', BACKGROUND_CONTEXT);
		expect(info.ok).toBe(false);
		if (!info.ok) expect(info.error.code).toBe('is_directory');
	});

	it('answers exists with false when the driver stat rejects with not found', async () => {
		const driver = {
			...createNodeDriver(),
			stat: async () => {
				throw new Error('provider: No such file or directory');
			},
		};
		const env = executionEnvFromDriver(driver, '/work');

		const exists = await env.exists('missing.txt', BACKGROUND_CONTEXT);

		expect(exists).toEqual({ ok: true, value: false });
	});

	it('returns the stat failure from exists when the driver stat rejects with a provider-level not found', async () => {
		const driver = {
			...createNodeDriver(),
			stat: async () => {
				throw new Error('404 Not Found: sandbox sbx_123 has expired');
			},
		};
		const env = executionEnvFromDriver(driver, '/work');

		const exists = await env.exists('notes.txt', BACKGROUND_CONTEXT);

		expect(exists.ok ? undefined : exists.error.code).toBe('unknown');
	});

	it('describes a symlink from the shell stat when the driver has no stat', async () => {
		const driver: SandboxDriver = {
			readFile: async () => new Uint8Array(),
			writeFile: async () => {},
			// GNU `stat -c '%f %s %Y'` of the link, then of its target.
			exec: async () => ({
				stdout: 'a1ff 9 1700000000\n81a4 5 1700000001\n',
				stderr: '',
				exitCode: 0,
			}),
		};
		const env = executionEnvFromDriver(driver, '/work');

		const info = getOrThrow(await env.fileInfo('link', BACKGROUND_CONTEXT));

		expect(info).toEqual({
			name: 'link',
			path: '/work/link',
			kind: 'symlink',
			size: 5,
			mtimeMs: 1_700_000_001_000,
		});
	});

	it('disposes the driver when the environment is cleaned up', async () => {
		let disposed = 0;
		const driver = {
			...createNodeDriver(),
			dispose: () => {
				disposed++;
			},
		};
		const env = executionEnvFromDriver(driver, '/work');

		await env.cleanup(BACKGROUND_CONTEXT);

		expect(disposed).toBe(1);
	});

	it('keeps the later content when a write is aborted while the driver is still writing', async () => {
		const files = new Map<string, string | Uint8Array>();
		let firstWriteLanded: Promise<void> | undefined;
		const driver = {
			...createNodeDriver(),
			readFile: async (path: string) => {
				const content = files.get(path);
				if (content === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
				return typeof content === 'string' ? new TextEncoder().encode(content) : content;
			},
			writeFile: async (path: string, content: string | Uint8Array) => {
				if (firstWriteLanded === undefined) {
					firstWriteLanded = new Promise<void>((resolve) => setTimeout(resolve, 20));
					await firstWriteLanded;
				}
				files.set(path, content);
			},
		};
		const env = executionEnvFromDriver(driver, '/work');
		const controller = new AbortController();

		const first = env.writeFile(
			'notes.txt',
			'v1',
			withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
		);
		controller.abort();
		const aborted = await first;
		getOrThrow(await env.writeFile('notes.txt', 'v2', BACKGROUND_CONTEXT));
		await firstWriteLanded;

		expect(aborted.ok ? undefined : aborted.error.code).toBe('aborted');
		expect(getOrThrow(await env.readTextFile('notes.txt', BACKGROUND_CONTEXT))).toBe('v2');
	});

	it('settles exec with a timeout error on time when the driver honors neither timeoutMs nor signal', async () => {
		let settleOrphan: ((result: ShellResult) => void) | undefined;
		const driver = {
			...createNodeDriver(),
			exec: () =>
				new Promise<ShellResult>((resolve) => {
					settleOrphan = resolve;
				}),
		};
		const env = executionEnvFromDriver(driver, '/work');
		const result = await env.exec('sleep 60', { timeout: 0.05 }, BACKGROUND_CONTEXT);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe('timeout');
		settleOrphan?.({ stdout: '', stderr: '', exitCode: 0 });
	});

	it('spills the complete output to a temp file when it crosses the spill thresholds', async () => {
		await withTempEnv(async (env) => {
			const result = getOrThrow(
				await env.exec(
					['sh', '-c', 'printf "a\\nb\\nc\\n"; printf err >&2'],
					{ spill: { afterBytes: 1_000_000, afterLines: 2 } },
					BACKGROUND_CONTEXT,
				),
			);
			expect(result.exitCode).toBe(0);
			const spillPath = result.spillPath ?? '';
			expect(spillPath).not.toBe('');
			expect(getOrThrow(await env.readTextFile(spillPath, BACKGROUND_CONTEXT))).toBe(
				'a\nb\nc\nerr',
			);
			await rm(spillPath.replace(/\/[^/]*$/, ''), { recursive: true, force: true });
		});
	});
});
