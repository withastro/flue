/**
 * Cloudflare-target `vite build` / `vite preview`: the sibling plugin owns
 * the Worker build (Build Output under `.cloudflare/output/`) and preview
 * (workerd over the built artifact); flue contributes the virtual Worker
 * entry and per-agent Durable Object exports through flueWorkerConfig() at
 * config-resolution time and stays out of the way in preview.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { createBuilder, type PreviewServer, preview } from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { flue, flueWorkerConfig } from '../src/index.ts';
import {
	basicCloudflareProjectFiles,
	cloudflareConfigModule,
	type FakeModelServer,
	startFakeModelServer,
} from './helpers/cloudflare-fixture.ts';
import { createFixture, type Fixture, getAvailablePort, waitFor } from './helpers/fixture.ts';

let fakeModel: FakeModelServer;
/**
 * The Workers AI binding provider's route literal: only workers-ai.ts carries
 * it, so its presence in the Worker bundle means the provider was bundled.
 */
const WORKERS_AI_PROVIDER_SENTINEL = 'workers-binding.ai/ai-gateway/gateways/';

const fixtures: Fixture[] = [];
const previewServers: PreviewServer[] = [];

beforeAll(async () => {
	fakeModel = await startFakeModelServer();
});

afterAll(async () => {
	await fakeModel.close();
});

afterEach(async () => {
	for (const server of previewServers.splice(0)) {
		await server.close().catch(() => undefined);
	}
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

/**
 * A project outside this package whose `node_modules` holds only
 * `@flue/runtime`, `hono`, and `cf` (linked to this package's installs): the strict
 * layout of a pnpm project with no direct `@earendil-works/pi-ai` dependency,
 * which a fixture under `test/.tmp/` can't model (this package's own
 * `node_modules` would be reachable).
 */
function createIsolatedFixture(files: Record<string, string>): Fixture {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'flue-cf-isolated-'));
	const packageModules = path.join(import.meta.dirname, '..', 'node_modules');
	for (const name of ['@flue/runtime', 'hono', 'cf']) {
		const link = path.join(root, 'node_modules', name);
		fs.mkdirSync(path.dirname(link), { recursive: true });
		fs.symlinkSync(fs.realpathSync(path.join(packageModules, name)), link, 'dir');
	}
	const fixture: Fixture = {
		root,
		write(relPath, content) {
			const filePath = path.join(root, relPath);
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, content, 'utf8');
		},
		remove(relPath) {
			fs.rmSync(path.join(root, relPath), { force: true, recursive: true });
		},
		cleanup() {
			fs.rmSync(root, { recursive: true, force: true });
		},
	};
	for (const [relPath, content] of Object.entries(files)) fixture.write(relPath, content);
	return fixture;
}

/** A Hono app with no agents. */
function minimalCloudflareProjectFiles(): Record<string, string> {
	return {
		'package.json': `${JSON.stringify({ name: 'flue-cf-isolated', private: true, type: 'module' })}\n`,
		'cloudflare.config.ts': cloudflareConfigModule(),
		'src/app.ts': `import { Hono } from 'hono';

const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));

export default app;
`,
	};
}

/** The Build Output directory of the project's default (entry) Worker. */
function defaultWorkerOutputDir(fixture: Fixture): string {
	return path.join(fixture.root, '.cloudflare', 'output', 'v1', 'workers', 'default');
}

/** Every emitted Worker JavaScript file in the Build Output, concatenated. */
function readWorkerJs(fixture: Fixture): string {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(fullPath);
			else if (/\.m?js$/.test(entry.name)) files.push(fullPath);
		}
	};
	walk(defaultWorkerOutputDir(fixture));
	return files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

async function buildFixture(fixture: Fixture, options: { providers?: string[] } = {}) {
	const builder = await createBuilder({
		root: fixture.root,
		configFile: false,
		logLevel: 'error',
		plugins: [
			flue(options),
			cloudflare({ persistState: false, inspectorPort: false, config: flueWorkerConfig() }),
		],
	});
	await builder.buildApp();
}

