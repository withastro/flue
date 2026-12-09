/**
 * Cloudflare deployment extensions through the direct-plugin path: authored
 * Durable Objects and non-HTTP Worker handlers compose through
 * `cloudflare.ts`, and the generated entry's runtime validation rejects the
 * shapes Flue reserves.
 */
import * as path from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { createServer, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { flue, flueWorkerConfig } from '../src/index.ts';
import {
	CF_ECHO_AGENT_MODULE,
	cloudflareConfigModule,
	cloudflareTestModelModule,
} from './helpers/cloudflare-fixture.ts';
import { createFixture, type Fixture, getAvailablePort, waitFor } from './helpers/fixture.ts';

const fixtures: Fixture[] = [];
const servers: ViteDevServer[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.close().catch(() => undefined);
	}
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

const COUNTER_CLOUDFLARE_MODULE = `import { DurableObject } from 'cloudflare:workers';
export class Counter extends DurableObject {
	async increment() {
		const count = ((await this.ctx.storage.get('count')) ?? 0) + 1;
		await this.ctx.storage.put('count', count);
		return count;
	}
}
export default {
	async scheduled(_controller, env) {
		await env.Counter.getByName('default').increment();
	},
};
`;

/** An authored Durable Object declares its own export and binding. */
const COUNTER_WORKER_CONFIG = {
	name: 'flue-cf-extensions',
	env: {
		Counter: { type: 'durable-object', worker: 'flue-cf-extensions', exportName: 'Counter' },
	},
	exports: { Counter: { type: 'durable-object', storage: 'sqlite' } },
};

function extensionFixture(
	cloudflareSource: string,
	worker: Record<string, unknown> = COUNTER_WORKER_CONFIG,
): Fixture {
	const fixture = createFixture({
		'cloudflare.config.ts': cloudflareConfigModule(worker),
		'src/test-model.ts': cloudflareTestModelModule(1),
		'src/agents/echo.ts': CF_ECHO_AGENT_MODULE,
		'src/cloudflare.ts': cloudflareSource,
		'src/app.ts': `import { Hono } from 'hono';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Echo } from './agents/echo.ts';

const app = new Hono();
app.get('/counter', async (c) => {
	const count = await c.env.Counter.getByName('default').increment();
	return c.json({ count });
});
app.route('/agents/echo', createAgentRouter(Echo));

export default app;
`,
	});
	fixtures.push(fixture);
	return fixture;
}

// The Cloudflare plugin evaluates the Worker entry (getWorkerEntryExportTypes)
// through Vite's module runner while the dep optimizer may still be
// re-bundling newly discovered deps; under cold caches the runner can request
// an optimized chunk from a superseded optimizer generation and the server
// rejects with "The file does not exist at ... optimize deps directory". One
// retry runs against the now-settled per-fixture cache. Mirrored in
// cloudflare-dev.integration.test.ts.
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
		// Per-fixture dep-optimizer cache: all fixtures here share a Vite
		// environment, and without their own node_modules they would otherwise share
		// `packages/vite/node_modules/.vite/deps_ssr` — which a
		// leaked server from a rejected createServer() (Vite does not dispose
		// the watcher/optimizer on configureServer failure) can rewrite under
		// the next test, making it reject with a missing-optimized-dep error.
		cacheDir: path.join(fixture.root, '.vite-cache'),
		plugins: [
			flue(),
			cloudflare({ persistState: false, inspectorPort: false, config: flueWorkerConfig() }),
		],
		server: { port, strictPort: true, host: '127.0.0.1' },
	});
	servers.push(server);
	await server.listen();
	return { server, baseUrl: `http://127.0.0.1:${port}` };
}

describe('cloudflare.ts (cloudflare target)', () => {
	it('serves an authored Durable Object and runs its scheduled handler when cloudflare.ts exports both', async () => {
		const fixture = extensionFixture(COUNTER_CLOUDFLARE_MODULE);
		const { baseUrl } = await startDev(fixture);

		const response = await waitFor(
			async () => {
				const result = await fetch(`${baseUrl}/counter`);
				return result.status === 200 ? result : false;
			},
			{ description: 'the authored Durable Object route', timeoutMs: 60_000 },
		);
		expect(await response.json()).toEqual({ count: 1 });

		// The authored `scheduled` handler survives the generated default
		// export spread (the sibling plugin exposes the trigger endpoint).
		const scheduled = await fetch(`${baseUrl}/cdn-cgi/local/scheduled`);
		expect(scheduled.status).toBe(200);
		expect(await scheduled.text()).toBe('ok');
		const afterScheduled = await fetch(`${baseUrl}/counter`);
		expect(afterScheduled.status).toBe(200);
		expect(await afterScheduled.json()).toEqual({ count: 3 });
	}, 120_000);

	it('rejects an authored Durable Object class when cloudflare.config.ts declares no export for it', async () => {
		const fixture = extensionFixture(COUNTER_CLOUDFLARE_MODULE, { name: 'flue-cf-extensions' });
		await expect(startDev(fixture)).rejects.toThrow(
			'cloudflare.ts exports the Durable Object class "Counter", but cloudflare.config.ts declares no namespace for it.',
		);
	}, 120_000);
});
