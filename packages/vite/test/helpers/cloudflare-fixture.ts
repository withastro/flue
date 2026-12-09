/**
 * Cloudflare-target project fixtures for the `flue()` + `cloudflare()`
 * sibling integration tests.
 *
 * The offline fake-model pattern differs from the Node fixtures: workerd has
 * no `node:http` server, so the fake OpenAI-completions endpoint runs in the
 * TEST process ({@link startFakeModelServer}) and the fixture's
 * `src/test-model.ts` only registers a provider pointing at it — worker
 * outbound `fetch` reaches the loopback listener.
 */
import { createServer, type Server } from 'node:http';

/**
 * The bare imports the Flue app Worker reaches through the workspace-linked
 * `@flue/runtime` (those only it depends on are resolved through it). A
 * linked package is not pre-bundled, so without this list the optimizer
 * finds these one request at a time and re-bundles while the Worker is
 * loading. Each re-bundle reloads the Worker's module graph, which can
 * replace a shared chunk a pending import still names, and which replaces a
 * Durable Object's running instance with one of the re-evaluated class. Pass
 * it as the Worker environment's `optimizeDeps.include`.
 */
export const FLUE_WORKER_DEPS = [
	'@flue/runtime > @earendil-works/chord',
	'@flue/runtime > @earendil-works/chord/context',
	'@flue/runtime > @earendil-works/chord/delta',
	'@earendil-works/pi-ai',
	'@earendil-works/pi-ai/api/anthropic-messages.lazy',
	'@earendil-works/pi-ai/api/cloudflare-ai-binding',
	'@earendil-works/pi-ai/api/openai-completions',
	'@earendil-works/pi-ai/api/openai-completions.lazy',
	'@earendil-works/pi-ai/api/openai-prompt-cache',
	'@earendil-works/pi-ai/api/openai-responses-shared',
	'@earendil-works/pi-ai/api/openai-responses.lazy',
	'@earendil-works/pi-ai/providers/all',
	'@earendil-works/pi-ai/providers/cloudflare-ai-gateway',
	'@earendil-works/pi-ai/providers/cloudflare-workers-ai',
	'@flue/runtime > @earendil-works/pi-durable',
	'@flue/runtime > @earendil-works/pi-durable/env',
	'@flue/runtime > @earendil-works/pi-durable/tools',
	'@flue/runtime > @earendil-works/pi-mcp',
	'@flue/runtime > @valibot/to-json-schema',
	'agents',
	'agents/harness/pi',
	'hono',
	'@flue/runtime > js-yaml',
	'ulidx',
	'@flue/runtime > valibot',
];

export interface FakeModelServer {
	readonly port: number;
	close(): Promise<void>;
}

/**
 * A fake OpenAI-completions SSE endpoint (mirrors the runtime's
 * providers.test.ts response shape), listening on a loopback port in the test
 * process. `hold` delays a request's response until the promise it returns
 * settles.
 */
export async function startFakeModelServer(
	options: { hold?: () => Promise<void> } = {},
): Promise<FakeModelServer> {
	const server: Server = createServer((req, res) => {
		req.resume();
		req.on('end', async () => {
			await options.hold?.();
			const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.end(
				[
					chunk({
						id: 'chunk-1',
						object: 'chat.completion.chunk',
						created: 1,
						choices: [
							{
								index: 0,
								delta: { role: 'assistant', content: 'Hello from the fake model.' },
								finish_reason: null,
							},
						],
					}),
					chunk({
						id: 'chunk-1',
						object: 'chat.completion.chunk',
						created: 1,
						choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
					'data: [DONE]\n\n',
				].join(''),
			);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (typeof address !== 'object' || !address) throw new Error('No fake-model port assigned.');
	return {
		port: address.port,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}

/** Provider registration module pointing at the test-process fake model. */
export function cloudflareTestModelModule(modelPort: number): string {
	return `import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { setProvider } from '@flue/runtime';

setProvider(createProvider({
	id: 'flue-test',
	auth: { apiKey: { name: 'flue test key', resolve: async () => ({ auth: { apiKey: 'test-key' } }) } },
	models: [{
		id: 'fake-model',
		name: 'fake-model',
		api: 'openai-completions',
		provider: 'flue-test',
		baseUrl: 'http://127.0.0.1:${modelPort}/v1',
		reasoning: false,
		input: ['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 0,
		maxTokens: 0,
	}],
	api: openAICompletionsApi(),
}));
`;
}

export const CF_ECHO_AGENT_MODULE = `'use agent';
import { useModel } from '@flue/runtime';
export function Echo() {
	useModel('flue-test/fake-model');
}
Echo.agentName = 'echo';
`;

/** A second agent, distinct identity from {@link CF_ECHO_AGENT_MODULE}'s. */
export const CF_WRITER_AGENT_MODULE = `'use agent';
import { useModel } from '@flue/runtime';
export function Writer() {
	useModel('flue-test/fake-model');
}
Writer.agentName = 'writer';
`;

const CF_BASIC_APP_MODULE = `import { Hono } from 'hono';
import { dispatch } from '@flue/runtime';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Echo } from './agents/echo.ts';

const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));
// Worker code reaching an instance programmatically (a cron or queue handler would do the same).
app.post('/api/dispatch/:id', async (c) =>
	c.json(await dispatch(Echo, { id: c.req.param('id'), message: await c.req.text() })),
);
app.route('/agents/echo', createAgentRouter(Echo));

export default app;
`;

/**
 * A user-authored `cloudflare.config.ts` meeting Flue's compat floor. `worker`
 * fields are serialized as literals: the `cf/config` builders produce the
 * same plain objects.
 */
export function cloudflareConfigModule(worker: Record<string, unknown> = {}): string {
	const fields = { name: 'flue-cf-fixture', compatibilityDate: '2026-06-01', ...worker };
	return `import { defineConfig } from 'cf/config';

export default defineConfig({
	worker: ${JSON.stringify(fields, null, '\t').replace(/\n/g, '\n\t')},
});
`;
}

/** A minimal runnable Cloudflare project: one mounted agent + one custom route. */
export function basicCloudflareProjectFiles(options: {
	modelPort: number;
	workerName?: string;
}): Record<string, string> {
	return {
		'cloudflare.config.ts': cloudflareConfigModule({
			name: options.workerName ?? 'flue-cf-fixture',
		}),
		'src/test-model.ts': cloudflareTestModelModule(options.modelPort),
		'src/agents/echo.ts': CF_ECHO_AGENT_MODULE,
		'src/app.ts': CF_BASIC_APP_MODULE,
	};
}