describe('vite build (cloudflare target)', () => {
	it('emits the Worker config and bundle with one Durable Object export per agent when vite build runs', async () => {
		const fixture = createFixture(basicCloudflareProjectFiles({ modelPort: fakeModel.port }));
		fixtures.push(fixture);
		await buildFixture(fixture);

		const outputConfig = JSON.parse(
			fs.readFileSync(path.join(defaultWorkerOutputDir(fixture), 'worker.config.json'), 'utf8'),
		);

		// User-authored values pass through; Flue's contributions are present.
		expect(outputConfig).toMatchObject({
			name: 'flue-cf-fixture',
			exports: { FlueEchoAgent: { type: 'durable-object', storage: 'sqlite' } },
		});
		expect(outputConfig.compatibilityFlags).toContain('nodejs_compat');

		// The bundled Worker module exports the per-agent Durable Object class.
		expect(readWorkerJs(fixture)).toContain('FlueEchoAgent');

		// The build consumed the virtual entry: nothing generated in the tree.
		expect(fs.existsSync(path.join(fixture.root, '.flue-vite'))).toBe(false);
	}, 180_000);

	it('serves the built artifact under vite preview when the source tree is gone', async () => {
		const fixture = createFixture(basicCloudflareProjectFiles({ modelPort: fakeModel.port }));
		fixtures.push(fixture);
		await buildFixture(fixture);

		// Preview must not depend on source state: remove the source tree so
		// only the built artifact remains. flueWorkerConfig() must stay a
		// no-op here — preview serves the emitted deploy config as-is.
		fixture.remove('src');

		const port = await getAvailablePort();
		const server = await preview({
			root: fixture.root,
			configFile: false,
			logLevel: 'error',
			plugins: [
				flue(),
				cloudflare({ persistState: false, inspectorPort: false, config: flueWorkerConfig() }),
			],
			preview: { port, strictPort: true, host: '127.0.0.1' },
		});
		previewServers.push(server);
		const baseUrl = `http://127.0.0.1:${port}`;
		await waitFor(
			async () => {
				const response = await fetch(`${baseUrl}/api/ping`);
				return response.ok && (await response.text()) === 'pong';
			},
			{ description: 'the previewed Worker artifact to serve', timeoutMs: 60_000 },
		);
	}, 180_000);

	it('bundles a configured pi-ai provider when the project has no direct pi-ai dependency', async () => {
		const fixture = createIsolatedFixture(minimalCloudflareProjectFiles());
		fixtures.push(fixture);
		// Resolution also falls back to the working directory, which here
		// reaches this package's own pi-ai install.
		const cwd = process.cwd();
		process.chdir(fixture.root);
		try {
			await buildFixture(fixture, { providers: ['anthropic'] });
		} finally {
			process.chdir(cwd);
		}

		expect(readWorkerJs(fixture)).toContain('anthropic-messages');
	}, 180_000);

	it('leaves the Workers AI binding provider out when providers excludes cloudflare and app.ts imports @flue/runtime/cloudflare', async () => {
		const fixture = createFixture(minimalCloudflareProjectFiles());
		fixtures.push(fixture);
		fixture.write(
			'src/app.ts',
			`import { Hono } from 'hono';
import { getDurableObjectIdentity } from '@flue/runtime/cloudflare';

const app = new Hono();
app.get('/api/identity', (c) => c.json(getDurableObjectIdentity()));

export default app;
`,
		);
		await buildFixture(fixture, { providers: [] });

		expect(readWorkerJs(fixture)).not.toContain(WORKERS_AI_PROVIDER_SENTINEL);
	}, 180_000);

	it('bundles the Workers AI binding provider when providers is omitted', async () => {
		const fixture = createFixture(minimalCloudflareProjectFiles());
		fixtures.push(fixture);
		await buildFixture(fixture);

		expect(readWorkerJs(fixture)).toContain(WORKERS_AI_PROVIDER_SENTINEL);
	}, 180_000);
});
