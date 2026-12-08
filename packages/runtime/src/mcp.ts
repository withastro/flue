import type { ToolRegistration } from '@earendil-works/pi-durable';
import {
	type AuthProvider,
	type CallToolResult,
	createMcpToolName,
	limitMcpContent,
	McpClient,
	type McpRequestOptions,
	McpSessionExpiredError,
	mcpNamespace,
	normalizeMcpInputSchema,
	StreamableHttpTransport,
	type Tool,
	toMcpModelContent,
} from '@earendil-works/pi-mcp';
import { version as runtimeVersion } from '../package.json' with { type: 'json' };
import { imageDataLength, MAX_IMAGE_DATA_LENGTH } from './entries.ts';
import { requireAgentFrame } from './render.ts';
import type { McpConnectionDefinition } from './types.ts';
import { assertKnownKeys, assertNonEmptyString, isPlainObject, isRecord } from './util.ts';

export type { McpAuth, McpConnectionDefinition } from './types.ts';

const DEFINITION_KEYS = new Set<string>([
	'name',
	'url',
	'auth',
	'headers',
	'fetch',
	'requestTimeoutMs',
	'tools',
	'optional',
]);

/**
 * Validate an MCP connection definition. Shared between
 * {@link defineMcpConnection} (module-load time) and
 * {@link useMcpConnection} (mount time) so a definition can reach the mount
 * site without passing through the helper.
 */
function assertMcpConnectionDefinition(
	definition: unknown,
	source: string,
): asserts definition is McpConnectionDefinition {
	if (!isRecord(definition)) {
		throw new Error(`[flue] ${source} requires a definition object: { name, url, ... }.`);
	}
	const candidate = definition as Partial<McpConnectionDefinition>;
	const { name } = candidate;
	assertNonEmptyString(name, `${source} name`);
	assertKnownKeys(definition, DEFINITION_KEYS, `${source} "${name}"`);
	const { url } = candidate;
	if (typeof url !== 'string' && !(url instanceof URL)) {
		throw new Error(`[flue] ${source} "${name}" requires \`url\`: the MCP server endpoint.`);
	}
	if (typeof url === 'string' && !URL.canParse(url)) {
		throw new Error(
			`[flue] ${source} "${name}" url ${JSON.stringify(url)} is not a valid absolute URL.`,
		);
	}
	if (candidate.auth !== undefined) {
		const auth: unknown = candidate.auth;
		const validStatic = typeof auth === 'string' && auth.length > 0;
		const validProvider =
			typeof auth === 'object' &&
			auth !== null &&
			typeof (auth as { token?: unknown }).token === 'function';
		if (!validStatic && !validProvider) {
			throw new Error(
				`[flue] ${source} "${name}" auth must be a bearer token or an auth provider: { token(), onUnauthorized? }.`,
			);
		}
	}
	if (
		candidate.headers !== undefined &&
		(!isPlainObject(candidate.headers) ||
			Object.values(candidate.headers).some((value) => typeof value !== 'string'))
	) {
		throw new Error(
			`[flue] ${source} "${name}" headers must be a plain object of string header values; for credentials, use \`auth\`.`,
		);
	}
	if (candidate.fetch !== undefined && typeof candidate.fetch !== 'function') {
		throw new Error(`[flue] ${source} "${name}" fetch must be a function.`);
	}
	if (
		candidate.requestTimeoutMs !== undefined &&
		(typeof candidate.requestTimeoutMs !== 'number' ||
			!Number.isFinite(candidate.requestTimeoutMs) ||
			candidate.requestTimeoutMs <= 0)
	) {
		throw new Error(`[flue] ${source} "${name}" requestTimeoutMs must be a positive number.`);
	}
	if (candidate.tools !== undefined) {
		if (
			!Array.isArray(candidate.tools) ||
			candidate.tools.some((tool) => typeof tool !== 'string' || tool.length === 0)
		) {
			throw new Error(
				`[flue] ${source} "${name}" tools must be an array of tool names (the server's own names).`,
			);
		}
	}
	if (candidate.optional !== undefined && typeof candidate.optional !== 'boolean') {
		throw new Error(`[flue] ${source} "${name}" optional must be a boolean.`);
	}
}

/**
 * Validate an MCP connection definition and return it frozen, so one server
 * can be defined once and mounted from any agent with `useMcpConnection()`.
 *
 * ```ts
 * export const linear = defineMcpConnection({
 *   name: 'linear',
 *   url: 'https://mcp.linear.app/mcp',
 *   auth: process.env.LINEAR_API_KEY,
 * });
 * ```
 */
