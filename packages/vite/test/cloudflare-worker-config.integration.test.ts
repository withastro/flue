/**
 * Flue's Cloudflare worker configuration through the sibling plugin's public
 * `config` customizer: `cloudflare({ config: flueWorkerConfig() })` receives
 * the config the sibling loaded from the user's `cloudflare.config.ts`, and
 * Flue contributes the virtual Worker entry and one Durable Object export per
 * agent class in memory — nothing is generated into the project tree.
 *
 * Merge semantics are asserted through the real sibling plugin: a wrapping
 * customizer (the user-composable form) captures the config Flue returns,
 * exactly what the sibling validates and consumes.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import { type Plugin, resolveConfig } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import type { FlueVitePluginApi } from '../src/index.ts';
import { flue, flueWorkerConfig } from '../src/index.ts';
import {
	CF_ECHO_AGENT_MODULE,
	CF_WRITER_AGENT_MODULE,
	cloudflareConfigModule,
	cloudflareTestModelModule,
} from './helpers/cloudflare-fixture.ts';
import { createFixture, type Fixture } from './helpers/fixture.ts';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const fixtures: Fixture[] = [];

afterEach(() => {
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

/** A one-agent project (`echo`) with its own package root. */
function projectRoot(extraFiles: Record<string, string> = {}): string {
	const fixture = createFixture({
		'worker-config-proof/package.json': `${JSON.stringify({ name: 'worker-config-proof', type: 'module' })}\n`,
		'worker-config-proof/src/test-model.ts': cloudflareTestModelModule(1),
		'worker-config-proof/src/agents/echo.ts': CF_ECHO_AGENT_MODULE,
		'worker-config-proof/src/app.ts': `import { Hono } from 'hono';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Echo } from './agents/echo.ts';
const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));
app.route('/agents/echo', createAgentRouter(Echo));
export default app;
`,
		...Object.fromEntries(
			Object.entries(extraFiles).map(([relPath, content]) => [
				`worker-config-proof/${relPath}`,
				content,
			]),
		),
	});
	fixtures.push(fixture);
	return path.join(fixture.root, 'worker-config-proof');
}

interface CapturedConfig {
	worker: {
		name?: string;
		entrypoint?: string;
		compatibilityDate?: string;
		compatibilityFlags?: string[];
		env?: Record<string, unknown>;
		exports?: Record<string, Record<string, unknown>>;
		[key: string]: unknown;
	};
	containers?: unknown[];
}

/**
 * Resolve a Vite config with the real sibling plugin, capturing the config
 * Flue's customizer returned — the user-composable wrapping form.
 */
async function resolveWithCapture(options: { root: string; fluePlugins?: Plugin[] }) {
	const fluePlugins = options.fluePlugins ?? flue();
	let captured: CapturedConfig | undefined;
	const customizer = flueWorkerConfig();
	const resolved = await resolveConfig(
		{
			root: options.root,
			configFile: false,
			logLevel: 'error',
			plugins: [
				fluePlugins,
				cloudflare({
					types: { generate: false },
					config: (config) => {
						const customized = customizer(config);
						captured = JSON.parse(JSON.stringify(customized)) as CapturedConfig;
						return customized;
					},
				}),
			],
		},
		'serve',
	);
	if (!captured) throw new Error('The sibling plugin never invoked the config customizer.');
	return { resolved, captured, fluePlugins };
}

function flueApiOf(plugins: Plugin[]): FlueVitePluginApi {
	const core = plugins.find((plugin) => plugin.name === 'flue');
	if (!core) throw new Error('flue core plugin missing');
	return core.api as FlueVitePluginApi;
}

function findGeneratedArtifacts(root: string): string[] {
	return fs
		.readdirSync(root)
		.filter((name) => name === '.flue-vite' || name.startsWith('.flue-vite.'));
}

