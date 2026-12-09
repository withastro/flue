/**
 * `@flue/sdk` from another Worker: a caller Worker reaches the Flue app's
 * Worker through a service binding, passing the binding's `fetch` to
 * `createFlueClient`. Both Workers run in one workerd instance under
 * `vite dev`; the caller is the entry Worker (the project's
 * `cloudflare.config.ts`) and the Flue app an auxiliary Worker whose inline
 * config flueWorkerConfig(worker) completes.
 */
import * as path from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { flue, flueWorkerConfig } from '../src/index.ts';
import {
	CF_ECHO_AGENT_MODULE,
	cloudflareConfigModule,
	cloudflareTestModelModule,
	type FakeModelServer,
	FLUE_WORKER_DEPS,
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

const CALLER_WORKER = `import { createFlueClient } from '@flue/sdk';

export default {
	async fetch(request, env) {
		const id = new URL(request.url).pathname.split('/').pop();
		const client = createFlueClient({
			url: 'https://agent/agents/echo/' + id,
			fetch: env.AGENT.fetch.bind(env.AGENT),
		});
		const receipt = await client.dispatch('hello over a service binding');
		const reply = await client.read(receipt);
		const controller = new AbortController();
		let first;
		for await (const view of client.watch({ signal: controller.signal })) {
			first = view;
			controller.abort();
		}
		return Response.json({ reply, kinds: first.entries.map((entry) => entry.kind) });
	},
};
`;

describe('@flue/sdk over a Cloudflare service binding', () => {
	it('sends, waits, and watches the conversation view when a second Worker calls the agent Worker through a binding', async () => {
		const fixture = createFixture({
			'cloudflare.config.ts': cloudflareConfigModule({
				name: 'flue-cf-caller',
				entrypoint: './caller/worker.ts',
				compatibilityFlags: ['nodejs_compat'],
				env: { AGENT: { type: 'worker', worker: 'flue-cf-fixture' } },
			}),
			'caller/worker.ts': CALLER_WORKER,
			'src/test-model.ts': cloudflareTestModelModule(fakeModel.port),
			'src/agents/echo.ts': CF_ECHO_AGENT_MODULE,
			'src/app.ts': `import { Hono } from 'hono';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Echo } from './agents/echo.ts';

export default new Hono().route('/agents/echo', createAgentRouter(Echo));
`,
		});
		fixtures.push(fixture);
		const port = await getAvailablePort();
		const server = await createServer({
			root: fixture.root,
			configFile: false,
			logLevel: 'error',
			cacheDir: path.join(fixture.root, '.vite-cache'),
			plugins: [
				flue(),
				cloudflare({
					persistState: false,
					inspectorPort: false,
					auxiliaryWorkers: [
						{
							config: flueWorkerConfig({
								name: 'flue-cf-fixture',
								compatibilityDate: '2026-06-01',
							}),
						},
					],
				}),
			],
			server: { port, strictPort: true, host: '127.0.0.1' },
			environments: { flue_cf_fixture: { optimizeDeps: { include: FLUE_WORKER_DEPS } } },
		});
		await server.listen();
		servers.push(server);
		const baseUrl = `http://127.0.0.1:${port}`;

		let response: Response | undefined;
		await waitFor(
			async () => {
				response = await fetch(`${baseUrl}/call/sb-1`);
				return response.ok;
			},
			{ description: 'the caller Worker to answer through the binding', timeoutMs: 60_000 },
		);

		expect(await response?.json()).toMatchObject({
			reply: { status: 'done', text: 'Hello from the fake model.' },
			kinds: expect.arrayContaining(['flue.message', 'pi.assistant']),
		});
	}, 180_000);
});
