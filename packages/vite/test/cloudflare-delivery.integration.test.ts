/**
 * Delivered messages on the Cloudflare target: a run survives a module-graph
 * reload mid-generation, and admission commits a message with its start
 * hooks' effects atomically and once per request id.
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

async function deliver(baseUrl: string, id: string, body: string): Promise<number> {
	const admitted = await fetch(`${baseUrl}/agents/intake/${id}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ message: { kind: 'user', body } }),
	});
	expect(admitted.status).toBe(202);
	return ((await admitted.json()) as { submissionId: number }).submissionId;
}

const RELOADING_AGENT_MODULE = (version: string) => `'use agent';
import { useModel } from '@flue/runtime';

export const VERSION = '${version}';

export function Intake() {
	useModel('flue-test/fake-model');
	return 'Answer the delivered message (${version}).';
}
Intake.agentName = 'intake';
`;

const RELOADING_APP_MODULE = `import { Hono } from 'hono';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Intake, VERSION } from './agents/intake.ts';

const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));
app.get('/api/version', (c) => c.text(VERSION));
app.route('/agents/intake', createAgentRouter(Intake));

export default app;
`;

describe('module-graph reload mid-run (cloudflare target)', () => {
	it('settles the run and the next message when an agent edit reloads the Worker mid-generation', async () => {
		let modelEntered: () => void = () => {};
		const entered = new Promise<void>((resolve) => {
			modelEntered = resolve;
		});
		let releaseModel: () => void = () => {};
		const released = new Promise<void>((resolve) => {
			releaseModel = resolve;
		});
		const gatedModel = await startFakeModelServer({
			hold: () => {
				modelEntered();
				return released;
			},
		});
		try {
			const fixture = createFixture({
				'cloudflare.config.ts': cloudflareConfigModule({ name: 'flue-cf-reload' }),
				'src/test-model.ts': cloudflareTestModelModule(gatedModel.port),
				'src/agents/intake.ts': RELOADING_AGENT_MODULE('v1'),
				'src/app.ts': RELOADING_APP_MODULE,
			});
			fixtures.push(fixture);
			const { baseUrl } = await startDev(fixture);

			const first = await deliver(baseUrl, 'reload-1', 'first');
			await entered;

			// The edit re-evaluates the agent module, so the next request reaches the
			// Durable Object through a new class on the same storage.
			fixture.write('src/agents/intake.ts', RELOADING_AGENT_MODULE('v2'));
			await waitFor(async () => (await (await fetch(`${baseUrl}/api/version`)).text()) === 'v2', {
				description: 'the edited agent module to serve through workerd',
			});
			// Opening the instance through the new class resumes the held generation there.
			expect((await fetch(`${baseUrl}/agents/intake/reload-1`)).status).toBe(200);

			releaseModel();
			const firstReply = await fetch(
				`${baseUrl}/agents/intake/reload-1/submissions/${first}?wait=30`,
			);
			expect(await firstReply.json()).toMatchObject({
				status: 'done',
				text: 'Hello from the fake model.',
			});
			const second = await deliver(baseUrl, 'reload-1', 'second');
			const secondReply = await fetch(
				`${baseUrl}/agents/intake/reload-1/submissions/${second}?wait=30`,
			);
			expect(await secondReply.json()).toMatchObject({
				status: 'done',
				text: 'Hello from the fake model.',
			});
		} finally {
			releaseModel();
			await gatedModel.close();
		}
	}, 120_000);
});

const COUNTER_AGENT_MODULE = `'use agent';
import { useAgentStart, useDataWriter, useModel, usePersistentState } from '@flue/runtime';

export function Counter() {
	useModel('flue-test/fake-model');
	const [count, setCount] = usePersistentState('count', 0);
	const writeSeen = useDataWriter('seen');
	useAgentStart(() => {
		writeSeen({ count });
		setCount((n) => n + 1);
	});
	return 'Answer the delivered message.';
}
Counter.agentName = 'counter';
`;

const COUNTER_APP_MODULE = `import { Hono } from 'hono';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Counter } from './agents/counter.ts';

const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));
app.route('/agents/counter', createAgentRouter(Counter));

export default app;
`;

describe('atomic admission (cloudflare target)', () => {
	it('answers the next message and keeps neither the useAgentStart state nor the failed message when the admitting commit fails', async () => {
		const fixture = createFixture({
			'cloudflare.config.ts': cloudflareConfigModule({ name: 'flue-cf-atomic-admission' }),
			'src/test-model.ts': cloudflareTestModelModule(fakeModel.port),
			'src/agents/counter.ts': COUNTER_AGENT_MODULE,
			'src/app.ts': COUNTER_APP_MODULE,
		});
		fixtures.push(fixture);
		const { baseUrl } = await startDev(fixture);
		const send = (body: string) =>
			fetch(`${baseUrl}/agents/counter/atomic-1`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ message: { kind: 'user', body } }),
			});
		const first = (await (await send('first')).json()) as { submissionId: number };
		const firstReply = await fetch(
			`${baseUrl}/agents/counter/atomic-1/submissions/${first.submissionId}?wait=30`,
		);
		expect(await firstReply.json()).toMatchObject({
			status: 'done',
			data: { seen: { count: 0 } },
		});

		// Larger than a Durable Object SQLite row allows: the admitting commit
		// fails Pi's Session, and the next contact must reopen the instance.
		expect((await send('x'.repeat(10_000_000))).status).toBeGreaterThanOrEqual(400);

		const next = await send('next');
		expect(next.status).toBe(202);
		const { submissionId } = (await next.json()) as { submissionId: number };
		const reply = await fetch(
			`${baseUrl}/agents/counter/atomic-1/submissions/${submissionId}?wait=30`,
		);
		expect(await reply.json()).toMatchObject({ status: 'done', data: { seen: { count: 1 } } });
		const page = (await (await fetch(`${baseUrl}/agents/counter/atomic-1/entries`)).json()) as {
			items: { kind: string; data: unknown }[];
		};
		const delivered = page.items
			.filter((entry) => entry.kind === 'flue.message')
			.map((entry) => (entry.data as { message: { body: string } }).message.body);
		expect(delivered).toEqual(['next', 'first']);
	}, 120_000);

	it('applies the useAgentStart state once when a delivery is retried with its request id', async () => {
		const fixture = createFixture({
			'cloudflare.config.ts': cloudflareConfigModule({ name: 'flue-cf-admission-retry' }),
			'src/test-model.ts': cloudflareTestModelModule(fakeModel.port),
			'src/agents/counter.ts': COUNTER_AGENT_MODULE,
			'src/app.ts': COUNTER_APP_MODULE,
		});
		fixtures.push(fixture);
		const { baseUrl } = await startDev(fixture);
		const send = async (body: string, requestId: string) => {
			const response = await fetch(`${baseUrl}/agents/counter/retry-1`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ message: { kind: 'user', body }, requestId }),
			});
			expect(response.status).toBe(202);
			return ((await response.json()) as { submissionId: number }).submissionId;
		};
		const first = await send('first', 'evt-1');
		await fetch(`${baseUrl}/agents/counter/retry-1/submissions/${first}?wait=30`);
		expect(await send('first', 'evt-1')).toBe(first);

		const second = await send('second', 'evt-2');
		const reply = await fetch(`${baseUrl}/agents/counter/retry-1/submissions/${second}?wait=30`);
		expect(await reply.json()).toMatchObject({ status: 'done', data: { seen: { count: 1 } } });
	}, 120_000);
});