export function defineMcpConnection(definition: McpConnectionDefinition): McpConnectionDefinition {
	assertMcpConnectionDefinition(definition, 'defineMcpConnection()');
	return Object.freeze({
		...definition,
		...(definition.tools !== undefined ? { tools: Object.freeze([...definition.tools]) } : {}),
	}) as McpConnectionDefinition;
}

/**
 * Declare a remote MCP server whose tools this agent uses, mounted as
 * `mcp__<server>__<tool>`. The runtime connects when a message is delivered.
 * Throws outside a root agent render.
 */
export function useMcpConnection(definition: McpConnectionDefinition): void {
	const frame = requireAgentFrame(
		'useMcpConnection',
		"Declare the connection on the root agent and give the delegate what it needs through the parent's tools.",
	);
	assertMcpConnectionDefinition(definition, 'useMcpConnection()');
	if (frame.mcpConnections.some((declared) => declared.name === definition.name)) {
		throw new Error(
			`[flue] useMcpConnection() declared the MCP server name "${definition.name}" twice in one render. Each server declares once; share it from a single custom hook.`,
		);
	}
	const sharing = frame.mcpConnections.find(
		(declared) => mcpNamespace(declared.name) === mcpNamespace(definition.name),
	);
	if (sharing) {
		throw new Error(
			`[flue] useMcpConnection() declared the MCP servers "${sharing.name}" and "${definition.name}", whose tools share the namespace "${mcpNamespace(definition.name)}". Server names that differ only in "-" and "_" collide; rename one.`,
		);
	}
	frame.mcpConnections.push(definition);
}

/** A server's open connection: its adapted tools, and the listed tools it left out. */
interface McpConnection {
	/** The server's tools as Pi tool registrations, named `mcp__<server>__<tool>`. */
	tools: readonly ToolRegistration[];
	/**
	 * Names of the server's listed tools left out of `tools` because they
	 * require task-based execution, which is not supported.
	 */
	skipped: readonly string[];
	/** Close the underlying MCP client connection. */
	close(): Promise<void>;
}

/** A caching resolver of `useMcpConnection()` declarations, with a teardown for instance shutdown. */
interface McpConnectionCache {
	resolve(definition: McpConnectionDefinition): Promise<McpConnection>;
	/**
	 * The resolved, open connection `definition` describes; `undefined` while
	 * it connects, or when the cached connection was made from a different
	 * definition or has closed.
	 */
	peek(definition: McpConnectionDefinition): McpConnection | undefined;
	/** Close every cached connection and forget them all. */
	close(): Promise<void>;
}

/** One server name's cached connection, and the definition fields it was made from. */
interface CachedMcpConnection {
	key: string;
	/** The connection's client, open or still connecting. */
	client: McpClient;
	pending: Promise<McpConnection>;
	resolved?: McpConnection;
	/** Set when the connection's client closes, whoever closed it. */
	closed: boolean;
}

/**
 * A per-instance MCP connection cache, one connection per server name. A
 * resolve reuses the name's connection while the definition still describes
 * it ({@link mcpConnectionKey}) and the connection is open; a changed
 * definition closes the old connection and connects to the new one, and a
 * connection that closed is replaced. Concurrent resolves share a single
 * in-flight connect. A failed connect is evicted immediately, so a transient
 * outage does not brick the instance: the next delivery retries.
 * `onChange` hears when a cached connection opens or closes, which changes
 * what `peek` returns.
 */
