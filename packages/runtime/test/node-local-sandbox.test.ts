import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
	type ExecutionEnv,
	getOrThrow,
	type ShellExecOptions,
} from '@earendil-works/pi-durable/env';
import { describe, expect, it } from 'vitest';
import { local } from '../src/node/index.ts';
import type { SandboxFactory } from '../src/sandbox.ts';

/** The environment a factory's sandbox builds. */
async function envOf(factory: SandboxFactory) {
	return factory.createSandbox({ id: 'agent-1' });
}

/** Incidental plumbing: run a shell command and collect its output per stream. */
async function run(
	env: ExecutionEnv,
	command: string,
	options: Omit<ShellExecOptions, 'onOutput'> = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	let stdout = '';
	let stderr = '';
	const result = getOrThrow(
		await env.exec(
			command,
			{
				...options,
				onOutput: (text, _context, info) => {
					if (info.stream === 'stdout') stdout += text;
					else stderr += text;
				},
			},
			BACKGROUND_CONTEXT,
		),
	);
	return { stdout, stderr, exitCode: result.exitCode };
}

const PRINT_CWD = `${JSON.stringify(process.execPath)} -e 'process.stdout.write(process.cwd())'`;

describe('local()', () => {
	it('runs at local({ cwd }) with the sandbox env when local() receives a cwd and env', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'flue-local-base-cwd-'));
		await mkdir(join(directory, 'workspace'));
		try {
			const env = await local({
				cwd: join(directory, 'workspace'),
				env: { FLUE_LOCAL_TEST_TAG: 'shared' },
			}).createSandbox({ id: 'agent-1' });

			await expect(run(env, PRINT_CWD)).resolves.toEqual({
				stdout: await realpath(join(directory, 'workspace')),
				stderr: '',
				exitCode: 0,
			});
			await expect(run(env, 'printf %s "$FLUE_LOCAL_TEST_TAG"')).resolves.toMatchObject({
				stdout: 'shared',
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('inherits shell-essential variables but omits non-allowlisted host secrets when local() receives no env overrides', async () => {
		const previousPath = process.env.PATH;
		const previousSecret = process.env.FLUE_LOCAL_TEST_SECRET;
		process.env.PATH = '/flue-test-bin';
		process.env.FLUE_LOCAL_TEST_SECRET = 'host-secret';
		try {
			const env = await envOf(local());

			await expect(
				run(
					env,
					`${JSON.stringify(process.execPath)} -e 'process.stdout.write(JSON.stringify({ PATH: process.env.PATH, secret: process.env.FLUE_LOCAL_TEST_SECRET ?? null }))'`,
				),
			).resolves.toEqual({
				stdout: JSON.stringify({ PATH: '/flue-test-bin', secret: null }),
				stderr: '',
				exitCode: 0,
			});
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			if (previousSecret === undefined) delete process.env.FLUE_LOCAL_TEST_SECRET;
			else process.env.FLUE_LOCAL_TEST_SECRET = previousSecret;
		}
	});

	it('layers per-command variables over sandbox variables when exec receives env overrides', async () => {
		const env = await envOf(
			local({
				env: { FLUE_LOCAL_TEST_LAYER: 'sandbox', FLUE_LOCAL_TEST_BASE: 'base' },
			}),
		);

		await expect(
			run(
				env,
				`${JSON.stringify(process.execPath)} -e 'process.stdout.write(JSON.stringify({ layer: process.env.FLUE_LOCAL_TEST_LAYER, base: process.env.FLUE_LOCAL_TEST_BASE }))'`,
				{ env: { FLUE_LOCAL_TEST_LAYER: 'command' } },
			),
		).resolves.toEqual({
			stdout: JSON.stringify({ layer: 'command', base: 'base' }),
			stderr: '',
			exitCode: 0,
		});
	});
});