describe('flueWorkerConfig()', () => {
	it('contributes the virtual Worker entry, nodejs_compat, and one live export per agent class when cloudflare.config.ts names only the Worker', async () => {
		const root = projectRoot({
			'cloudflare.config.ts': cloudflareConfigModule({ name: 'worker-config-proof' }),
			'src/agents/writer.ts': CF_WRITER_AGENT_MODULE,
		});
		const { captured, fluePlugins } = await resolveWithCapture({ root });

		expect(captured.worker.entrypoint).toBe('virtual:flue/worker');
		expect(captured.worker.compatibilityFlags).toContain('nodejs_compat');
		expect(captured.worker.exports).toEqual({
			FlueEchoAgent: { type: 'durable-object', storage: 'sqlite' },
			FlueWriterAgent: { type: 'durable-object', storage: 'sqlite' },
		});
		// The generated entry reaches agents through the Worker's own exports.
		expect(captured.worker.env).toBeUndefined();

		// Nothing was generated into the project tree.
		expect(findGeneratedArtifacts(root)).toEqual([]);

		const api = flueApiOf(fluePlugins);
		expect(api.resolved?.target).toBe('cloudflare');
		expect(api.resolved?.agents.map((agent) => agent.agentName)).toEqual(['echo', 'writer']);
	});

	it('passes authored values through and keeps user exports next to the generated ones when cloudflare.config.ts declares its own', async () => {
		const root = projectRoot({
			'cloudflare.config.ts': cloudflareConfigModule({
				name: 'authored-name',
				env: { CUSTOM: { type: 'text', value: 'kept' } },
				exports: {
					Counter: { type: 'durable-object', storage: 'sqlite' },
					FlueOldAgent: { type: 'durable-object', state: 'deleted' },
				},
			}),
			'src/cloudflare.ts': `import { DurableObject } from 'cloudflare:workers';\nexport class Counter extends DurableObject {}\n`,
		});
		const { captured } = await resolveWithCapture({ root });

		expect(captured.worker.name).toBe('authored-name');
		expect(captured.worker.compatibilityDate).toBe('2026-06-01');
		expect(captured.worker.env).toEqual({ CUSTOM: { type: 'text', value: 'kept' } });
		expect(captured.worker.exports).toEqual({
			FlueEchoAgent: { type: 'durable-object', storage: 'sqlite' },
			Counter: { type: 'durable-object', storage: 'sqlite' },
			FlueOldAgent: { type: 'durable-object', state: 'deleted' },
		});
	});

	it('keeps the user entry for a generated class when it attaches a container', async () => {
		const root = projectRoot({
			Dockerfile: 'FROM alpine\n',
			'cloudflare.config.ts': `import { defineConfig, defineContainer, exports } from 'cf/config';

const sandbox = defineContainer({
	name: 'worker-config-proof-sandbox',
	schedulingPolicy: 'durable-object',
	images: { sandbox: { dockerfile: './Dockerfile' } },
});

export default defineConfig({
	worker: {
		name: 'worker-config-proof',
		compatibilityDate: '2026-06-01',
		exports: {
			FlueEchoAgent: exports.durableObject({ storage: 'sqlite', container: sandbox }),
		},
	},
	containers: [sandbox],
});
`,
		});
		const { captured } = await resolveWithCapture({ root });

		expect(captured.worker.exports?.FlueEchoAgent).toMatchObject({
			type: 'durable-object',
			storage: 'sqlite',
			container: 'worker-config-proof-sandbox',
		});
		expect(captured.containers).toHaveLength(1);
	});

	it('rejects the config when the user retires the class of an agent that still exists', async () => {
		const root = projectRoot({
			'cloudflare.config.ts': cloudflareConfigModule({
				exports: { FlueEchoAgent: { type: 'durable-object', state: 'deleted' } },
			}),
		});
		await expect(resolveWithCapture({ root })).rejects.toThrow('worker.exports.FlueEchoAgent');
	});

	it('works through the published package shape when vite --config points outside the root', async () => {
		const root = projectRoot({ 'cloudflare.config.ts': cloudflareConfigModule() });
		// The config file lives OUTSIDE the project root and imports the real
		// installed package shape: `@flue/vite` resolves through a node_modules
		// link to this package's dist build.
		fs.mkdirSync(path.join(root, 'node_modules', '@flue'), { recursive: true });
		fs.symlinkSync(PACKAGE_DIR, path.join(root, 'node_modules', '@flue', 'vite'), 'dir');
		const configPath = path.join(root, 'config', 'vite.custom.mts');
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(
			configPath,
			`import { cloudflare } from '@cloudflare/vite-plugin';
import { flue, flueWorkerConfig } from '@flue/vite';
export default {
	root: ${JSON.stringify(root)},
	logLevel: 'error',
	plugins: [flue(), cloudflare({ types: { generate: false }, config: flueWorkerConfig() })],
};
`,
			'utf8',
		);
		const resolved = await resolveConfig({ configFile: configPath }, 'serve');
		const core = resolved.plugins.find((plugin) => plugin.name === 'flue');
		const api = core?.api as FlueVitePluginApi | undefined;
		expect(api?.resolved?.target).toBe('cloudflare');
		expect(api?.resolved?.agents.map((agent) => agent.agentName)).toEqual(['echo']);
		expect(findGeneratedArtifacts(root)).toEqual([]);
	});
});

describe('flue() beside cloudflare()', () => {
	it('rejects the config when the project has no cloudflare.config.ts', async () => {
		const root = projectRoot();
		await expect(resolveWithCapture({ root })).rejects.toThrow('cloudflare.config.ts');
	});
});
