/**
 * Cloudflare-target `vite dev` end-to-end: flue() + cloudflare({ config:
 * flueWorkerConfig() }) run workerd and serve the mounted app with the
 * virtual Worker entry — no generated files in the project tree. Body edits
 * flow through normal module invalidation; agent add/remove restarts the dev
 * server (fresh scan, fresh Durable Object exports) without wedging it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { flue, flueWorkerConfig } from '../src/index.ts';
import {
	basicCloudflareProjectFiles,
	CF_WRITER_AGENT_MODULE,
	type FakeModelServer,
	startFakeModelServer,
} from './helpers/cloudflare-fixture.ts';
import {
	createFixture,
	type Fixture,
	getAvailablePort,
	readStreamUntil,
	waitFor,
} from './helpers/fixture.ts';

let fakeModel: FakeModelServer;
const fixtures: Fixture[] = [];
const servers: ViteDevServer[] = [];

beforeAll(async () => {
	fakeModel = await startFakeModelServer();
});

afterAll(async () => {
	await fakeModel.close();
});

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

// One retry against the settled dep-optimizer cache; see the sibling comment
// in cloudflare-extensions.integration.test.ts for the race this works around.
async function startDev(
	fixture: Fixture,
	attempt = 0,
): Promise<{ server: ViteDevServer; baseUrl: string }> {
	try {
		return await startDevOnce(fixture);
	} catch (error) {
		if (attempt < 1 && String(error).includes('optimize deps directory')) {
			return startDev(fixture, attempt + 1);
		}
		throw error;
	}
}

async function startDevOnce(fixture: Fixture) {
	const port = await getAvailablePort();
	const server = await createServer({
		root: fixture.root,
		configFile: false,
		logLevel: 'error',
		// Per-fixture dep-optimizer cache; see cloudflare-extensions test.
		cacheDir: path.join(fixture.root, '.vite-cache'),
		plugins: [
			flue(),
			cloudflare({ persistState: false, inspectorPort: false, config: flueWorkerConfig() }),
		],
		server: { port, strictPort: true, host: '127.0.0.1' },
	});
	await server.listen();
	servers.push(server);
	const baseUrl = `http://127.0.0.1:${port}`;
	await waitFor(
		async () => {
			const response = await fetch(`${baseUrl}/api/ping`);
			return response.ok && (await response.text()) === 'pong';
		},
		{ description: 'the workerd dev application to become ready', timeoutMs: 60_000 },
	);
	return { server, baseUrl };
}

async function promptAdmits(baseUrl: string, mount: string, id: string, body: string) {
	return fetch(`${baseUrl}${mount}/${id}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ message: { kind: 'user', body } }),
	});
}

function generatedArtifactsIn(root: string): string[] {
	return fs
		.readdirSync(root)
		.filter((name) => name === '.flue-vite' || name.startsWith('.flue-vite.'));
}

const WRITER_APP_MODULE = `import { Hono } from 'hono';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Echo } from './agents/echo.ts';
import { Writer } from './agents/writer.ts';

const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));
app.route('/agents/echo', createAgentRouter(Echo));
app.route('/agents/writer', createAgentRouter(Writer));

export default app;
`;

describe('vite dev (cloudflare target)', () => {
	it('serves agent conversations through workerd and follows body edits and agent add/remove when the source changes under it', async () => {
		const fixture = fixtureOf(basicCloudflareProjectFiles({ modelPort: fakeModel.port }));
		const { baseUrl } = await startDev(fixture);

		// Custom route runs inside the Worker.
		const ping = await fetch(`${baseUrl}/api/ping`);
		expect(await ping.text()).toBe('pong');

		// The Worker entry is virtual: nothing is generated into the project.
		expect(generatedArtifactsIn(fixture.root)).toEqual([]);

		// Dev CORS matches the Node target: a separate-origin local client (the
		// demo chat app) must see the reflected origin with credentials.
		const crossOrigin = await fetch(`${baseUrl}/api/ping`, {
			headers: { Origin: 'http://localhost:5174' },
		});
		expect(crossOrigin.headers.get('access-control-allow-origin')).toBe('http://localhost:5174');
		expect(crossOrigin.headers.get('access-control-allow-credentials')).toBe('true');

		// Prompt admission, the settled reply, and the event stream against the
		// agent's Durable Object (the fake provider in the test process produces
		// the assistant turn — worker outbound fetch reaches loopback).
		const admitted = await promptAdmits(baseUrl, '/agents/echo', 'cf-1', 'hi from workerd');
		expect(admitted.status).toBe(202);
		const receipt = (await admitted.json()) as { submissionId: number };
		const settled = await fetch(
			`${baseUrl}/agents/echo/cf-1/submissions/${receipt.submissionId}?wait=30`,
		);
		expect(settled.status).toBe(200);
		expect(await settled.json()).toMatchObject({
			status: 'done',
			text: 'Hello from the fake model.',
		});
		const stream = await fetch(`${baseUrl}/agents/echo/cf-1`, {
			headers: { accept: 'text/event-stream' },
		});
		expect(stream.headers.get('content-type')).toBe('text/event-stream');
		const streamed = await readStreamUntil(stream, (text) =>
			text.includes('Hello from the fake model.'),
		);
		expect(streamed.startsWith('event: view\n')).toBe(true);
		expect(streamed).toContain('hi from workerd');

		// dispatch() from Worker code reaches the instance's Durable Object too.
		const dispatched = await fetch(`${baseUrl}/api/dispatch/cf-dispatch`, {
			method: 'POST',
			body: 'from a worker handler',
		});
		expect(dispatched.status).toBe(200);
		const dispatchReceipt = (await dispatched.json()) as { submissionId: number };
		const dispatchedReply = await fetch(
			`${baseUrl}/agents/echo/cf-dispatch/submissions/${dispatchReceipt.submissionId}?wait=30`,
		);
		expect(await dispatchedReply.json()).toMatchObject({
			status: 'done',
			text: 'Hello from the fake model.',
		});
		expect((await fetch(`${baseUrl}/agents/echo/cf-dispatch`)).status).toBe(200);

		// Body edit: served through normal module invalidation (no restart, no
		// generated artifacts).
		fixture.write(
			'src/app.ts',
			basicCloudflareProjectFiles({ modelPort: fakeModel.port })['src/app.ts']?.replace(
				`c.text('pong')`,
				`c.text('pong-v2')`,
			) ?? '',
		);
		await waitFor(async () => (await (await fetch(`${baseUrl}/api/ping`)).text()) === 'pong-v2', {
			description: 'the edited app module to serve through workerd',
		});

		// Agent add — agent file + app.ts mount, no config edit. flue restarts
		// the dev server on the structural change, re-running the sibling's
		// config resolution with the new agent's Durable Object export.
		fixture.write('src/agents/writer.ts', CF_WRITER_AGENT_MODULE);
		fixture.write('src/app.ts', WRITER_APP_MODULE);
		await waitFor(
			async () => {
				const response = await promptAdmits(baseUrl, '/agents/writer', 'cf-2', 'hello writer');
				return response.status === 202;
			},
			{
				description: 'the added agent to admit prompts through its new Durable Object',
				timeoutMs: 60_000,
			},
		);

		// Agent remove: drop the file and unmount (a deployed Worker would also
		// retire the class with a `state: 'deleted'` exports entry).
		fixture.remove('src/agents/writer.ts');
		fixture.write(
			'src/app.ts',
			basicCloudflareProjectFiles({ modelPort: fakeModel.port })['src/app.ts']?.replace(
				`c.text('pong')`,
				`c.text('pong-v3')`,
			) ?? '',
		);
		await waitFor(async () => (await (await fetch(`${baseUrl}/api/ping`)).text()) === 'pong-v3', {
			description: 'the dev server to recover after the agent removal',
			timeoutMs: 60_000,
		});
		// Probe through any still-queued restart (fetches during a restart drop
		// the connection; waitFor retries).
		await waitFor(
			async () => (await promptAdmits(baseUrl, '/agents/writer', 'cf-3', 'gone')).status === 404,
			{ description: 'the removed agent mount to 404', timeoutMs: 60_000 },
		);

		// The surviving agent still admits prompts (no restart loop wedged the
		// server), and the project tree stayed free of generated artifacts.
		await waitFor(
			async () =>
				(await promptAdmits(baseUrl, '/agents/echo', 'cf-1', 'still here')).status === 202,
			{ description: 'the surviving agent to admit prompts', timeoutMs: 60_000 },
		);
		expect(generatedArtifactsIn(fixture.root)).toEqual([]);
	}, 240_000);
});
