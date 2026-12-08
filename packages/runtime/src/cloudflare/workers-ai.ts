/**
 * The `cloudflare` provider: pi-ai's own API implementations streaming through
 * the Workers AI binding.
 *
 * Every model's `baseUrl` names an AI Gateway route the binding serves
 * (`https://workers-binding.ai/ai-gateway/gateways/{gateway}/{vendor}`), and
 * every request carries pi-ai's `createAiBindingFetch(env.AI)` as its `fetch`.
 * pi's openai-completions, openai-responses and anthropic-messages
 * implementations then speak each vendor's native wire format over
 * `env.AI.fetch()` unchanged. This module adds only what the binding route
 * needs on top: the gateway options as `cf-aig-*` headers, the vendor-prefix
 * strip on the request body, non-null assistant content on chat completions,
 * and a stream-idle deadline.
 */
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	FetchFunction,
	Model,
	Provider,
	ProviderHeaders,
	ProviderStreams,
	StreamOptions,
	TranscriptContext,
} from '@earendil-works/pi-ai';
import { type Api, createAssistantMessageEventStream, createProvider } from '@earendil-works/pi-ai';
// Protocol implementations load lazily, matching pi's own provider design:
// the worker entry imports this module in every isolate, but the wire-protocol
// code should cost nothing until a binding model streams.
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import {
	type AiBinding,
	CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL,
	createAiBindingFetch,
} from '@earendil-works/pi-ai/api/cloudflare-ai-binding';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { cloudflareAIGatewayProvider } from '@earendil-works/pi-ai/providers/cloudflare-ai-gateway';
import { cloudflareWorkersAIProvider } from '@earendil-works/pi-ai/providers/cloudflare-workers-ai';
import { DYNAMIC_MODEL_TEMPLATE } from '../model.ts';

export type { AiBinding } from '@earendil-works/pi-ai/api/cloudflare-ai-binding';

// ─── Public options ─────────────────────────────────────────────────────────

/**
 * Anthropic prompt-cache retention for `anthropic/…` gateway models. `'long'`
 * requests the 1-hour TTL where the model supports it. Default `'none'`: no
 * cache markers.
 */
export type CloudflareCacheRetention = 'none' | 'short' | 'long';

export interface CloudflareBindingProviderOptions {
	/** The captured `env.AI` reference. */
	binding: AiBinding;
	/** The AI Gateway every request routes through. Defaults to `{ id: 'default' }`. */
	gateway?: CloudflareGatewayOptions;
	/** Anthropic prompt caching for `anthropic/…` models. Default `'none'`. */
	cacheRetention?: CloudflareCacheRetention;
}

/**
 * Cloudflare AI Gateway options, sent as `cf-aig-*` headers on every request
 * the provider routes. `id` names the gateway in the request path.
 */
export interface CloudflareGatewayOptions {
	/** The AI Gateway id (slug) to route requests through. */
	id: string;
	/** Bypass the gateway cache (`cf-aig-skip-cache`). */
	skipCache?: boolean;
	/** Cache TTL in seconds (`cf-aig-cache-ttl`). */
	cacheTtl?: number;
	/** Cache key for the request (`cf-aig-cache-key`). */
	cacheKey?: string;
	/** Metadata surfaced on the gateway log entry (`cf-aig-metadata`, at most 5 entries). */
	metadata?: Record<string, number | string | boolean | null | bigint>;
	/** Force collecting (or not collecting) the request log (`cf-aig-collect-log`). */
	collectLog?: boolean;
	/** Custom event id on the gateway log (`cf-aig-event-id`). */
	eventId?: string;
	/**
	 * Gateway-enforced bound in milliseconds on the time to the first part of
	 * the response, not total duration (`cf-aig-request-timeout`). The stream
	 * options' `timeoutMs` bounds mid-stream stalls.
	 */
	requestTimeoutMs?: number;
}

// ─── Provider factory ───────────────────────────────────────────────────────

