/**
 * An agent's `cloudflare` location hint is applied when Worker code reaches
 * an instance: workerd creates the object its id names on the agent's
 * namespace and serves the instance from it.
 */
import * as path from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { flue, flueWorkerConfig } from '../src/index.ts';
import {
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

const RESIDENT_AGENT_MODULE = `'use agent';
import { useModel, useResponseStart } from '@flue/runtime';
import { getDurableObjectIdentity } from '@flue/runtime/cloudflare';

export function Resident() {
	useModel('flue-test/fake-model');
	useResponseStart(() => ({ objectId: getDurableObjectIdentity().id }));
	return 'Answer the delivered message.';
}
Resident.agentName = 'resident';
Resident.cloudflare = { locationHint: 'apac' };
`;

const RESIDENT_APP_MODULE = `import { Hono } from 'hono';
import { exports } from 'cloudflare:workers';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Resident } from './agents/resident.ts';

const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));
app.get('/api/object-id/:id', (c) =>
	c.text(exports.FlueResidentAgent.idFromName(c.req.param('id')).toString()),
);
app.route('/agents/resident', createAgentRouter(Resident));

export default app;
`;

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

/** See cloudflare-delivery.integration.test.ts for the pre-bundled dependency list. */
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
		environments: { ssr: { optimizeDeps: { include: FLUE_WORKER_DEPS } } },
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

describe('agent placement (cloudflare target)', () => {
	it('hosts the instance on the object its id names when the agent sets a location hint', async () => {
		const fixture = createFixture({
			'cloudflare.config.ts': cloudflareConfigModule({ name: 'flue-cf-placement' }),
			'src/test-model.ts': cloudflareTestModelModule(fakeModel.port),
			'src/agents/resident.ts': RESIDENT_AGENT_MODULE,
			'src/app.ts': RESIDENT_APP_MODULE,
		});
		fixtures.push(fixture);
		const { baseUrl } = await startDev(fixture);

		const admitted = await fetch(`${baseUrl}/agents/resident/tenant-1`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: { kind: 'user', body: 'hello' } }),
		});
		expect(admitted.status).toBe(202);
		const { submissionId } = (await admitted.json()) as { submissionId: number };
		const reply = await fetch(
			`${baseUrl}/agents/resident/tenant-1/submissions/${submissionId}?wait=30`,
		);
		const objectId = await (await fetch(`${baseUrl}/api/object-id/tenant-1`)).text();

		expect(await reply.json()).toMatchObject({
			status: 'done',
			text: 'Hello from the fake model.',
			metadata: { objectId },
		});
	}, 120_000);
});
