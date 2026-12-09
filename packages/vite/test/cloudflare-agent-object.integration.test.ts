/**
 * The Durable Object an agent instance lives in answers only the instance
 * surface: requests the agents SDK base class would serve on its own answer
 * with Flue's error envelope.
 */
import * as fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import * as path from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { flue, flueWorkerConfig } from '../src/index.ts';
import {
	basicCloudflareProjectFiles,
	cloudflareConfigModule,
	cloudflareTestModelModule,
	type FakeModelServer,
	startFakeModelServer,
} from './helpers/cloudflare-fixture.ts';
import { createFixture, type Fixture, getAvailablePort, waitFor } from './helpers/fixture.ts';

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

// One retry against the settled dep-optimizer cache; see the sibling comment
// in cloudflare-extensions.integration.test.ts for the race this works around.
async function startDev(
	fixture: Fixture,
	persistState: false | { path: string },
	attempt = 0,
): Promise<{ server: ViteDevServer; baseUrl: string }> {
	try {
		return await startDevOnce(fixture, persistState);
	} catch (error) {
		if (attempt < 1 && String(error).includes('optimize deps directory')) {
			return startDev(fixture, persistState, attempt + 1);
		}
		throw error;
	}
}

async function startDevOnce(fixture: Fixture, persistState: false | { path: string }) {
	const port = await getAvailablePort();
	const server = await createServer({
		root: fixture.root,
		configFile: false,
		logLevel: 'error',
		// Per-fixture dep-optimizer cache; see cloudflare-extensions test.
		cacheDir: path.join(fixture.root, '.vite-cache'),
		plugins: [
			flue(),
			cloudflare({ persistState, inspectorPort: false, config: flueWorkerConfig() }),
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

describe('the generated agent class (cloudflare target)', () => {
	it('answers route_not_found when the path below the instance names an exported class under /sub/', async () => {
		const fixture = createFixture(
			basicCloudflareProjectFiles({ modelPort: fakeModel.port, workerName: 'flue-cf-object' }),
		);
		fixtures.push(fixture);
		const { baseUrl } = await startDev(fixture, false);

		const response = await fetch(`${baseUrl}/agents/echo/parent-1/sub/flue-echo-agent/child-1`);

		expect(response.status).toBe(404);
		expect(response.headers.get('flue-protocol')).toBe('1');
		expect(await response.json()).toMatchObject({ error: { type: 'route_not_found' } });
	}, 120_000);

	it('answers with the Flue error envelope when a client requests a WebSocket upgrade on an instance', async () => {
		const fixture = createFixture(
			basicCloudflareProjectFiles({ modelPort: fakeModel.port, workerName: 'flue-cf-object' }),
		);
		fixtures.push(fixture);
		const { baseUrl } = await startDev(fixture, false);

		// `fetch` refuses an Upgrade header, so the request goes over node:http.
		// Without `Connection: Upgrade` it skips the dev server's own upgrade
		// handling, which drops any answer but a 101, and reaches the object
		// carrying `Upgrade: websocket`.
		const response = await new Promise<{ status: number; protocol: unknown; body: string }>(
			(resolve, reject) => {
				const req = httpRequest(`${baseUrl}/agents/echo/socket-1`, {
					headers: {
						upgrade: 'websocket',
						'sec-websocket-version': '13',
						'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
					},
				});
				req.on('upgrade', (res, socket) => {
					socket.destroy();
					resolve({ status: res.statusCode ?? 0, protocol: res.headers['flue-protocol'], body: '' });
				});
				req.on('response', (res) => {
					let body = '';
					res.on('data', (chunk) => {
						body += chunk;
					});
					res.on('end', () =>
						resolve({ status: res.statusCode ?? 0, protocol: res.headers['flue-protocol'], body }),
					);
				});
				req.on('error', reject);
				req.end();
			},
		);

		expect(response.status).toBe(400);
		expect(response.protocol).toBe('1');
		expect(JSON.parse(response.body)).toMatchObject({ error: { type: 'invalid_request' } });
	}, 120_000);

	it('answers 500 agent_render_failed with the flue-protocol header when an evicted instance with live work cannot render', async () => {
		let modelRequests = 0;
		const heldModel = await startFakeModelServer({
			hold: () => {
				modelRequests++;
				return new Promise<void>(() => {});
			},
		});
		const fixture = createFixture({
			'cloudflare.config.ts': cloudflareConfigModule({ name: 'flue-cf-object' }),
			'src/test-model.ts': cloudflareTestModelModule(heldModel.port),
			'src/agents/fragile.ts': `'use agent';
import { useModel } from '@flue/runtime';
export function Fragile() {
	useModel('flue-test/fake-model');
	return '';
}
Fragile.agentName = 'fragile';
`,
			'src/app.ts': `import { Hono } from 'hono';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Fragile } from './agents/fragile.ts';

const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));
app.route('/agents/fragile', createAgentRouter(Fragile));

export default app;
`,
		});
		fixtures.push(fixture);
		const persistState = { path: path.join(fixture.root, '.dev-state') };
		fs.mkdirSync(persistState.path, { recursive: true });

		// The run is mid-generation when the object goes away.
		const first = await startDev(fixture, persistState);
		const admitted = await fetch(`${first.baseUrl}/agents/fragile/fragile-1`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: { kind: 'user', body: 'hello' } }),
		});
		expect(admitted.status).toBe(202);
		await waitFor(async () => modelRequests === 1, {
			description: 'the first model request',
			timeoutMs: 30_000,
		});
		await first.server.close();
		servers.splice(servers.indexOf(first.server), 1);

		// The agent no longer renders when the object restarts to resume the run.
		fs.writeFileSync(
			path.join(fixture.root, 'src/agents/fragile.ts'),
			`'use agent';
export function Fragile() {
	throw new Error('render broke');
}
Fragile.agentName = 'fragile';
`,
		);
		const second = await startDev(fixture, persistState);
		const response = await fetch(`${second.baseUrl}/agents/fragile/fragile-1`);
		await heldModel.close();

		expect(response.status).toBe(500);
		expect(response.headers.get('flue-protocol')).toBe('1');
		expect(await response.json()).toMatchObject({
			error: { type: 'agent_render_failed', meta: { agent: 'fragile' } },
		});
	}, 240_000);
});
