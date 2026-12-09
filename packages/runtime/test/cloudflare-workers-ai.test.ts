import {
	type AssistantMessage,
	type AssistantMessageEvent,
	isContextOverflow,
	isRetryableAssistantError,
	normalizeContext,
	type SimpleStreamOptions,
	type TranscriptContext,
} from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import { cloudflareBindingProvider } from '../src/cloudflare/workers-ai.ts';
import { piModels, resolveModel, setProvider } from '../src/model.ts';

const ROUTE = 'https://workers-binding.ai/ai-gateway/gateways';

interface RecordedRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

/** A stub `env.AI` whose `fetch` records each request and answers with `respond()`. */
function stubBinding(respond: () => Response | Promise<Response>) {
	const requests: RecordedRequest[] = [];
	const binding = {
		aiGatewayLogId: null,
		async fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
			const request = new Request(input, init);
			const text = await request.text();
			requests.push({
				url: request.url,
				headers: request.headers,
				body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
			});
			return respond();
		},
	};
	return { binding, requests };
}

function sse(chunks: string[], headers: Record<string, string> = {}): Response {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		}),
		{ headers: { 'content-type': 'text/event-stream', ...headers } },
	);
}

const data = (chunk: unknown) => `data: ${JSON.stringify(chunk)}\n\n`;

function completionsText(text: string, headers?: Record<string, string>): Response {
	return sse(
		[
			data({ id: 'c1', choices: [{ index: 0, delta: { content: text } }] }),
			data({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
			data({ id: 'c1', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 1000 } }),
			'data: [DONE]\n\n',
		],
		headers,
	);
}

function anthropicText(): Response {
	const event = (name: string, body: unknown) =>
		`event: ${name}\ndata: ${JSON.stringify(body)}\n\n`;
	return sse([
		event('message_start', {
			type: 'message_start',
			message: { id: 'msg_1', usage: { input_tokens: 3, output_tokens: 0 } },
		}),
		event('content_block_start', {
			type: 'content_block_start',
			index: 0,
			content_block: { type: 'text', text: '' },
		}),
		event('content_block_delta', {
			type: 'content_block_delta',
			index: 0,
			delta: { type: 'text_delta', text: 'hello' },
		}),
		event('content_block_stop', { type: 'content_block_stop', index: 0 }),
		event('message_delta', {
			type: 'message_delta',
			delta: { stop_reason: 'end_turn' },
			usage: { output_tokens: 1 },
		}),
		event('message_stop', { type: 'message_stop' }),
	]);
}

function context(): TranscriptContext {
	return normalizeContext({
		systemPrompt: 'Use short answers.',
		messages: [{ role: 'user', content: 'Say hello', timestamp: 1 }],
		tools: [
			{
				name: 'lookup',
				description: 'Look up a value.',
				parameters: { type: 'object', properties: { query: { type: 'string' } } },
			},
		],
	});
}

/** Stream through pi's `Models`, which applies the provider's auth headers like the runtime does. */
async function run(
	specifier: string,
	options?: SimpleStreamOptions,
): Promise<{ events: AssistantMessageEvent[]; last: AssistantMessageEvent }> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of piModels().streamSimple(resolveModel(specifier), context(), options)) {
		events.push(event);
	}
	const last = events.at(-1);
	if (!last) throw new Error('The stream emitted no events.');
	return { events, last };
}

function finalMessage(event: AssistantMessageEvent): AssistantMessage {
	if (event.type === 'done') return event.message;
	if (event.type === 'error') return event.error;
	throw new Error(`Expected a terminal event, got ${event.type}.`);
}