const BINDING_GATEWAY_ROUTE = 'https://workers-binding.ai/ai-gateway/gateways/';

/** Per-provider settings every request reads. */
interface BindingConfig {
	binding: AiBinding;
	cacheRetention: CloudflareCacheRetention;
	/** The gateway route, without a vendor segment. */
	gatewayUrl: string;
}

/**
 * Build the `cloudflare` provider: pi-ai models served through a Workers AI
 * binding and AI Gateway, with no API key. Register it with `setProvider()`
 * in `app.ts` to change its options.
 */
export function cloudflareBindingProvider(options: CloudflareBindingProviderOptions): Provider {
	const gateway = options.gateway ?? { id: 'default' };
	const gatewayUrl = `${BINDING_GATEWAY_ROUTE}${encodeURIComponent(gateway.id)}`;
	const config: BindingConfig = {
		binding: options.binding,
		cacheRetention: options.cacheRetention ?? 'none',
		gatewayUrl,
	};
	const headers = gatewayHeaders(gateway);

	const provider = createProvider<Api>({
		id: 'cloudflare',
		name: 'Cloudflare Workers AI',
		// The binding is the credential. pi's API implementations require an
		// auth header before dispatch, which the sentinel satisfies; the null
		// headers keep the SDKs' placeholder keys off the wire, where the gateway
		// would read them as a provider key.
		auth: {
			apiKey: {
				name: 'Cloudflare AI binding',
				resolve: async () => ({
					auth: {
						headers: {
							'cf-aig-authorization': `Bearer ${CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL}`,
							Authorization: null,
							'x-api-key': null,
							...headers,
						},
					},
				}),
			},
		},
		models: [...workersAiCatalogModels(gatewayUrl), ...gatewayCatalogModels(gatewayUrl)],
		api: {
			'openai-completions': bindingStreams(openAICompletionsApi(), config),
			'openai-responses': bindingStreams(openAIResponsesApi(), config),
			'anthropic-messages': bindingStreams(anthropicMessagesApi(), config),
		},
	});
	// Ids no catalog knows: `@cf/…` ids stream from the Workers AI route, and
	// `route()` sends any other vendor's id to the gateway's compat endpoint.
	return Object.assign(provider, {
		[DYNAMIC_MODEL_TEMPLATE]: {
			api: 'openai-completions',
			baseUrl: `${gatewayUrl}/workers-ai/v1`,
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				requiresNonNullAssistantContent: true,
			},
		},
	});
}

/** The gateway options as the `cf-aig-*` headers the binding route reads. */
function gatewayHeaders(gateway: CloudflareGatewayOptions): ProviderHeaders {
	const headers: ProviderHeaders = {};
	if (gateway.skipCache !== undefined) headers['cf-aig-skip-cache'] = String(gateway.skipCache);
	if (gateway.cacheTtl !== undefined) headers['cf-aig-cache-ttl'] = String(gateway.cacheTtl);
	if (gateway.cacheKey !== undefined) headers['cf-aig-cache-key'] = gateway.cacheKey;
	if (gateway.metadata !== undefined) {
		headers['cf-aig-metadata'] = JSON.stringify(gateway.metadata, (_key, value) =>
			typeof value === 'bigint' ? value.toString() : value,
		);
	}
	if (gateway.collectLog !== undefined) headers['cf-aig-collect-log'] = String(gateway.collectLog);
	if (gateway.eventId !== undefined) headers['cf-aig-event-id'] = gateway.eventId;
	if (gateway.requestTimeoutMs !== undefined && gateway.requestTimeoutMs > 0) {
		headers['cf-aig-request-timeout'] = String(gateway.requestTimeoutMs);
	}
	return headers;
}

/**
 * pi's chat-completions conversion sends an assistant message that holds only
 * tool calls with `content: null`, which the OpenAI spec allows but Workers AI
 * rejects for some models (`minimax/…`: "Invalid value at messages[n].content").
 * Every chat-completions request on the binding is served by Workers AI or the
 * gateway's compat endpoint, so every such model sends `""` instead.
 */
