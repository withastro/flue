/**
 * Agent code reads its Durable Object context on the paths Pi drives from the
 * Durable Object's own entry points: an MCP tool call during a delivered
 * run, and a `useExtension` tool in a run an alarm resumes after the object
 * was evicted.
 */
import * as fs from 'node:fs';
import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import * as path from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { createServer, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { flue, flueWorkerConfig } from '../src/index.ts';
import { cloudflareConfigModule, cloudflareTestModelModule } from './helpers/cloudflare-fixture.ts';
import { createFixture, type Fixture, getAvailablePort, waitFor } from './helpers/fixture.ts';

const fixtures: Fixture[] = [];
const servers: ViteDevServer[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.close().catch(() => undefined);
	}
	for (const close of closers.splice(0)) await close();
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

/** What the fake model answers one request with; `hold` never answers. */
type ModelTurn = { text: string } | { toolCall: string } | 'hold';

/**
 * A fake OpenAI-completions endpoint that answers each request with the next
 * scripted turn. A turn function sees the request body, so a final answer
 * can repeat the tool result it was sent.
 */
async function startScriptedModel(script: ((body: string) => ModelTurn)[]) {
	const requests: string[] = [];
	const held: ServerResponse[] = [];
	const server = createHttpServer((req, res) => {
		let body = '';
		req.on('data', (chunk) => {
			body += chunk;
		});
		req.on('end', () => {
			const turn = script[requests.length]?.(body) ?? { text: 'unscripted' };
			requests.push(body);
			if (turn === 'hold') {
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				held.push(res);
				return;
			}
			const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
			const delta =
				'text' in turn
					? { role: 'assistant', content: turn.text }
					: {
							role: 'assistant',
							tool_calls: [
								{
									index: 0,
									id: `call-${requests.length}`,
									type: 'function',
									function: { name: turn.toolCall, arguments: '{}' },
								},
							],
						};
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.end(
				[
					chunk({
						id: 'chunk-1',
						object: 'chat.completion.chunk',
						created: 1,
						choices: [{ index: 0, delta, finish_reason: null }],
					}),
					chunk({
						id: 'chunk-1',
						object: 'chat.completion.chunk',
						created: 1,
						choices: [
							{ index: 0, delta: {}, finish_reason: 'text' in turn ? 'stop' : 'tool_calls' },
						],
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
	closers.push(
		() =>
			new Promise<void>((resolve) => {
				for (const res of held) res.destroy();
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	);
	return { port: address.port, requests };
}

/** The text of the last tool result in an OpenAI-completions request body. */
function lastToolResult(body: string): string {
	const messages = (JSON.parse(body) as { messages: { role: string; content: unknown }[] })
		.messages;
	const result = messages.findLast((message) => message.role === 'tool');
	if (typeof result?.content === 'string') return result.content;
	if (Array.isArray(result?.content)) {
		return result.content.map((part: { text?: string }) => part.text ?? '').join('');
	}
	return 'no tool result';
}

const PROBE_AGENT_MODULE = `'use agent';
import { useExtension, useMcpConnection, useModel } from '@flue/runtime';
import { getDurableObjectIdentity } from '@flue/runtime/cloudflare';

/** A streamable-HTTP MCP server answering in JSON, with one tool that reads the context. */
async function contextMcp(input, init) {
	const request = new Request(input, init);
	if (request.method !== 'POST') return new Response(null, { status: 405 });
	const message = await request.json();
	if (message.id === undefined) return new Response(null, { status: 202 });
	let result;
	if (message.method === 'initialize') {
		result = {
			protocolVersion: message.params.protocolVersion,
			capabilities: { tools: {} },
			serverInfo: { name: 'context', version: '1.0.0' },
		};
	} else if (message.method === 'tools/list') {
		result = {
			tools: [{ name: 'where', description: 'Name the hosting object.', inputSchema: { type: 'object', properties: {} } }],
		};
	} else if (message.method === 'tools/call') {
		result = { content: [{ type: 'text', text: 'mcp:' + getDurableObjectIdentity().name }] };
	} else {
		return Response.json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } });
	}
	return Response.json({ jsonrpc: '2.0', id: message.id, result });
}

const contextExtension = {
	name: 'context',
	tools: [
		{
			name: 'cf_where',
			label: 'cf_where',
			description: 'Name the hosting object.',
			parameters: { type: 'object', properties: {}, additionalProperties: false },
			async execute() {
				return { output: [{ type: 'text', text: 'extension:' + getDurableObjectIdentity().name }] };
			},
		},
	],
};

export function Probe() {
	useModel('flue-test/fake-model');
	useMcpConnection({ name: 'ctx', url: 'https://mcp.context.test/mcp', fetch: contextMcp });
	useExtension(contextExtension);
	return '';
}
Probe.agentName = 'probe';
`;

const PROBE_APP_MODULE = `import { Hono } from 'hono';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Probe } from './agents/probe.ts';

const app = new Hono();
app.get('/api/ping', (c) => c.text('pong'));
app.route('/agents/probe', createAgentRouter(Probe));

export default app;
`;

function probeFixture(modelPort: number): Fixture {
	const fixture = createFixture({
		'cloudflare.config.ts': cloudflareConfigModule({ name: 'flue-cf-context' }),
		'src/test-model.ts': cloudflareTestModelModule(modelPort),
		'src/agents/probe.ts': PROBE_AGENT_MODULE,
		'src/app.ts': PROBE_APP_MODULE,
	});
	fixtures.push(fixture);
	return fixture;
}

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

async function deliver(baseUrl: string, id: string, body: string): Promise<number> {
	const admitted = await fetch(`${baseUrl}/agents/probe/${id}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ message: { kind: 'user', body } }),
	});
	expect(admitted.status).toBe(202);
	return ((await admitted.json()) as { submissionId: number }).submissionId;
}

describe('getDurableObjectIdentity() (cloudflare target)', () => {
	it('reads the hosting object inside an MCP tool call when the model calls the tool', async () => {
		const model = await startScriptedModel([
			() => ({ toolCall: 'mcp__ctx__where' }),
			(body) => ({ text: lastToolResult(body) }),
		]);
		const { baseUrl } = await startDev(probeFixture(model.port), false);

		const submissionId = await deliver(baseUrl, 'mcp-1', 'where are you?');
		const settled = await fetch(
			`${baseUrl}/agents/probe/mcp-1/submissions/${submissionId}?wait=30`,
		);

		expect(await settled.json()).toMatchObject({ status: 'done', text: 'mcp:mcp-1' });
	}, 120_000);

	it('reads the hosting object inside a useExtension tool when an alarm resumes an evicted instance', async () => {
		const model = await startScriptedModel([
			() => 'hold',
			() => ({ toolCall: 'cf_where' }),
			(body) => ({ text: lastToolResult(body) }),
		]);
		const fixture = probeFixture(model.port);
		const persistState = { path: path.join(fixture.root, '.dev-state') };
		fs.mkdirSync(persistState.path, { recursive: true });

		// The run starts and is mid-generation when the object goes away.
		const first = await startDev(fixture, persistState);
		const submissionId = await deliver(first.baseUrl, 'alarm-1', 'where are you?');
		await waitFor(async () => model.requests.length === 1, {
			description: 'the first model request',
			timeoutMs: 30_000,
		});
		await first.server.close();
		servers.splice(servers.indexOf(first.server), 1);

		// Nothing addresses the object again until its wake alarm has resumed the run.
		const second = await startDev(fixture, persistState);
		await waitFor(async () => model.requests.length === 3, {
			description: 'the alarm-resumed run to call the extension tool and answer',
			timeoutMs: 90_000,
		});
		const settled = await fetch(
			`${second.baseUrl}/agents/probe/alarm-1/submissions/${submissionId}?wait=30`,
		);

		expect(await settled.json()).toMatchObject({ status: 'done', text: 'extension:alarm-1' });
	}, 240_000);
});
