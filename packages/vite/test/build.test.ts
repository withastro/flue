import { type ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { build, type InlineConfig, preview } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import type { FlueVitePluginApi } from '../src/index.ts';
import { flue } from '../src/index.ts';
import {
	BASIC_APP_MODULE,
	basicNodeProjectFiles,
	createFixture,
	ECHO_AGENT_MODULE,
	type Fixture,
	getAvailablePort,
	readStreamUntil,
	TEST_MODEL_MODULE,
	waitFor,
} from './helpers/fixture.ts';

const fixtures: Fixture[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise((resolve) => child.once('exit', resolve));
			child.kill('SIGTERM');
			await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
		}
	}
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function fixtureOf(files: Record<string, string>): Fixture {
	const fixture = createFixture(files);
	fixtures.push(fixture);
	return fixture;
}

async function buildFixture(fixture: Fixture) {
	const plugins = flue();
	await build({
		root: fixture.root,
		configFile: false,
		logLevel: 'error',
		plugins,
	});
	return plugins;
}

describe('vite build (node target)', () => {
	it('serves mounted routes and answers agent prompts when the built dist/server.mjs starts', async () => {
		const fixture = fixtureOf(basicNodeProjectFiles());
		const plugins = await buildFixture(fixture);

		const serverPath = path.join(fixture.root, 'dist', 'server.mjs');
		expect(fs.existsSync(serverPath)).toBe(true);
		expect(fs.existsSync(`${serverPath}.map`)).toBe(true);
		// The non-listening application chunk, for artifact-based consumers
		// (`vite preview`, custom hosts).
		expect(fs.existsSync(path.join(fixture.root, 'dist', 'app.mjs'))).toBe(true);

		// The plugin api exposes the resolved project + scan results.
		const core = plugins.find((plugin) => plugin.name === 'flue');
		const api = core?.api as FlueVitePluginApi;
		expect(api.resolved).toBeDefined();
		expect(api.resolved?.target).toBe('node');
		expect(api.resolved?.project.app).toBe(path.join(fixture.root, 'src', 'app.ts'));
		expect(api.resolved?.agents.map((agent) => agent.agentName)).toEqual(['echo']);

		const port = await getAvailablePort();
		const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port) };
		delete env.FORCE_COLOR; // known env leak issue when spawning processes
		const child = spawn(process.execPath, [serverPath], {
			cwd: fixture.root,
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		children.push(child);
		let output = '';
		child.stdout?.on('data', (data) => {
			output += String(data);
		});
		child.stderr?.on('data', (data) => {
			output += String(data);
		});

		const baseUrl = `http://127.0.0.1:${port}`;
		await waitFor(
			async () => {
				const response = await fetch(`${baseUrl}/api/ping`);
				return response.ok;
			},
			{ description: `server.mjs to listen (output so far: ${output})` },
		);

		// Mounted custom route.
		const ping = await fetch(`${baseUrl}/api/ping`);
		expect(await ping.text()).toBe('pong');

		// Agent prompt admission (202) on the mounted agent route.
		const admitted = await fetch(`${baseUrl}/agents/echo/conv-1`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: { kind: 'user', body: 'hi there' } }),
		});
		expect(admitted.status).toBe(202);
		const admission = (await admitted.json()) as { submissionId: number };

		// The settled reply comes from the fixture's offline fake provider.
		const settled = await fetch(
			`${baseUrl}/agents/echo/conv-1/submissions/${admission.submissionId}?wait=30`,
		);
		expect(await settled.json()).toMatchObject({
			status: 'done',
			text: 'Hello from the fake model.',
		});

		// The conversation snapshot carries the delivered message.
		const snapshot = await fetch(`${baseUrl}/agents/echo/conv-1`);
		expect(await snapshot.text()).toContain('hi there');

		// Graceful SIGTERM shutdown (exit code 143 per the entry's handler).
		const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
		child.kill('SIGTERM');
		const code = await exited;
		expect(code).toBe(143);
	}, 120_000);

	it('ships only the listed built-in providers and still answers custom-provider prompts when providers is set', async () => {
		const fixture = fixtureOf(basicNodeProjectFiles());
		await build({
			root: fixture.root,
			configFile: false,
			logLevel: 'error',
			plugins: flue({ providers: ['anthropic'] }),
		});

		const serverPath = path.join(fixture.root, 'dist', 'server.mjs');
		const distDir = path.join(fixture.root, 'dist');
		const bundle = fs
			.readdirSync(distDir)
			.filter((name) => name.endsWith('.mjs'))
			.map((name) => fs.readFileSync(path.join(distDir, name), 'utf8'))
			.join('\n');
		// The selected provider's catalog is in the artifact; unselected
		// catalogs (and the all-built-ins default) are not.
		expect(bundle).toContain('claude-haiku-4-5');
		expect(bundle).not.toContain('mistral-large');
		expect(bundle).not.toContain('registerDefaultProviders');
		// Tripwire for earendil-works/pi#6851: nothing may drag pi's compat
		// entrypoint (unique export: registerFauxProvider) or the full builtin
		// set (unique export: getBuiltinProviders) back into a selective build.
		expect(bundle).not.toContain('registerFauxProvider');
		expect(bundle).not.toContain('getBuiltinProviders');
		// Sandboxes are opt-in: a project whose agents declare none must not
		// carry just-bash (or its turndown/DOM dependencies) in the artifact.
		expect(bundle).not.toContain('/just-bash/');
		expect(bundle).not.toContain('TurndownService');

		// The entry still boots and the fixture's custom (setProvider) provider
		// serves prompts — the narrowed built-in set does not affect it.
		const port = await getAvailablePort();
		const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port) };
		delete env.FORCE_COLOR;
		const child = spawn(process.execPath, [serverPath], {
			cwd: fixture.root,
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		children.push(child);
		let output = '';
		child.stdout?.on('data', (data) => {
			output += String(data);
		});
		child.stderr?.on('data', (data) => {
			output += String(data);
		});

		const baseUrl = `http://127.0.0.1:${port}`;
		await waitFor(
			async () => {
				const response = await fetch(`${baseUrl}/api/ping`);
				return response.ok;
			},
			{ description: `server.mjs to listen (output so far: ${output})` },
		);

		const admitted = await fetch(`${baseUrl}/agents/echo/conv-providers`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: { kind: 'user', body: 'hi there' } }),
		});
		expect(admitted.status).toBe(202);
		const streamed = await waitFor(
			async () => {
				const stream = await fetch(`${baseUrl}/agents/echo/conv-providers`);
				if (stream.status !== 200) return false;
				return readStreamUntil(stream, (body) => body.includes('Hello from the fake model.'));
			},
			{
				timeoutMs: 30_000,
				description: `the assistant reply in the conversation stream (output: ${output})`,
			},
		);
		expect(streamed).toContain('hi there');
	}, 120_000);

	it("keeps a dependency's subpath imports external when the project lists it", async () => {
		const fixture = fixtureOf({
			...basicNodeProjectFiles(),
			'package.json': JSON.stringify({ type: 'module', dependencies: { 'fake-dep': '1.0.0' } }),
			'node_modules/fake-dep/package.json': JSON.stringify({
				name: 'fake-dep',
				version: '1.0.0',
				type: 'module',
				exports: { '.': './index.js', './sub': './sub.js' },
			}),
			'node_modules/fake-dep/index.js': "export const root = 'fake-dep root';\n",
			'node_modules/fake-dep/sub.js': "export const sub = 'fake-dep subpath body';\n",
			'src/app.ts': `import { root } from 'fake-dep';\nimport { sub } from 'fake-dep/sub';\nconsole.log(root, sub);\n${BASIC_APP_MODULE}`,
		});
		await buildFixture(fixture);

		const distDir = path.join(fixture.root, 'dist');
		const bundle = fs
			.readdirSync(distDir)
			.filter((name) => name.endsWith('.mjs'))
			.map((name) => fs.readFileSync(path.join(distDir, name), 'utf8'))
			.join('\n');
		expect(bundle).toMatch(/from\s*["']fake-dep\/sub["']/);
		expect(bundle).not.toContain('fake-dep subpath body');
	}, 120_000);

	it('bundles an installed package with its own nested dependency version when the root has another', async () => {
		const fixture = fixtureOf({
			...basicNodeProjectFiles(),
			'package.json': JSON.stringify({ type: 'module' }),
			'node_modules/dep-x/package.json': JSON.stringify({
				name: 'dep-x',
				version: '0.1.0',
				type: 'module',
				exports: './index.js',
			}),
			'node_modules/dep-x/index.js': "export const marker = 'dep-x hoisted 0.1.0';\n",
			'node_modules/pkg-a/package.json': JSON.stringify({
				name: 'pkg-a',
				version: '1.0.0',
				type: 'module',
				exports: './index.js',
			}),
			'node_modules/pkg-a/index.js': "export { answer } from 'dep-x';\n",
			'node_modules/pkg-a/node_modules/dep-x/package.json': JSON.stringify({
				name: 'dep-x',
				version: '1.0.0',
				type: 'module',
				exports: './index.js',
			}),
			'node_modules/pkg-a/node_modules/dep-x/index.js':
				"export const answer = 'dep-x nested 1.0.0';\n",
			'src/app.ts': `import { answer } from 'pkg-a';\nconsole.log(answer);\n${BASIC_APP_MODULE}`,
		});
		await buildFixture(fixture);

		const distDir = path.join(fixture.root, 'dist');
		const bundle = fs
			.readdirSync(distDir)
			.filter((name) => name.endsWith('.mjs'))
			.map((name) => fs.readFileSync(path.join(distDir, name), 'utf8'))
			.join('\n');
		expect(bundle).toContain('dep-x nested 1.0.0');
		expect(bundle).not.toContain('dep-x hoisted 0.1.0');
	}, 120_000);

	it('fails with the app.ts starter diagnostic when no app entry exists', async () => {
		const fixture = fixtureOf({ 'src/agents/echo.ts': ECHO_AGENT_MODULE });
		await expect(buildFixture(fixture)).rejects.toThrow(/No app entry found[\s\S]*Hono/);
	});

	it('rejects the build when the output directory is the project or source root', async () => {
		const buildTo = async (fixture: Fixture, outDir: string) => {
			const config: InlineConfig = {
				root: fixture.root,
				configFile: false,
				logLevel: 'error',
				plugins: flue(),
				build: { outDir },
			};
			await build(config);
		};

		// Plain textual forms.
		for (const outDir of ['.', 'src', '..']) {
			const fixture = fixtureOf(basicNodeProjectFiles());
			await expect(buildTo(fixture, outDir)).rejects.toThrow(/would delete the project/);
			expect(fs.existsSync(path.join(fixture.root, 'src/app.ts'))).toBe(true);
		}

		// A symlink alias of the root (stand-in for a Windows directory
		// junction or re-cased drive letter): textual comparison passes,
		// canonical comparison must still reject it.
		const fixture = fixtureOf(basicNodeProjectFiles());
		fs.symlinkSync(fixture.root, path.join(fixture.root, 'root-alias'), 'junction');
		await expect(buildTo(fixture, 'root-alias')).rejects.toThrow(/would delete the project/);
		expect(fs.existsSync(path.join(fixture.root, 'src/app.ts'))).toBe(true);
	});

	it('reads a discovered flue.config.ts and lets inline flue() options win when both set a field', async () => {
		const fixture = fixtureOf({
			'src/test-model.ts': TEST_MODEL_MODULE,
			'src/agents/echo.ts': ECHO_AGENT_MODULE,
			// The real app lives at a non-default path, configured via flue.config.ts.
			'src/server-main.ts': BASIC_APP_MODULE,
			'flue.config.ts': `import { defineConfig } from '@flue/runtime/config';
export default defineConfig({ app: './src/server-main.ts' });
`,
		});
		const plugins = flue();
		await build({ root: fixture.root, configFile: false, logLevel: 'error', plugins });
		const api = plugins.find((plugin) => plugin.name === 'flue')?.api as FlueVitePluginApi;
		expect(api.resolved?.configPath).toBe(path.join(fixture.root, 'flue.config.ts'));
		expect(api.resolved?.project.app).toBe(path.join(fixture.root, 'src', 'server-main.ts'));
		expect(fs.existsSync(path.join(fixture.root, 'dist', 'server.mjs'))).toBe(true);

		// Inline options merge over the discovered config (inline wins).
		const inline = flue({ app: './src/server-main.ts' });
		const fixture2 = fixtureOf({
			...basicNodeProjectFiles(),
			'src/server-main.ts': BASIC_APP_MODULE,
			'flue.config.ts': `export default { app: './src/app.ts' };\n`,
		});
		await build({ root: fixture2.root, configFile: false, logLevel: 'error', plugins: inline });
		const inlineApi = inline.find((plugin) => plugin.name === 'flue')?.api as FlueVitePluginApi;
		expect(inlineApi.resolved?.project.app).toBe(path.join(fixture2.root, 'src', 'server-main.ts'));
	}, 120_000);

	it('serves the built application and stops it on close when vite preview runs', async () => {
		const fixture = fixtureOf(basicNodeProjectFiles());
		await buildFixture(fixture);

		const port = await getAvailablePort();
		const previewServer = await preview({
			root: fixture.root,
			configFile: false,
			logLevel: 'error',
			plugins: flue(),
			preview: { port, strictPort: true, host: '127.0.0.1' },
		});
		try {
			const baseUrl = `http://127.0.0.1:${port}`;
			const ping = await fetch(`${baseUrl}/api/ping`);
			expect(await ping.text()).toBe('pong');

			// Preview defaults to the dev CORS policy so separate-origin local
			// clients (the demo chat app) can reach the agent API.
			const crossOrigin = await fetch(`${baseUrl}/api/ping`, {
				headers: { Origin: 'http://localhost:5174' },
			});
			expect(crossOrigin.headers.get('access-control-allow-origin')).toBe('http://localhost:5174');

			// The full durable admission path works against the artifact.
			const admitted = await fetch(`${baseUrl}/agents/echo/preview-1`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ message: { kind: 'user', body: 'hi preview' } }),
			});
			expect(admitted.status).toBe(202);
			await waitFor(
				async () => {
					const stream = await fetch(`${baseUrl}/agents/echo/preview-1`);
					if (stream.status !== 200) return false;
					return readStreamUntil(stream, (text) => text.includes('Hello from the fake model.'));
				},
				{ description: 'the assistant reply in the preview conversation stream' },
			);
		} finally {
			await previewServer.close();
		}
	}, 120_000);
});
