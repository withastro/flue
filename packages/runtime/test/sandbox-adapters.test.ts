import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { getOrThrow } from '@earendil-works/pi-durable/env';
import { createEditTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import { Bash } from 'just-bash';
import { describe, expect, it, vi } from 'vitest';
import type { BashLike, SandboxFactory } from '../src/sandbox.ts';
import { bash, type SandboxDriver, sandboxFromDriver } from '../src/sandbox.ts';

/** The environment a factory's sandbox builds. */
async function envOf(factory: SandboxFactory) {
	return factory.createSandbox({ id: 'agent-1' });
}

describe('sandboxFromDriver()', () => {
	it('resolves relative paths under the driver working directory when the sandbox reads a file', async () => {
		const readFile = vi.fn(async () => new TextEncoder().encode('scoped'));
		const driver = { readFile } as unknown as SandboxDriver;
		const env = await envOf(sandboxFromDriver(driver, '/home/user/repo'));

		getOrThrow(await env.readTextFile('notes.txt', BACKGROUND_CONTEXT));

		expect(readFile).toHaveBeenCalledWith('/home/user/repo/notes.txt');
	});
});

describe('bash()', () => {
	it('resolves relative paths under the runtime working directory when the sandbox reads a file', async () => {
		const readFileBuffer = vi.fn(async () => new TextEncoder().encode('scoped'));
		const runtime = {
			exec: vi.fn(),
			getCwd: () => '/home/user/repo',
			fs: { readFileBuffer },
		} as unknown as BashLike;
		const env = await envOf(bash(() => runtime));

		expect(getOrThrow(await env.readTextFile('notes.txt', BACKGROUND_CONTEXT))).toBe('scoped');
		expect(readFileBuffer).toHaveBeenCalledWith('/home/user/repo/notes.txt');
	});

	it("runs Pi's write and edit tools, with canonicalPath not_supported, when the runtime has no realpath", async () => {
		const env = await envOf(bash(() => new Bash()));
		// The tools read only `env` from the call's API.
		const api = { env } as unknown as ToolExecutionApi;

		await createWriteTool().execute(
			{ path: 'src/a/notes.txt', content: 'hello world' },
			api,
			BACKGROUND_CONTEXT,
		);
		await createEditTool().execute(
			{ path: 'src/a/notes.txt', edits: [{ oldText: 'world', newText: 'sandbox' }] },
			api,
			BACKGROUND_CONTEXT,
		);

		expect(getOrThrow(await env.readTextFile('src/a/notes.txt', BACKGROUND_CONTEXT))).toBe(
			'hello sandbox',
		);
		const canonical = await env.canonicalPath('src/a/notes.txt', BACKGROUND_CONTEXT);
		expect(canonical.ok ? undefined : canonical.error.code).toBe('not_supported');
	});
});
