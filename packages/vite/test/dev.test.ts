import * as path from 'node:path';
import { createLogger, createServer, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { flue } from '../src/index.ts';
import {
	BASIC_APP_MODULE,
	basicNodeProjectFiles,
	createFixture,
	type Fixture,
	getAvailablePort,
	readStreamUntil,
	waitFor,
} from './helpers/fixture.ts';

const fixtures: Fixture[] = [];
const servers: ViteDevServer[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.close().catch(() => undefined);
	}
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function fixtureOf(files: Record<string, string>): Fixture {
	const fixture = createFixture(files);
	fixtures.push(fixture);
	return fixture;
}

/** A second agent, distinct identity from the fixture's echo agent, for the agent-add test below. */
const WRITER_AGENT_MODULE = `'use agent';
import { useModel } from '@flue/runtime';
export function Writer() {
	useModel('flue-test/fake-model');
}
`;

async function startDev(fixture: Fixture) {
	const port = await getAvailablePort();
	const errors: string[] = [];
	const logger = createLogger('error', { allowClearScreen: false });
	const baseError = logger.error.bind(logger);
	logger.error = (message, options) => {
		errors.push(String(message));
		baseError(message, options);
	};
	const server = await createServer({
		root: fixture.root,
		configFile: false,
		logLevel: 'error',
		customLogger: logger,
		plugins: flue(),
		server: { port, strictPort: true, host: '127.0.0.1' },
	});
	await server.listen();
	servers.push(server);
	const baseUrl = `http://127.0.0.1:${port}`;
	// The application loads asynchronously behind the 503 admission gate.
	await waitFor(
		async () => {
			const response = await fetch(`${baseUrl}/api/ping`);
			return response.ok;
		},
		{ description: `dev application to become ready (errors: ${errors.join('; ')})` },
	);
	return { server, baseUrl, errors };
}

async function promptAdmits(baseUrl: string, mount: string, id: string, body: string) {
	return fetch(`${baseUrl}${mount}/${id}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ message: { kind: 'user', body } }),
	});
}

describe('vite dev (node target)', () => {
	it('streams a conversation, hot-reloads edits, picks up new agents, and survives a syntax error when the source changes under it', async () => {
		const fixture = fixtureOf(basicNodeProjectFiles());
		const { server, baseUrl, errors } = await startDev(fixture);

		// Initial request works.
		const ping = await fetch(`${baseUrl}/api/ping`);
		expect(await ping.text()).toBe('pong');

		// Prompt admission + streamed conversation read through the dev
		// middleware (offline fake provider produces the assistant turn).
		const admitted = await promptAdmits(baseUrl, '/agents/echo', 'dev-1', 'hi from dev');
		expect(admitted.status).toBe(202);
		const streamed = await waitFor(
			async () => {
				const stream = await fetch(`${baseUrl}/agents/echo/dev-1`);
				if (stream.status !== 200) return false;
				return readStreamUntil(stream, (text) => text.includes('Hello from the fake model.'));
			},
			{ description: 'the assistant reply in the dev conversation stream' },
		);
		expect(streamed).toContain('hi from dev');

		// Body edit hot path: the app module reloads (load-new-then-stop-old).
		fixture.write('src/app.ts', BASIC_APP_MODULE.replace(`c.text('pong')`, `c.text('pong-v2')`));
		await waitFor(async () => (await (await fetch(`${baseUrl}/api/ping`)).text()) === 'pong-v2', {
			description: 'the edited app module to serve',
		});

		// Conversation history survived the reload (dev SQLite file).
		const history = await fetch(`${baseUrl}/agents/echo/dev-1`);
		expect(history.status).toBe(200);
		await readStreamUntil(history, (text) => text.includes('hi from dev'));

		// Agent add: a new 'use agent' file joins the marked set and its mount
		// admits prompts after the watcher-driven regeneration.
		fixture.write('src/agents/writer.ts', WRITER_AGENT_MODULE);
		fixture.write(
			'src/app.ts',
			[
				`import { Hono } from 'hono';`,
				`import { createAgentRouter } from '@flue/runtime/routing';`,
				`import './test-model.ts';`,
				`import { Echo } from './agents/echo.ts';`,
				`import { Writer } from './agents/writer.ts';`,
				`const app = new Hono();`,
				`app.get('/api/ping', (c) => c.text('pong-v3'));`,
				`app.route('/agents/echo', createAgentRouter(Echo));`,
				`app.route('/agents/writer', createAgentRouter(Writer));`,
				`export default app;`,
				'',
			].join('\n'),
		);
		await waitFor(
			async () => {
				const response = await promptAdmits(baseUrl, '/agents/writer', 'dev-2', 'hello writer');
				return response.status === 202;
			},
			{ description: `the added agent to admit prompts (errors: ${errors.join('; ')})` },
		);

		// Syntax error: the reload fails, the previous application keeps
		// serving, and the failure is surfaced through the logger.
		const errorCount = errors.length;
		fixture.write('src/app.ts', `import { Hono } from 'hono';\nconst app = new Hono(;\n`);
		await waitFor(() => errors.length > errorCount, {
			description: 'the failed reload to be logged',
		});
		expect(errors.slice(errorCount).join('\n')).toContain('[flue] Application load failed');
		const stale = await fetch(`${baseUrl}/api/ping`);
		expect(stale.status).toBe(200);

		// Recover on the next edit.
		fixture.write(
			'src/app.ts',
			BASIC_APP_MODULE.replace(`c.text('pong')`, `c.text('pong-recovered')`),
		);
		await waitFor(
			async () => (await (await fetch(`${baseUrl}/api/ping`)).text()) === 'pong-recovered',
			{ description: 'the dev server to recover after the syntax error' },
		);

		// Clean shutdown: close() resolves and the listener is gone.
		await server.close();
		await expect(fetch(`${baseUrl}/api/ping`)).rejects.toThrow();
	}, 120_000);

	it('gives each application its own adapter when a hot reload runs with a user db.ts', async () => {
		const fixture = fixtureOf(basicNodeProjectFiles());
		// A file-backed module-scope adapter: exactly the instance a cached
		// db.ts would share across the old and new application on reload.
		fixture.write(
			'src/db.ts',
			`import { sqlite } from '@flue/runtime/node';\n` +
				`export default sqlite(${JSON.stringify(path.join(fixture.root, 'data', 'flue.db'))});\n`,
		);
		const { baseUrl } = await startDev(fixture);

		const before = await promptAdmits(baseUrl, '/agents/echo', 'db-1', 'before reload');
		expect(before.status).toBe(202);

		// Reload the application. db.ts itself is untouched, so it only
		// re-evaluates because the plugin invalidates it.
		fixture.write('src/app.ts', BASIC_APP_MODULE.replace(`c.text('pong')`, `c.text('pong-db-v2')`));
		await waitFor(
			async () => (await (await fetch(`${baseUrl}/api/ping`)).text()) === 'pong-db-v2',
			{
				description: 'the edited app module to serve',
			},
		);

		// The old application's drain closes ITS adapter shortly after the
		// swap; the new application's database must stay usable throughout, so
		// require sustained store reads rather than a single racy probe.
		for (let attempt = 0; attempt < 20; attempt++) {
			const history = await fetch(`${baseUrl}/agents/echo/db-1`);
			expect(history.status).toBe(200);
			await readStreamUntil(history, (text) => text.includes('before reload'));
			await new Promise((resolve) => setTimeout(resolve, 100));
		}

		// Fresh durable work admits and runs on the reloaded application.
		const after = await promptAdmits(baseUrl, '/agents/echo', 'db-2', 'after reload');
		expect(after.status).toBe(202);
		const streamed = await waitFor(
			async () => {
				const stream = await fetch(`${baseUrl}/agents/echo/db-2`);
				if (stream.status !== 200) return false;
				return readStreamUntil(stream, (text) => text.includes('Hello from the fake model.'));
			},
			{ description: 'the assistant reply after the reload' },
		);
		expect(streamed).toContain('after reload');
	}, 120_000);

	it('keeps the previous application and its database serving when a load fails after assembly', async () => {
		const fixture = fixtureOf(basicNodeProjectFiles());
		fixture.write(
			'src/db.ts',
			`import { sqlite } from '@flue/runtime/node';\n` +
				`export default sqlite(${JSON.stringify(path.join(fixture.root, 'data', 'flue.db'))});\n`,
		);
		const { baseUrl, errors } = await startDev(fixture);

		const before = await promptAdmits(baseUrl, '/agents/echo', 'fail-1', 'before failed reload');
		expect(before.status).toBe(202);

		// An app module that evaluates but exports nothing fetchable: the load
		// fails AFTER the new assembly has connected the shared adapter and
		// taken over the runtime configuration, so the failure path must hand
		// both back to the still-serving application.
		const errorCount = errors.length;
		fixture.write('src/app.ts', `export default { notFetch: true };\n`);
		await waitFor(() => errors.length > errorCount, {
			description: 'the failed reload to be logged',
		});
		expect(errors.slice(errorCount).join('\n')).toContain('[flue] Application load failed');

		// The previous application serves on, with a working database.
		for (let attempt = 0; attempt < 10; attempt++) {
			const history = await fetch(`${baseUrl}/agents/echo/fail-1`);
			expect(history.status).toBe(200);
			await readStreamUntil(history, (text) => text.includes('before failed reload'));
			await new Promise((resolve) => setTimeout(resolve, 100));
		}

		// The next valid edit recovers, still on the same database.
		fixture.write(
			'src/app.ts',
			BASIC_APP_MODULE.replace(`c.text('pong')`, `c.text('pong-recovered-db')`),
		);
		await waitFor(
			async () => (await (await fetch(`${baseUrl}/api/ping`)).text()) === 'pong-recovered-db',
			{ description: 'the dev server to recover after the failed load' },
		);
		const after = await promptAdmits(baseUrl, '/agents/echo', 'fail-2', 'after recovery');
		expect(after.status).toBe(202);
	}, 120_000);

	it('renders the canonical 503 envelope when the application is loading or failed', async () => {
		// An app whose module evaluation fails: the middleware must answer with
		// the runtime_unavailable envelope rather than hanging or crashing.
		const files = basicNodeProjectFiles();
		const fixture = fixtureOf({
			...files,
			'src/app.ts': `throw new Error('boom at load time');\nexport default { fetch: () => new Response('nope') };\n`,
		});
		const port = await getAvailablePort();
		const server = await createServer({
			root: fixture.root,
			configFile: false,
			logLevel: 'silent',
			plugins: flue(),
			server: { port, strictPort: true, host: '127.0.0.1' },
		});
		await server.listen();
		servers.push(server);
		const baseUrl = `http://127.0.0.1:${port}`;
		// The 503 exists while loading AND after the load fails; wait for the
		// failed one, whose dev-only field carries WHY the load failed so the
		// requester doesn't have to tail the terminal.
		const body = await waitFor(
			async () => {
				const result = await fetch(`${baseUrl}/api/ping`);
				if (result.status !== 503) return false;
				const parsed = (await result.json()) as { error: { type: string; dev?: string } };
				return parsed.error.dev !== undefined ? parsed : false;
			},
			{ description: 'the failed unavailable envelope' },
		);
		expect(body.error.type).toBe('runtime_unavailable');
		expect(body.error.dev).toContain('boom at load time');
	}, 60_000);

	it('loads project .env files into the dev application and keeps shell values when both set a variable', async () => {
		process.env.FLUE_TEST_SHELL_WINS = 'from-shell';
		try {
			const files = basicNodeProjectFiles();
			const fixture = fixtureOf({
				...files,
				'.env': 'FLUE_TEST_DOTENV=from-dotenv\nFLUE_TEST_SHELL_WINS=from-dotenv\n',
				'src/app.ts': [
					`import { Hono } from 'hono';`,
					`import { createAgentRouter } from '@flue/runtime/routing';`,
					`import './test-model.ts';`,
					`import { Echo } from './agents/echo.ts';`,
					`const app = new Hono();`,
					`app.get('/api/ping', (c) => c.text('pong'));`,
					`app.get('/api/env', (c) =>`,
					`\tc.json({ dotenv: process.env.FLUE_TEST_DOTENV, shell: process.env.FLUE_TEST_SHELL_WINS }),`,
					`);`,
					`app.route('/agents/echo', createAgentRouter(Echo));`,
					`export default app;`,
					'',
				].join('\n'),
			});
			const { baseUrl } = await startDev(fixture);
			const env = (await (await fetch(`${baseUrl}/api/env`)).json()) as Record<string, string>;
			expect(env.dotenv).toBe('from-dotenv');
			expect(env.shell).toBe('from-shell');
		} finally {
			delete process.env.FLUE_TEST_SHELL_WINS;
			delete process.env.FLUE_TEST_DOTENV;
		}
	}, 60_000);

	it('grants credentialed CORS only when the origin is localhost', async () => {
		const fixture = fixtureOf(basicNodeProjectFiles());
		const { baseUrl } = await startDev(fixture);

		const local = await fetch(`${baseUrl}/api/ping`, {
			headers: { origin: 'http://localhost:5173' },
		});
		expect(local.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
		expect(local.headers.get('access-control-allow-credentials')).toBe('true');
		expect(local.headers.get('access-control-expose-headers')).toBe('flue-protocol');

		// An arbitrary web origin must not be granted access to the local
		// agent API (drive-by requests riding ambient credentials). Browsers
		// gate cross-origin reads on allow-origin, so its absence is the fence.
		const foreign = await fetch(`${baseUrl}/api/ping`, {
			headers: { origin: 'https://attacker.example' },
		});
		expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
	}, 60_000);
});