describe('Cloudflare AI binding provider: catalog', () => {
	it('lists the Workers AI and AI Gateway catalogs on the binding routes when the provider is created', () => {
		const provider = cloudflareBindingProvider({ binding: stubBinding(() => sse([])).binding });
		setProvider(provider);

		expect(provider.id).toBe('cloudflare');
		for (const model of provider.getModels()) {
			expect(model.provider).toBe('cloudflare');
			if (model.id.startsWith('@cf/')) {
				expect(model.api).toBe('openai-completions');
				expect(model.baseUrl).toBe(`${ROUTE}/default/workers-ai/v1`);
			} else {
				const vendor = model.id.slice(0, model.id.indexOf('/'));
				expect(model.baseUrl).toBe(`${ROUTE}/default/${vendor}`);
			}
		}
		// The issue #525 model keeps its catalog wire format, capabilities and cost.
		expect(resolveModel('cloudflare/openai/gpt-5.6-terra')).toMatchObject({
			api: 'openai-responses',
			input: ['text', 'image'],
			reasoning: true,
		});
	});

	it('resolves an id with zero metadata when no catalog knows it', () => {
		setProvider(cloudflareBindingProvider({ binding: stubBinding(() => sse([])).binding }));
		expect(resolveModel('cloudflare/@cf/brand-new/model')).toMatchObject({
			id: '@cf/brand-new/model',
			provider: 'cloudflare',
			api: 'openai-completions',
			baseUrl: `${ROUTE}/default/workers-ai/v1`,
			contextWindow: 0,
		});
	});
});

describe('Cloudflare AI binding provider: requests', () => {
	it('streams through the default gateway with the binding auth headers when the model is a Workers AI model', async () => {
		const { binding, requests } = stubBinding(() =>
			completionsText('hello', { 'cf-aig-log-id': 'log-1' }),
		);
		setProvider(cloudflareBindingProvider({ binding }));

		const { last } = await run('cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast');

		expect(requests[0]?.url).toBe(`${ROUTE}/default/workers-ai/v1/chat/completions`);
		expect(requests[0]?.body.model).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');
		expect(requests[0]?.headers.get('cf-aig-authorization')).toBe(
			'Bearer cloudflare-gateway-binding',
		);
		expect(requests[0]?.headers.get('authorization')).toBeNull();
		expect(requests[0]?.headers.get('x-api-key')).toBeNull();
		const message = finalMessage(last);
		expect(last.type).toBe('done');
		expect(message.content).toEqual([{ type: 'text', text: 'hello' }]);
		// Usage cost comes from the catalog price.
		expect(message.usage.cost.total).toBeGreaterThan(0);
		expect(message.diagnostics).toContainEqual(
			expect.objectContaining({
				type: 'flue:provider_response',
				details: { gatewayLogId: 'log-1' },
			}),
		);
	});

	it('names the gateway in the path and sends its options as cf-aig-* headers when a custom gateway is set', async () => {
		const { binding, requests } = stubBinding(() => completionsText('ok'));
		setProvider(
			cloudflareBindingProvider({
				binding,
				gateway: {
					id: 'my-gateway',
					skipCache: true,
					cacheTtl: 3600,
					cacheKey: 'key-1',
					metadata: { tenant: 'acme', n: 1n },
					collectLog: false,
					eventId: 'event-1',
					requestTimeoutMs: 5000,
				},
			}),
		);

		await run('cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast');

		const request = requests[0];
		expect(request?.url).toBe(`${ROUTE}/my-gateway/workers-ai/v1/chat/completions`);
		expect(
			Object.fromEntries(
				[...(request?.headers ?? [])].filter(([name]) => name.startsWith('cf-aig-')),
			),
		).toEqual({
			'cf-aig-authorization': 'Bearer cloudflare-gateway-binding',
			'cf-aig-skip-cache': 'true',
			'cf-aig-cache-ttl': '3600',
			'cf-aig-cache-key': 'key-1',
			'cf-aig-metadata': '{"tenant":"acme","n":"1"}',
			'cf-aig-collect-log': 'false',
			'cf-aig-event-id': 'event-1',
			'cf-aig-request-timeout': '5000',
		});
	});

	it('sends the request to the vendor route with the bare vendor id when the model is an Anthropic gateway model', async () => {
		const { binding, requests } = stubBinding(anthropicText);
		setProvider(cloudflareBindingProvider({ binding }));

		const { last } = await run('cloudflare/anthropic/claude-haiku-4-5');

		expect(requests[0]?.url.split('?')[0]).toBe(`${ROUTE}/default/anthropic/v1/messages`);
		expect(requests[0]?.body.model).toBe('claude-haiku-4-5');
		expect(JSON.stringify(requests[0]?.body)).not.toContain('cache_control');
		expect(finalMessage(last).content).toEqual([{ type: 'text', text: 'hello' }]);
	});

	it('applies cacheRetention when the model is an Anthropic gateway model', async () => {
		const { binding, requests } = stubBinding(anthropicText);
		setProvider(cloudflareBindingProvider({ binding, cacheRetention: 'short' }));

		await run('cloudflare/anthropic/claude-haiku-4-5');

		expect(JSON.stringify(requests[0]?.body)).toContain('cache_control');
	});

	it('sends the request to the Responses route with the bare vendor id when the model is an OpenAI gateway model', async () => {
		const { binding, requests } = stubBinding(() => sse([]));
		setProvider(cloudflareBindingProvider({ binding }));

		await run('cloudflare/openai/gpt-5.6-terra');

		expect(requests[0]?.url).toBe(`${ROUTE}/default/openai/responses`);
		expect(requests[0]?.body.model).toBe('gpt-5.6-terra');
	});

	it('sends an empty string as the content of an assistant message when it holds only tool calls', async () => {
		const { binding, requests } = stubBinding(() => completionsText('Sunny.'));
		setProvider(cloudflareBindingProvider({ binding }));
		const transcript = normalizeContext({
			messages: [
				{ role: 'user', content: 'Weather in London?', timestamp: 1 },
				{
					role: 'assistant',
					content: [
						{ type: 'toolCall', id: 'call_1', name: 'lookup', arguments: { query: 'London' } },
					],
					api: 'openai-completions',
					provider: 'cloudflare',
					model: 'minimax/m3',
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: 'toolUse',
					timestamp: 2,
				},
				{
					role: 'toolResult',
					toolCallId: 'call_1',
					toolName: 'lookup',
					content: [{ type: 'text', text: 'sunny' }],
					isError: false,
					timestamp: 3,
				},
			],
		});

		for await (const _event of piModels().streamSimple(
			resolveModel('cloudflare/minimax/m3'),
			transcript,
		)) {
			// drain
		}

		const messages = requests[0]?.body.messages as Array<Record<string, unknown>>;
		expect(messages[1]).toMatchObject({
			role: 'assistant',
			content: '',
			tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup' } }],
		});
	});

	it('routes @cf ids to Workers AI and vendor ids to the compat endpoint when the id is uncatalogued', async () => {
		const { binding, requests } = stubBinding(() => completionsText('ok'));
		setProvider(cloudflareBindingProvider({ binding }));

		await run('cloudflare/@cf/brand-new/model');
		await run('cloudflare/anthropic/claude-from-the-future');

		expect(requests[0]?.url).toBe(`${ROUTE}/default/workers-ai/v1/chat/completions`);
		expect(requests[0]?.body.model).toBe('@cf/brand-new/model');
		expect(requests[0]?.body).not.toHaveProperty('store');
		expect(requests[1]?.url).toBe(`${ROUTE}/default/compat/chat/completions`);
		expect(requests[1]?.body.model).toBe('anthropic/claude-from-the-future');
	});
});