function withNonNullAssistantContent(model: Model<Api>): Model<Api> {
	if (model.api !== 'openai-completions') return model;
	return { ...model, compat: { ...model.compat, requiresNonNullAssistantContent: true } };
}

/**
 * pi-ai's `cloudflare-workers-ai` catalog on the binding's Workers AI route:
 * same ids, compat and cost.
 */
function workersAiCatalogModels(gatewayUrl: string): Model<Api>[] {
	return cloudflareWorkersAIProvider()
		.getModels()
		.map((model) =>
			withNonNullAssistantContent({
				...model,
				provider: 'cloudflare',
				baseUrl: `${gatewayUrl}/workers-ai/v1`,
			}),
		);
}

/**
 * pi-ai's `cloudflare-ai-gateway` catalog on the binding's vendor routes. A
 * gateway catalog id is bare (`gpt-5.6-terra`) and names its vendor in the
 * entry's URL path (`…/{CLOUDFLARE_GATEWAY_ID}/openai`); this provider
 * addresses the same model as `openai/gpt-5.6-terra`. `/compat` entries are
 * skipped: they alias `@cf/…` ids the Workers AI catalog already declares.
 */
function gatewayCatalogModels(gatewayUrl: string): Model<Api>[] {
	return cloudflareAIGatewayProvider()
		.getModels()
		.flatMap((model) => {
			const vendor = model.baseUrl.slice(model.baseUrl.lastIndexOf('/') + 1);
			if (vendor.length === 0 || vendor === 'compat') return [];
			return [
				withNonNullAssistantContent({
					...model,
					id: `${vendor}/${model.id}`,
					provider: 'cloudflare',
					baseUrl: `${gatewayUrl}/${vendor}`,
				}),
			];
		});
}

// ─── Request path ───────────────────────────────────────────────────────────

/** Wrap one pi API implementation with the binding transport. */
function bindingStreams(api: ProviderStreams, config: BindingConfig): ProviderStreams {
	return {
		stream: (model, context, options) =>
			bindingRequest(model, context, options, config, api.stream.bind(api)),
		streamSimple: (model, context, options) =>
			bindingRequest(model, context, options, config, api.streamSimple.bind(api)),
	};
}

function bindingRequest<TOptions extends StreamOptions>(
	model: Model<Api>,
	context: TranscriptContext,
	options: TOptions | undefined,
	config: BindingConfig,
	stream: (
		model: Model<Api>,
		context: TranscriptContext,
		options: TOptions,
	) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	const target = route(model, config);
	const transport = bindingFetch(config.binding, options?.timeoutMs);
	const requestOptions = {
		...options,
		fetch: transport.fetch,
		...(target.api === 'anthropic-messages'
			? { cacheRetention: options?.cacheRetention ?? config.cacheRetention }
			: {}),
		onPayload: async (payload: unknown, payloadModel: Model<Api>) => {
			const routed = withRouteModelId(payload, target);
			const overridden = await options?.onPayload?.(routed, payloadModel);
			return overridden === undefined ? routed : overridden;
		},
	} as TOptions;
	return relay(stream(target, context, requestOptions), (message) => {
		if (transport.gatewayLogId) attachGatewayLogId(message, transport.gatewayLogId);
	});
}

/**
 * The model as the binding route serves it. A vendor-prefixed id on the
 * Workers AI route (an uncatalogued `anthropic/…` id) moves to the gateway's
 * compat endpoint, which accepts `{vendor}/{model}` ids.
 */
function route(model: Model<Api>, config: BindingConfig): Model<Api> {
	if (model.baseUrl === `${config.gatewayUrl}/workers-ai/v1` && !model.id.startsWith('@cf/')) {
		return { ...model, baseUrl: `${config.gatewayUrl}/compat` };
	}
	return model;
}