export function createMcpConnectionCache(options: { onChange(): void }): McpConnectionCache {
	const connections = new Map<string, CachedMcpConnection>();
	const evict = (name: string, entry: CachedMcpConnection): void => {
		if (connections.get(name) === entry) connections.delete(name);
	};
	return {
		resolve(definition: McpConnectionDefinition): Promise<McpConnection> {
			const { name } = definition;
			const key = mcpConnectionKey(definition);
			const cached = connections.get(name);
			if (cached) {
				if (cached.key === key && !cached.closed) return cached.pending;
				evict(name, cached);
				void cached.pending.then((connection) => connection.close()).catch(() => {});
			}
			const client = createMcpClient(definition, () => {
				if (entry.closed) return;
				entry.closed = true;
				if (entry.resolved) options.onChange();
			});
			const entry: CachedMcpConnection = {
				key,
				client,
				closed: false,
				pending: connectMcp(client, definition),
			};
			connections.set(name, entry);
			entry.pending.then(
				(connection) => {
					entry.resolved = connection;
					if (!entry.closed) options.onChange();
				},
				() => evict(name, entry),
			);
			return entry.pending;
		},
		peek(definition: McpConnectionDefinition): McpConnection | undefined {
			const cached = connections.get(definition.name);
			if (!cached?.resolved || cached.closed) return undefined;
			return cached.key === mcpConnectionKey(definition) ? cached.resolved : undefined;
		},
		async close(): Promise<void> {
			// Closing a client that is still connecting rejects its connect, so
			// a server that never answers does not hold the teardown.
			const clients = [...connections.values()].map((entry) => entry.client);
			connections.clear();
			await Promise.allSettled(clients.map((client) => client.close()));
		},
	};
}

/**
 * The definition fields a connection is made from and keeps: endpoint,
 * headers, a static `auth` token, the tool allowlist, and the request
 * timeout. An `auth` provider and `fetch` are read when the connection is
 * made, so a fresh closure each render does not reconnect.
 */
function mcpConnectionKey(definition: McpConnectionDefinition): string {
	return JSON.stringify([
		new URL(definition.url).href,
		[...new Headers(definition.headers)],
		typeof definition.auth === 'string' ? definition.auth : definition.auth !== undefined,
		definition.tools ?? null,
		definition.requestTimeoutMs ?? null,
	]);
}

/**
 * The server dropped the session (it restarted, or expired it): close the
 * connection so the next delivery connects a fresh session.
 */
function closeOnSessionExpiry(client: McpClient, error: unknown): void {
	if (error instanceof McpSessionExpiredError) void client.close().catch(() => {});
}

/** The client for `definition`'s server, not yet connected; `onClose` hears when it closes. */
function createMcpClient(definition: McpConnectionDefinition, onClose: () => void): McpClient {
	const client = new McpClient({
		name: 'flue',
		version: runtimeVersion,
		...(definition.requestTimeoutMs === undefined
			? {}
			: { requestTimeoutMs: definition.requestTimeoutMs }),
	});
	client.onClose(onClose);
	// The server-to-client stream reports a dropped session here.
	client.onError((error) => closeOnSessionExpiry(client, error));
	return client;
}

/**
 * Connect `client` to the remote MCP server described by a
 * {@link McpConnectionDefinition} over Streamable HTTP and adapt its listed
 * tools into Pi tool registrations.
 *
 * Adapted tool names come from pi-mcp's `createMcpToolName()`:
 * `mcp__<server>__<tool>` with every character outside `[A-Za-z0-9_]` replaced
 * by `_`, and a hash suffix when the name is over 64 characters or two tools'
 * names sanitize to the same name. Tools that require task-based execution
 * are left out, named in `skipped`.
 */
async function connectMcp(
	client: McpClient,
	definition: McpConnectionDefinition,
): Promise<McpConnection> {
	const { name, auth } = definition;
	const authProvider: AuthProvider | undefined =
		typeof auth === 'string' ? { token: async () => auth } : auth;
	await client.connect(
		new StreamableHttpTransport({
			url: definition.url,
			...(definition.headers === undefined ? {} : { headers: definition.headers }),
			...(definition.fetch === undefined ? {} : { fetch: definition.fetch }),
			...(authProvider === undefined ? {} : { authProvider }),
		}),
	);
	try {
		const { tools, skipped } = selectMcpTools(name, await client.listTools(), definition.tools);
		return {
			tools: createMcpTools(name, client, tools),
			skipped,
			close: () => client.close(),
		};
	} catch (error) {
		await client.close().catch(() => undefined);
		throw error;
	}
}

/**
 * The callable tools of the discovered listing. With a `tools` allowlist,
 * the allowlisted tools in allowlist order: every allowlisted name must
 * exist and be callable, since a typo or an unsupported tool must fail loud,
 * not silently narrow the tool set. Without one, every listed tool except
 * those requiring task-based execution, which come back as `skipped`.
 */
