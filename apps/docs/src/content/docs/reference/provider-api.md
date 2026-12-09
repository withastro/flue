---
title: Provider API
description: Reference for the providers config, setProvider(), model resolution, and the Cloudflare AI binding provider in @flue/runtime.
lastReviewedAt: 2026-07-21
---

Flue's model layer is [Pi](https://pi.dev/docs/latest/providers)'s provider protocol. A provider is a Pi `Provider` object, and the runtime holds one Pi `Models` registry that every model request resolves against. Flue adds a build-time [`providers` config](#the-providers-config) that selects which built-ins ship, [`setProvider()`](#setprovider) to register providers at runtime, and [`cloudflareBindingProvider()`](#cloudflarebindingprovider) for models served through `env.AI` and AI Gateway. Provider objects, auth resolution, and custom endpoints are Pi's own API. For a walkthrough, see [Models](/docs/guide/models/).

Exports:

```ts
import { setProvider } from '@flue/runtime';
import {
  type AiBinding,
  cloudflareBindingProvider,
  type CloudflareBindingProviderOptions,
  type CloudflareCacheRetention,
  type CloudflareGatewayOptions,
} from '@flue/runtime/cloudflare';

// Provider construction is Pi's API:
import { createProvider, envApiKeyAuth } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
```

## The `providers` config

```ts
// vite.config.ts
flue({ providers: ['anthropic', 'openai'] });
```

Selects which providers the generated server entry registers, by provider ID. Each entry maps to a `@earendil-works/pi-ai/providers/<id>` factory import in the generated entry, except `'cloudflare'`, which selects Flue's [Workers AI binding provider](#cloudflarebindingprovider). Only the listed providers ship in the build.

- Omitted, every Pi built-in registers, plus the Workers AI binding provider on the Cloudflare target. Any `'provider/model-id'` specifier from Pi's catalog resolves, with credentials from the provider's environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...).
- Set, the list is exhaustive. A specifier naming an unlisted provider fails at [model resolution](#model-resolution). On the Cloudflare target the binding provider is registered only when the list names `'cloudflare'`. Naming `'cloudflare'` on the Node target is a config error. Custom providers registered with [`setProvider()`](#setprovider) are unaffected.
- An ID Pi does not ship fails the build: the generated import does not resolve. A module that does not export exactly one `*Provider` factory, or whose factory returns another ID, throws at server start.
- The generated registrations skip any provider ID already registered, so a `setProvider()` in `app.ts` wins over a listed built-in regardless of module evaluation order.
- [`flue run`](/docs/cli/run/) ignores the list and registers every built-in. [`start()`](/docs/reference/agent-api/#start) takes its own `providers` option.

The same field is accepted in `flue.config.ts`; inline plugin options win per field. See [Configuration](/docs/reference/configuration/#providers).

## `setProvider()`

```ts
function setProvider(provider: Provider): void;
```

Registers a Pi `Provider` with the runtime, keyed by `provider.id`. After `setProvider(p)` with `p.id === 'acme'`, the specifier `'acme/some-model'` resolves through it. Accepts any `Provider`: a built-in factory (`anthropicProvider()`), [`createProvider(...)`](https://pi.dev/docs/latest/providers#custom-providers) for custom endpoints, [`cloudflareBindingProvider(...)`](#cloudflarebindingprovider), or a faux provider's `.provider` in tests.

```ts
import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { setProvider } from '@flue/runtime';

setProvider(
  createProvider({
    id: 'ollama',
    auth: { apiKey: { name: 'Ollama (keyless)', resolve: async () => ({ auth: {} }) } },
    models: [/* Model objects; each carries its own baseUrl */],
    api: openAICompletionsApi(),
  }),
);
```

- Each call replaces the ID's previous provider. The latest `setProvider()` for an ID wins, including over the generated entry's built-in registrations.
- The registry is module-scoped and in memory. Call `setProvider()` at module top level, before any agent runs. On Node one process hosts every agent, so a registration in `app.ts` covers all of them. On Cloudflare each agent instance runs in its own Durable Object, and `app.ts` is evaluated in every isolate. [`flue run`](/docs/cli/run/) loads only the agent module, never `app.ts`; a registration that must apply there belongs in the agent module or a module it imports (see [sharing a registration](/docs/guide/models/#sharing-a-registration-with-flue-run)).
- The call performs no network I/O and no credential validation. A wrong endpoint or key surfaces as a model error on the first request. There is no unregister function.
- Credentials resolve through the provider's own `auth`. Built-in factories read environment variables (`envApiKeyAuth`); custom providers declare their own resolver. See [Pi Authentication](https://pi.dev/docs/latest/providers#authentication).

## Model resolution

A model specifier is `'provider-id/model-id'`, split at the first `/`. Admission resolves the [`useModel()`](/docs/reference/agent-hooks-api/#usemodel) specifier on every delivery, and `harness.prompt()` and subagents resolve theirs per call, against the live registry:

1. A specifier without `/`, or with an empty model ID (`'acme/'`), throws.
2. The provider ID must be registered. An unknown ID throws, listing the registered IDs.
3. A model ID the provider declares resolves to its `Model`.
4. A provider carrying a dynamic-model template resolves any other ID with zero metadata. [`cloudflareBindingProvider()`](#cloudflarebindingprovider) is the only such provider Flue ships. The synthesized model has `reasoning: false`, `input: ['text']`, `contextWindow: 0`, `maxTokens: 0`, and zero cost, which mean unknown, not free or unbounded. The first synthesis in a process logs a warning.
5. Any other model ID throws, listing up to 8 declared IDs. Model IDs match exactly: `claude-sonnet-4-6` does not resolve to a declared `claude-sonnet-4.6`.

Resolution failures are plain `Error`s. Model metadata (context window, cost, reasoning capability, input modalities, headers) lives on the `Model` objects the provider declares. To change metadata for a built-in, register a replacement provider whose models carry the values.

## `cloudflareBindingProvider()`

```ts
function cloudflareBindingProvider(options: CloudflareBindingProviderOptions): Provider;

interface CloudflareBindingProviderOptions {
  binding: AiBinding;
  gateway?: CloudflareGatewayOptions;
  cacheRetention?: CloudflareCacheRetention;
}

type CloudflareCacheRetention = 'none' | 'short' | 'long';
```

Builds the provider with ID `cloudflare`: Pi models served through a [Workers AI binding](https://developers.cloudflare.com/workers-ai/) and [AI Gateway](https://developers.cloudflare.com/ai-gateway/), with no API key. Exported from `@flue/runtime/cloudflare`.

- `binding` — the `env.AI` binding.
- `gateway` — the AI Gateway every request routes through. Omitted, requests use the account's default gateway, `{ id: 'default' }`, which the binding creates on demand. A [`CloudflareGatewayOptions`](#cloudflaregatewayoptions) object names another gateway and sets its options.
- `cacheRetention` — Anthropic prompt caching for `anthropic/…` models. `'none'` (default) sends no `cache_control` markers. `'short'` caches with the 5-minute TTL. `'long'` requests the 1-hour TTL where the model supports it.

Registration on the Cloudflare target: when the [`providers` config](#the-providers-config) is omitted or names `'cloudflare'`, the generated Worker entry runs `setProvider(cloudflareBindingProvider({ binding: env.AI }))` unless a `cloudflare` provider is already registered. `app.ts` evaluates before that registration, so a user registration with other options wins. A `providers` list without `'cloudflare'` emits neither the registration nor the import.

Model catalog:

- The provider declares Pi's `cloudflare-workers-ai` catalog (`@cf/…` IDs) under the `cloudflare` ID.
- It also declares Pi's `cloudflare-ai-gateway` catalog, with each bare model ID prefixed by the vendor from its gateway URL (`gpt-5.6-terra` becomes `openai/gpt-5.6-terra`). Gateway `/compat` entries are skipped.
- Catalog models carry their catalog context window, cost, reasoning levels, input modalities, and wire format. Usage reports cost from the catalog price, Workers AI models included.
- Any other ID resolves with zero metadata through the dynamic-model template ([Model resolution](#model-resolution), step 4).

Transport:

- Each model's `baseUrl` is the gateway route the binding serves, `https://workers-binding.ai/ai-gateway/gateways/{id}/{vendor}`: `workers-ai/v1` for `@cf/…` models, the vendor (`anthropic`, `openai`) for gateway models. An uncatalogued ID with a vendor prefix goes to the gateway's `compat` endpoint.
- Requests stream through Pi's own API implementations (OpenAI chat completions, OpenAI Responses, Anthropic Messages) with Pi's `createAiBindingFetch(env.AI)` as the request `fetch`. The request body's `model` is the vendor's own ID (`claude-haiku-4-5` for `anthropic/claude-haiku-4-5`).
- Gateway options travel as `cf-aig-*` headers. A request header from the stream options wins over the provider's; an `x-api-key` or `Authorization` header passes a provider key to AI Gateway for that request.
- The message's diagnostics carry the response's `cf-aig-log-id` under the `flue:provider_response` type, for looking the request up in the gateway logs.

Failures:

- Pi formats a failed response as the assistant message's `errorMessage`. A Workers AI 413 ("exceeded this model context window limit") classifies as a context overflow, which compacts and retries once.
- A stream that goes without delivering a byte for longer than the stream options' `timeoutMs` (set with `useModel(model, { stream: { timeoutMs } })`, default 300000, 5 minutes) fails with `Model stream timed out: no data received for <n>s`, which Pi's generation retry retries.
- Pi's retry policy decides retries from the error message; see [Model requests](/docs/reference/agent-behavior/#model-requests).

The factory and its types import on Node.js; only a model request through it needs a real binding.

## `CloudflareGatewayOptions`

```ts
interface CloudflareGatewayOptions {
  id: string;
  skipCache?: boolean;
  cacheTtl?: number;
  cacheKey?: string;
  metadata?: Record<string, number | string | boolean | null | bigint>;
  collectLog?: boolean;
  eventId?: string;
  requestTimeoutMs?: number;
}
```

AI Gateway options for every request of a [`cloudflareBindingProvider()`](#cloudflarebindingprovider). Exported from `@flue/runtime/cloudflare`. `id` names the gateway in the request path; every other field is sent as the [AI Gateway header](https://developers.cloudflare.com/ai-gateway/glossary/) that defines its semantics.

- `id` — the AI Gateway ID. Required.
- `skipCache` — bypass the gateway cache (`cf-aig-skip-cache`).
- `cacheTtl` — cache TTL, in seconds (`cf-aig-cache-ttl`).
- `cacheKey` — cache key override (`cf-aig-cache-key`).
- `metadata` — metadata recorded on the gateway log entry, at most five entries (`cf-aig-metadata`).
- `collectLog` — whether the gateway collects the request log (`cf-aig-collect-log`).
- `eventId` — custom event ID for log correlation (`cf-aig-event-id`).
- `requestTimeoutMs` — gateway-enforced bound on the time to the first part of the response, in milliseconds (`cf-aig-request-timeout`). The stream options' `timeoutMs` bounds mid-stream stalls.

## `AiBinding`

```ts
interface AiBinding {
  aiGatewayLogId: string | null;
  fetch?(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}
```

Pi's structural shape of a Workers AI binding, re-exported from `@flue/runtime/cloudflare`. It is structural, not Cloudflare's `Ai` type, so the factory imports on Node.js. Pass `env.AI`; a binding without `fetch` fails each model request.
