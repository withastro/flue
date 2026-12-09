import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { createMcpConnectionCache } from '../src/mcp.ts';
import type { McpConnectionDefinition } from '../src/types.ts';

/** Call an adapted MCP tool the way Pi does, with the call's arguments. */
function callMcpTool(tool: ToolRegistration | undefined, args: Record<string, unknown> = {}) {
	if (!tool) throw new Error('Expected an adapted MCP tool.');
	return tool.execute(args, {} as never, BACKGROUND_CONTEXT);
}

/** One connection from a fresh cache, as an instance's first delivery makes it. */
function connect(definition: McpConnectionDefinition) {
	return createMcpConnectionCache({ onChange: () => {} }).resolve(definition);
}

describe('createMcpConnectionCache() tools', () => {
	it('gives every colliding tool a hash suffix when two tool names sanitize to the same name', async () => {
		const local = createLocalMcpServer({
			tools: [
				{ name: 'read/value', inputSchema: { type: 'object' } },
				{ name: 'read value', inputSchema: { type: 'object' } },
				{ name: 'lookup', inputSchema: { type: 'object' } },
			],
		});
		const connection = await connect({
			name: 'catalog',
			url: local.url,
			fetch: local.fetch,
		});

		expect(connection.tools.map((tool) => tool.name)).toEqual([
			'mcp__catalog__read_value_21d361cb',
			'mcp__catalog__read_value_b51ec16e',
			'mcp__catalog__lookup',
		]);
		expect(connection.tools[0]?.description).toBe('MCP tool "read/value" from server "catalog".');
		await connection.close();
	});

	it('excludes a required-task MCP tool and reports it when the server lists one', async () => {
		const local = createLocalMcpServer({
			tools: [
				{
					name: 'long-running',
					inputSchema: { type: 'object' },
					execution: { taskSupport: 'required' },
				},
				{ name: 'refresh', inputSchema: { type: 'object' } },
			],
		});
		const cache = createMcpConnectionCache({ onChange: () => {} });
		const connection = await cache.resolve({
			name: 'catalog',
			url: local.url,
			fetch: local.fetch,
		});

		expect(connection.tools.map((tool) => tool.name)).toEqual(['mcp__catalog__refresh']);
		expect(connection.skipped).toEqual(['long-running']);
		await cache.close();
	});

	it('adapts only allowlisted tools, in allowlist order, when a tools allowlist is provided', async () => {
		const local = createLocalMcpServer({
			tools: [
				{ name: 'lookup', inputSchema: { type: 'object' } },
				{ name: 'refresh', inputSchema: { type: 'object' } },
				{ name: 'inspect', inputSchema: { type: 'object' } },
			],
		});
		const connection = await connect({
			name: 'catalog',
			url: local.url,
			fetch: local.fetch,
			tools: ['inspect', 'lookup'],
		});

		expect(connection.tools.map((tool) => tool.name)).toEqual([
			'mcp__catalog__inspect',
			'mcp__catalog__lookup',
		]);
		await connection.close();
	});

	it('rejects the connection when the allowlist names a tool the server does not expose', async () => {
		const local = createLocalMcpServer({
			tools: [
				{ name: 'lookup', inputSchema: { type: 'object' } },
				{ name: 'refresh', inputSchema: { type: 'object' } },
			],
		});

		await expect(
			connect({
				name: 'catalog',
				url: local.url,
				fetch: local.fetch,
				tools: ['lookupp'],
			}),
		).rejects.toThrow(
			'[flue] MCP server "catalog" does not expose "lookupp" named in the tools allowlist. Discovered tools: lookup, refresh.',
		);
	});

	it("calls the server with the call's data and returns the result text when an adapted tool executes", async () => {
		const local = createLocalMcpServer();
		const connection = await connect({
			name: 'catalog',
			url: local.url,
			fetch: local.fetch,
		});

		await expect(callMcpTool(connection.tools[0], { query: 'flue' })).resolves.toEqual({
			output: [{ type: 'text', text: 'Found.' }],
		});
		expect(local.calls).toEqual([{ name: 'lookup', arguments: { query: 'flue' } }]);
		await connection.close();
	});

	it("asks the auth provider for a token before every request when the definition's auth is a provider", async () => {
		const local = createLocalMcpServer();
		let issued = 0;
		const connection = await connect({
			name: 'catalog',
			url: local.url,
			fetch: local.fetch,
			auth: { token: async () => `token-${issued++}` },
		});
		await callMcpTool(connection.tools[0]);

		const tokens = local.requests.map((request) => request.headers.get('authorization'));
		// Connect, discovery, and the tool call each carried a freshly issued token.
		expect(tokens[0]).toBe('Bearer token-0');
		expect(tokens.length).toBeGreaterThanOrEqual(3);
		expect(new Set(tokens).size).toBe(tokens.length);
		await connection.close();
	});
});