describe('Cloudflare AI binding provider: failures', () => {
	it('classifies the error as a context overflow when Workers AI answers 413', async () => {
		const { binding } = stubBinding(
			() =>
				new Response(
					JSON.stringify({
						name: 'AiError',
						internalCode: 5021,
						httpCode: 413,
						message:
							'AiError: Ai: The estimated number of input and maximum output tokens (50045) exceeded this model context window limit (24000).',
					}),
					{ status: 413, headers: { 'content-type': 'application/json' } },
				),
		);
		setProvider(cloudflareBindingProvider({ binding }));
		const model = resolveModel('cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast');

		const { last } = await run('cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast');

		const message = finalMessage(last);
		expect(message.stopReason).toBe('error');
		expect(message.errorMessage).toContain('exceeded this model context window limit');
		expect(isContextOverflow(message, model.contextWindow)).toBe(true);
	});

	it('fails a stalled stream with an error Pi retries when the idle deadline passes', async () => {
		const encoder = new TextEncoder();
		const { binding } = stubBinding(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(data({ choices: [{ delta: { content: 'hi' } }] })));
						},
					}),
					{ headers: { 'content-type': 'text/event-stream' } },
				),
		);
		setProvider(cloudflareBindingProvider({ binding }));

		const { last } = await run('cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
			timeoutMs: 50,
		});

		const message = finalMessage(last);
		expect(message.errorMessage).toContain('Model stream timed out: no data received for 0s');
		expect(isRetryableAssistantError(message)).toBe(true);
	});
});
