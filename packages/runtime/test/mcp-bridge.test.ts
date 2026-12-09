import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentTools,
} from '@earendil-works/pi-ai';
import { defineExtension, hook, MemoryStorage, ToolTask } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpConnectionError } from '../src/errors.ts';
import { FlueInstance } from '../src/instance.ts';
import { useMcpConnection } from '../src/mcp.ts';
import { setProvider, useModel } from '../src/model.ts';
import { useExtension } from '../src/render.ts';
import { onReport } from '../src/report.ts';
import { useTool } from '../src/tool.ts';

let faux: FauxProviderHandle;
let model: string;

function createProvider(): void {
	faux = fauxProvider({ provider: `pi-mcp-${crypto.randomUUID()}` });
	setProvider(faux.provider);
	model = `${faux.provider.id}/${faux.getModel().id}`;
}

/** An in-process MCP server exposing one `lookup` tool. */
function createLocalMcpServer(
	options: {
		inputSchema?: { type: 'object'; [key: string]: unknown };
		callToolResult?: { content: unknown[]; isError?: boolean };
	} = {},
) {
	const calls: unknown[] = [];
	const requests: string[] = [];
	const handler = createMcpHandler(() => {
		const server = new Server(
			{ name: 'local-test-server', version: '1.0.0' },
			{ capabilities: { tools: {} } },
		);
		server.setRequestHandler('tools/list', () => ({
			tools: [
				{
					name: 'lookup',
					description: 'Find a catalog entry.',
					inputSchema: options.inputSchema ?? { type: 'object', properties: {} },
				},
			],
		}));
		server.setRequestHandler('tools/call', (request) => {
			calls.push(request.params.arguments ?? {});
			return (options.callToolResult ?? {
				content: [{ type: 'text', text: 'Found flue.' }],
			}) as never;
		});
		return server;
	});
	return {
		url: 'https://mcp.local.test/mcp',
		calls,
		requests,
		fetch: async (input: string | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			requests.push(request.method);
			return handler.fetch(request);
		},
		close: () => handler.close(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('useMcpConnection()', () => {
	it('mounts the server tools and runs them when the connection resolves', async () => {
		createProvider();
		const local = createLocalMcpServer();
		let offered: string[] = [];
		let toolResult = '';
		faux.setResponses([
			(context) => {
				offered = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(fauxToolCall('mcp__catalog__lookup', {}), {
					stopReason: 'toolUse',
				});
			},
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1));
				return fauxAssistantMessage('done');
			},
		]);
		function Assistant() {
			useModel(model);
			useMcpConnection({ name: 'catalog', url: local.url, fetch: local.fetch });
			return '';
		}
		const instance = await FlueInstance.open({
			agent: Assistant,
			agentName: 'assistant',
			id: 'mcp-1',
			storage: new MemoryStorage(),
		});

		const reply = await instance.read(
			(await instance.submit({ kind: 'user', body: 'Look up flue.' })).submissionId,
		);

		expect(reply.status).toBe('done');
		expect(offered).toContain('mcp__catalog__lookup');
		expect(toolResult).toContain('Found flue.');
		await instance.close();
		await local.close();
	});

	it('connects only at the next admission when an idle instance reopens', async () => {
		createProvider();
		const local = createLocalMcpServer();
		const dir = await mkdtemp(join(tmpdir(), 'flue-mcp-'));
		const file = join(dir, 'instance.sqlite');
		faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')]);
		function Assistant() {
			useModel(model);
			useMcpConnection({ name: 'catalog', url: local.url, fetch: local.fetch });
			return '';
		}
		const options = { agent: Assistant, agentName: 'assistant', id: 'mcp-reopen' };
		const first = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		await first.read((await first.submit({ kind: 'user', body: 'hi' })).submissionId);
		await first.close();
		local.requests.length = 0;

		const reopened = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		expect(local.requests).toEqual([]);
		await reopened.read((await reopened.submit({ kind: 'user', body: 'again' })).submissionId);

		expect(local.requests.length).toBeGreaterThan(0);
		await reopened.close();
		await local.close();
		await rm(dir, { recursive: true, force: true });
	});

	it('opens an instance with interrupted work when an MCP server does not answer', async () => {
		createProvider();
		const local = createLocalMcpServer();
		const dir = await mkdtemp(join(tmpdir(), 'flue-mcp-'));
		const file = join(dir, 'instance.sqlite');
		let answering = true;
		let answer: (() => void) | undefined;
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const fetch = async (input: string | URL, init?: RequestInit) => {
			if (!answering) await answered;
			return local.fetch(input, init);
		};
		let entered: (() => void) | undefined;
		const enteredTool = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release: (() => void) | undefined;
		let proceed: (() => void) | undefined;
		const proceeded = new Promise<void>((resolve) => {
			proceed = resolve;
		});
		let restarted = false;
		const offered: string[][] = [];
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('wait', {}), { stopReason: 'toolUse' }),
			(context) => {
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage(fauxToolCall('wait', {}), { stopReason: 'toolUse' });
			},
			(context) => {
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage('done');
			},
		]);
		function Assistant() {
			useModel(model);
			useMcpConnection({ name: 'catalog', url: local.url, fetch });
			useTool({
				name: 'wait',
				description: 'Wait',
				run: async () => {
					if (restarted) {
						// The server answers once the resumed run is past its first request.
						answer?.();
						await proceeded;
						return 'ok';
					}
					entered?.();
					await new Promise<void>((resolve) => {
						release = resolve;
					});
					throw new Error('process went away');
				},
			});
			return '';
		}
		const options = { agent: Assistant, agentName: 'assistant', id: 'mcp-resume' };
		const first = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		const receipt = await first.submit({ kind: 'user', body: 'hi' });
		await enteredTool;
		// Close while the tool is mid-run: the run stays live in storage.
		const closing = first.close();
		release?.();
		await closing;
		answering = false;
		restarted = true;

		const reopened = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		await expect
			.poll(() => reopened.mcpTools([{ name: 'catalog', url: local.url, fetch }]).length)
			.toBe(1);
		proceed?.();
		const reply = await reopened.read(receipt.submissionId);

		expect(reply).toMatchObject({ status: 'done', text: 'done' });
		expect(offered).toEqual([['wait'], ['wait', 'mcp__catalog__lookup']]);
		await reopened.close();
		await local.close();
		await rm(dir, { recursive: true, force: true });
	});

	it('answers without the tools when an optional server cannot connect', async () => {
		createProvider();
		let offered: string[] = ['unset'];
		faux.setResponses([
			(context) => {
				offered = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage('done');
			},
		]);
		function Assistant() {
			useModel(model);
			useMcpConnection({
				name: 'flaky',
				url: 'https://flaky.local.test/mcp',
				fetch: async () => {
					throw new Error('unreachable');
				},
				optional: true,
			});
			return '';
		}
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const instance = await FlueInstance.open({
			agent: Assistant,
			agentName: 'assistant',
			id: 'mcp-2',
			storage: new MemoryStorage(),
		});

		const reply = await instance.read(
			(await instance.submit({ kind: 'user', body: 'hi' })).submissionId,
		);

		expect(reply.status).toBe('done');
		expect(offered).not.toContain('mcp__flaky__lookup');
		await instance.close();
	});

	it('rejects the delivery with an McpConnectionError when a required server cannot connect', async () => {
		createProvider();
		function Assistant() {
			useModel(model);
			useMcpConnection({
				name: 'required',
				url: 'https://down.local.test/mcp',
				fetch: async () => {
					throw new Error('unreachable');
				},
			});
			return '';
		}
		const instance = await FlueInstance.open({
			agent: Assistant,
			agentName: 'assistant',
			id: 'mcp-3',
			storage: new MemoryStorage(),
		});

		const rejection = await instance
			.submit({ kind: 'user', body: 'hi' })
			.catch((error: unknown) => error);
		expect(rejection).toBeInstanceOf(McpConnectionError);
		expect(rejection).toMatchObject({ status: 502, meta: { server: 'required' } });
		await instance.close();
	});

	it('rejects the render when two servers differ only in - and _', async () => {
		createProvider();
		function Assistant() {
			useModel(model);
			useMcpConnection({ name: 'my-api', url: 'https://mcp.example.test/a' });
			useMcpConnection({ name: 'my_api', url: 'https://mcp.example.test/b' });
			return '';
		}
		onReport(() => {});
		const instance = await FlueInstance.open({
			agent: Assistant,
			agentName: 'assistant',
			id: 'mcp-collide',
			storage: new MemoryStorage(),
		});

		await expect(instance.submit({ kind: 'user', body: 'hi' })).rejects.toMatchObject({
			type: 'agent_render_failed',
			cause: expect.objectContaining({
				message: expect.stringContaining('"my-api" and "my_api"'),
			}),
		});
		await instance.close();
	});

	it("offers the server's input schema as the tool's parameters when the connection resolves", async () => {
		createProvider();
		const local = createLocalMcpServer({
			inputSchema: {
				type: 'object',
				properties: { query: { type: 'string' } },
				required: ['query'],
			},
		});
		let parameters: unknown;
		faux.setResponses([
			(context) => {
				parameters = getCurrentTools(context.messages).find(
					(tool) => tool.name === 'mcp__catalog__lookup',
				)?.parameters;
				return fauxAssistantMessage('done');
			},
		]);
		function Assistant() {
			useModel(model);
			useMcpConnection({ name: 'catalog', url: local.url, fetch: local.fetch });
			return '';
		}
		const instance = await FlueInstance.open({
			agent: Assistant,
			agentName: 'assistant',
			id: 'mcp-schema',
			storage: new MemoryStorage(),
		});

		await instance.read((await instance.submit({ kind: 'user', body: 'hi' })).submissionId);

		expect(parameters).toEqual({
			type: 'object',
			properties: { query: { type: 'string' } },
			required: ['query'],
		});
		await instance.close();
		await local.close();
	});

	it('gives the model the text and images of the result when an MCP tool returns both', async () => {
		createProvider();
		const local = createLocalMcpServer({
			callToolResult: {
				content: [
					{ type: 'text', text: 'Chart attached.' },
					{ type: 'image', mimeType: 'image/png', data: 'YWJj' },
				],
			},
		});
		let toolResult: unknown;
		faux.setResponses([
			() =>
				fauxAssistantMessage(fauxToolCall('mcp__catalog__lookup', {}), { stopReason: 'toolUse' }),
			(context) => {
				toolResult = context.messages.at(-1);
				return fauxAssistantMessage('done');
			},
		]);
		function Assistant() {
			useModel(model);
			useMcpConnection({ name: 'catalog', url: local.url, fetch: local.fetch });
			return '';
		}
		const instance = await FlueInstance.open({
			agent: Assistant,
			agentName: 'assistant',
			id: 'mcp-image',
			storage: new MemoryStorage(),
		});

		await instance.read((await instance.submit({ kind: 'user', body: 'Chart it.' })).submissionId);

		expect(toolResult).toMatchObject({
			role: 'toolResult',
			isError: false,
			content: [
				{ type: 'text', text: 'Chart attached.' },
				{ type: 'image', mimeType: 'image/png', data: 'YWJj' },
			],
		});
		await instance.close();
		await local.close();
	});

	it('blocks an MCP tool call when a useExtension beforeTool hook blocks its name', async () => {
		createProvider();
		const local = createLocalMcpServer();
		let toolResult = '';
		faux.setResponses([
			() =>
				fauxAssistantMessage(fauxToolCall('mcp__catalog__lookup', { query: 'flue' }), {
					stopReason: 'toolUse',
				}),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1));
				return fauxAssistantMessage('done');
			},
		]);
		const Gate = defineExtension({
			name: 'gate',
			hooks: [
				hook(ToolTask, {
					beforeTool: (call) =>
						call.name === 'mcp__catalog__lookup' ? { block: 'Needs approval.' } : undefined,
				}),
			],
		});
		function Assistant() {
			useModel(model);
			useExtension(Gate);
			useMcpConnection({ name: 'catalog', url: local.url, fetch: local.fetch });
			return '';
		}
		const instance = await FlueInstance.open({
			agent: Assistant,
			agentName: 'assistant',
			id: 'mcp-gate',
			storage: new MemoryStorage(),
		});

		await instance.read(
			(await instance.submit({ kind: 'user', body: 'Look up flue.' })).submissionId,
		);

		expect(toolResult).toContain('Needs approval.');
		expect(local.calls).toEqual([]);
		await instance.close();
		await local.close();
	});
});