describe('createMcpConnectionCache()', () => {
	it('retries the connect on the next resolve when a connect fails', async () => {
		const local = createLocalMcpServer();
		const cache = createMcpConnectionCache({ onChange: () => {} });
		let failNext = true;
		const flakyFetch = async (input: string | URL, init?: RequestInit) => {
			if (failNext) {
				failNext = false;
				throw new Error('connect refused');
			}
			return local.fetch(input, init);
		};
		const definition = { name: 'catalog', url: local.url, fetch: flakyFetch };

		await expect(cache.resolve(definition)).rejects.toThrow('connect refused');
		const connection = await cache.resolve(definition);

		expect(connection.tools.map((tool) => tool.name)).toEqual(['mcp__catalog__lookup']);
		await cache.close();
	});

	it('unmounts the connection and reconnects on the next resolve when the server drops its session', async () => {
		const local = createLocalMcpServer();
		let session = 'session-1';
		let dropped = false;
		// A sessionful server: it assigns a session id, and once restarted answers 404 to the old one.
		const sessionful = async (input: string | URL, init?: RequestInit) => {
			const sent = new Headers(init?.headers).get('mcp-session-id');
			if (dropped && sent === 'session-1') return new Response('unknown session', { status: 404 });
			const response = await local.fetch(input, init);
			const headers = new Headers(response.headers);
			headers.set('mcp-session-id', session);
			return new Response(response.body, { status: response.status, headers });
		};
		const cache = createMcpConnectionCache({ onChange: () => {} });
		const definition = { name: 'catalog', url: local.url, fetch: sessionful };
		const first = await cache.resolve(definition);

		dropped = true;
		session = 'session-2';
		await expect(callMcpTool(first.tools[0])).rejects.toThrow('MCP session expired');
		await vi.waitFor(() => expect(cache.peek(definition)).toBeUndefined());
		const reconnected = await cache.resolve(definition);

		expect(reconnected).not.toBe(first);
		await expect(callMcpTool(reconnected.tools[0])).resolves.toEqual({
			output: [{ type: 'text', text: 'Found.' }],
		});
		await cache.close();
	});
});

interface LocalMcpTool {
	name: string;
	title?: string;
	description?: string;
	inputSchema: { type: 'object'; [key: string]: unknown };
	annotations?: Record<string, unknown>;
	execution?: { taskSupport: 'forbidden' | 'optional' | 'required' };
}

/** An in-process MCP server over Streamable HTTP, reached through its `fetch`. */
function createLocalMcpServer(
	options: {
		tools?: LocalMcpTool[];
		callToolResult?: { content: unknown[]; isError?: boolean };
	} = {},
) {
	const requests: Array<{ method: string; headers: Headers }> = [];
	const calls: unknown[] = [];
	const handler = createMcpHandler(() => {
		const server = new Server(
			{ name: 'local-test-server', version: '1.0.0' },
			{ capabilities: { tools: {} } },
		);
		server.setRequestHandler('tools/list', () => ({
			tools: options.tools ?? [
				{
					name: 'lookup',
					description: 'Find a catalog entry.',
					inputSchema: { type: 'object', properties: {} },
				},
			],
		}));
		server.setRequestHandler('tools/call', (request) => {
			calls.push({ name: request.params.name, arguments: request.params.arguments });
			return (options.callToolResult ?? { content: [{ type: 'text', text: 'Found.' }] }) as never;
		});
		return server;
	});
	return {
		url: 'https://mcp.local.test/mcp',
		requests,
		calls,
		fetch: async (input: string | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			requests.push({ method: request.method, headers: new Headers(request.headers) });
			return handler.fetch(request);
		},
	};
}
