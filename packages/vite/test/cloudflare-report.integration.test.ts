/**
 * `onReport()` on the Cloudflare target: a handler registered in `app.ts`
 * receives the background failures of agent instances, which run in their
 * Durable Objects.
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

const REVIEWER_AGENT_MODULE = `'use agent';
import { useModel, useResponseFinish } from '@flue/runtime';

export function Reviewer() {
	useModel('flue-test/fake-model');
	useResponseFinish(() => {
		throw new Error('metadata failed');
	});
	return 'Review the change.';
}
Reviewer.agentName = 'reviewer';
`;

const REPORTING_APP_MODULE = `import { Hono } from 'hono';
import { onReport } from '@flue/runtime';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Reviewer } from './agents/reviewer.ts';

const reports = [];
onReport((report) => {
	reports.push({ kind: report.kind, message: String(report.error?.message ?? report.error) });
});

const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));
app.get('/api/reports', (c) => c.json(reports));
app.route('/agents/reviewer', createAgentRouter(Reviewer));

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

/**
 * The entry Worker's dependencies (its `ssr` Vite environment) are
 * pre-bundled up front: a re-bundle mid-test reloads the Worker, which
 * replaces a Durable Object's running instance.
 */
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

describe('onReport() (cloudflare target)', () => {
	it('receives a report from an agent instance when the handler is registered in app.ts', async () => {
		const fixture = createFixture({
			'cloudflare.config.ts': cloudflareConfigModule({ name: 'flue-cf-report' }),
			'src/test-model.ts': cloudflareTestModelModule(fakeModel.port),
			'src/agents/reviewer.ts': REVIEWER_AGENT_MODULE,
			'src/app.ts': REPORTING_APP_MODULE,
		});
		fixtures.push(fixture);
		const { baseUrl } = await startDev(fixture);

		const admitted = await fetch(`${baseUrl}/agents/reviewer/review-1`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: { kind: 'user', body: 'review' } }),
		});
		expect(admitted.status).toBe(202);
		const { submissionId } = (await admitted.json()) as { submissionId: number };
		const reply = await fetch(
			`${baseUrl}/agents/reviewer/review-1/submissions/${submissionId}?wait=30`,
		);
		expect(await reply.json()).toMatchObject({ status: 'done' });

		const reports = await fetch(`${baseUrl}/api/reports`);
		expect(await reports.json()).toEqual([
			{
				kind: 'extension_error',
				message: expect.stringContaining('A useResponseFinish callback'),
			},
		]);
	}, 120_000);
});