function selectMcpTools(
	serverName: string,
	discovered: Tool[],
	allowlist: readonly string[] | undefined,
): { tools: Tool[]; skipped: string[] } {
	if (allowlist === undefined) {
		const tools: Tool[] = [];
		const skipped: string[] = [];
		for (const tool of discovered) {
			if (tool.execution?.taskSupport === 'required') skipped.push(tool.name);
			else tools.push(tool);
		}
		return { tools, skipped };
	}
	const byName = new Map(discovered.map((tool) => [tool.name, tool]));
	const duplicates = allowlist.filter((name, index) => allowlist.indexOf(name) !== index);
	if (duplicates.length > 0) {
		throw new Error(
			`[flue] MCP server "${serverName}" tools allowlist repeats ${formatToolNames(duplicates)}.`,
		);
	}
	const unknown = allowlist.filter((name) => !byName.has(name));
	if (unknown.length > 0) {
		throw new Error(
			`[flue] MCP server "${serverName}" does not expose ${formatToolNames(unknown)} named in the tools allowlist. Discovered tools: ${
				discovered.map((tool) => tool.name).join(', ') || '(none)'
			}.`,
		);
	}
	const tools = allowlist.map((name) => {
		const tool = byName.get(name) as Tool;
		if (tool.execution?.taskSupport === 'required') {
			throw new Error(
				`[flue] MCP tool "${name}" from server "${serverName}" requires task-based execution, which is not supported — remove it from the tools allowlist.`,
			);
		}
		return tool;
	});
	return { tools, skipped: [] };
}

function formatToolNames(names: readonly string[]): string {
	return [...new Set(names)].map((name) => JSON.stringify(name)).join(', ');
}

function createMcpTools(
	serverName: string,
	client: McpClient,
	tools: Tool[],
): ToolRegistration[] {
	// When tools' names sanitize to one name, all of them get the hash suffix,
	// as in pi's coding agent, so none keeps the plain name by listing order.
	const plain = tools.map((tool) => createMcpToolName(serverName, tool.name));
	const assigned = new Set<string>();
	return tools.map((tool) => {
		const toolName = createMcpToolName(
			serverName,
			tool.name,
			(candidate) =>
				assigned.has(candidate) || plain.indexOf(candidate) !== plain.lastIndexOf(candidate),
		);
		assigned.add(toolName);

		const registration: ToolRegistration = {
			name: toolName,
			description: createToolDescription(serverName, tool, toolName),
			// Pi validates the call's arguments against the server's schema; the
			// server checks its own contract too.
			parameters: normalizeMcpInputSchema(tool.inputSchema),
			async execute(args, _api, context) {
				// `onProgress` asks the server for progress, which renews the request timeout.
				const options: McpRequestOptions = {
					onProgress: () => {},
					...(context.abortSignal ? { signal: context.abortSignal } : {}),
				};
				let result: CallToolResult;
				try {
					result = await client.callTool(tool.name, (args ?? {}) as Record<string, unknown>, options);
				} catch (error) {
					closeOnSessionExpiry(client, error);
					throw error;
				}
				// Text over pi-mcp's MCP_OUTPUT_MAX_BYTES keeps its start and end. A
				// tool-level error is an error result the model reads, not a failed call.
				// Without a saver, binary resources other than images and text become placeholders.
				const { content } = await limitMcpContent(await toMcpModelContent(serverName, result));
				// An error result the model reads, so it can ask for fewer or smaller images.
				if (imageDataLength(content) > MAX_IMAGE_DATA_LENGTH) {
					throw new Error(
						`Tool "${toolName}" returned images over the ${MAX_IMAGE_DATA_LENGTH} character limit ` +
							"on a tool result's base64 image data. Return fewer or smaller images.",
					);
				}
				return { output: content, ...(result.isError ? { isError: true as const } : {}) };
			},
		};
		return Object.freeze(registration);
	});
}

function createToolDescription(serverName: string, tool: Tool, toolName: string): string {
	const parts: string[] = [];
	// The adapted name reads back as the original ("mcp__linear__create_issue")
	// unless sanitizing or a hash suffix changed it — only then does the mapping
	// need spelling out, so server descriptions that cross-reference sibling
	// tools by their original names stay followable.
	const renamed = toolName !== `mcp__${serverName}__${tool.name}`;
	if (renamed) parts.push(`MCP tool "${tool.name}" from server "${serverName}".`);
	const title = tool.title ?? tool.annotations?.title;
	if (title && title !== tool.name) parts.push(`Title: ${title}.`);
	if (tool.description) parts.push(tool.description);
	if (parts.length === 0) parts.push(`MCP tool "${tool.name}" from server "${serverName}".`);
	return parts.join(' ');
}