/**
 * pi sends `model.id` as the body's `model`. A vendor route expects the bare
 * vendor id (`claude-…`, not `anthropic/claude-…`); the Workers AI route and
 * the compat endpoint take the id as it is.
 */
function withRouteModelId(payload: unknown, model: Model<Api>): unknown {
	if (!payload || typeof payload !== 'object') return payload;
	const body = payload as { model?: unknown };
	const vendor = model.baseUrl.slice(model.baseUrl.lastIndexOf('/') + 1);
	if (typeof body.model !== 'string' || !body.model.startsWith(`${vendor}/`)) return payload;
	return { ...body, model: body.model.slice(vendor.length + 1) };
}

/**
 * How long a model stream may go without delivering a byte, when the stream
 * options set no `timeoutMs`, before the request fails with a timeout that
 * Pi's generation retry retries. Generous on purpose: long-thinking models can
 * be silent for minutes, and a false trip burns a retry. A stream that
 * returned 200 and then never speaks again (#538) is otherwise unbounded: the
 * SDKs' `timeout` and the gateway's `cf-aig-request-timeout` both stop at the
 * response headers.
 */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * The binding fetch for one request, with the stream-idle deadline on every
 * response body. Records the last response's gateway log id: the request's
 * own value, never `env.AI.aiGatewayLogId`, which reflects the binding's most
 * recent request across concurrent ones.
 */
function bindingFetch(binding: AiBinding, timeoutMs: number | undefined) {
	const idleMs = timeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
	const transport: { gatewayLogId?: string; fetch: FetchFunction } = {
		fetch: async (input, init) => {
			const response = await createAiBindingFetch(binding)(input, init);
			transport.gatewayLogId = response.headers.get('cf-aig-log-id') ?? undefined;
			if (!response.body) return response;
			return new Response(withStreamIdleDeadline(response.body, idleMs), response);
		},
	};
	return transport;
}

/**
 * Wrap a response body so a chunk gap longer than `idleMs` rejects the read
 * with a "timed out" error instead of pending forever. The timer only runs
 * while a read is outstanding: consumer backpressure is not source silence.
 */
function withStreamIdleDeadline(
	body: ReadableStream<Uint8Array>,
	idleMs: number,
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const result = await Promise.race([
					reader.read(),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => {
							reject(
								new Error(
									`Model stream timed out: no data received for ${Math.round(idleMs / 1000)}s`,
								),
							);
						}, idleMs);
					}),
				]);
				if (result.done) controller.close();
				else controller.enqueue(result.value);
			} catch (error) {
				// Cancel the source so workerd doesn't keep the AI request
				// streaming with no consumer. cancel() rejects when the source
				// errored in the meantime; an unhandled rejection is an exception
				// on workerd.
				reader.cancel().catch(() => {});
				controller.error(error);
			} finally {
				clearTimeout(timer);
			}
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
}

/** Forward every event, letting `finish` adjust the final message first. */
function relay(
	source: AssistantMessageEventStream,
	finish: (message: AssistantMessage) => void,
): AssistantMessageEventStream {
	const target = createAssistantMessageEventStream();
	void (async () => {
		for await (const event of source) {
			if (event.type === 'done') finish(event.message);
			else if (event.type === 'error') finish(event.error);
			target.push(event);
		}
		target.end();
	})();
	return target;
}

/** Diagnostic `type` under which the provider attaches the gateway log id. */
const PROVIDER_RESPONSE_DIAGNOSTIC = 'flue:provider_response';

/**
 * Attach the response's `cf-aig-log-id` to the message, so an observer can
 * look the request up in the gateway's logs.
 */
function attachGatewayLogId(message: AssistantMessage, gatewayLogId: string): void {
	message.diagnostics ??= [];
	message.diagnostics.push({
		type: PROVIDER_RESPONSE_DIAGNOSTIC,
		timestamp: Date.now(),
		details: { gatewayLogId },
	});
}
