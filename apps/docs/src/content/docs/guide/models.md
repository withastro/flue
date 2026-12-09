---
title: Models
description: Choose, tune, and connect the LLM that powers your agent with the useModel hook.
lastReviewedAt: 2026-07-21
---

A model is the LLM that powers an agent, declared with `useModel()`, the one required hook in Flue. Each agent uses one model at a time.

This guide covers choosing a model, tuning how it's called, when a change takes effect, supplying provider credentials, and connecting providers Flue doesn't include by default.

## Declaring a model

Call `useModel()` in your agent function's body with a model specifier string:

```ts title="src/agents/triage.ts"
'use agent';
import { useModel } from '@flue/runtime';

export function TriageAgent() {
  useModel('anthropic/claude-sonnet-4-6');
  return 'Investigate the reported issue and recommend the next action.';
}
```

`useModel()` is a declaration. It returns nothing, and your agent code never constructs an SDK object or passes an API key. You name the model, and the Flue runtime handles the connection, authentication, streaming, and retries.

`useModel()` follows two rules:

- **The call is required.** An agent render without a `useModel()` call cannot start.
- **Call it once per render.** An agent has one model. The _argument_ may change from render to render (see [Changing models mid-conversation](#changing-models-mid-conversation)), and the call itself must appear exactly once.

The call can live in the agent body or in a [custom hook](/docs/guide/agent-hooks/#custom-hooks) the body calls. A delegate's agent function may call it too, to give the delegate its own model; a delegate that doesn't inherits the parent's. See [Subagents](/docs/guide/subagents/#the-delegates-model).

## Model specifier

A model specifier is a plain string in `'provider-id/model-id'` format. Everything up to the first `/` names the provider, and the rest is the provider's own model ID, which may itself contain slashes:

- `anthropic/claude-sonnet-4-6` is provider `anthropic`, model `claude-sonnet-4-6`.
- `openai/gpt-5.5` is provider `openai`, model `gpt-5.5`.
- `openrouter/moonshotai/kimi-k2.6` is provider `openrouter`, model `moonshotai/kimi-k2.6`.
- `cloudflare/@cf/moonshotai/kimi-k2.6` is provider `cloudflare`, model `@cf/moonshotai/kimi-k2.6`.

Flue resolves specifiers against the providers registered with the runtime. By default that is the full built-in set from [Pi](https://pi.dev/docs/latest/providers), which includes the major providers: `anthropic`, `openai`, `google`, `amazon-bedrock`, `google-vertex`, `groq`, `mistral`, `xai`, `deepseek`, `cerebras`, `together`, `fireworks`, `openrouter`, and more. Each provider's catalog entries carry the model's wire protocol, endpoint, context-window size, output-token limit, cost rates, reasoning support, and accepted input modalities. That metadata decides when [compaction](#compaction) triggers, whether a [thinking level](#model-reasoning-effort) reaches the wire, and whether the model can accept images.

To ship only the providers you use, list them in the `flue()` plugin config. The generated server entry then imports only those provider factories:

```ts title="vite.config.ts"
flue({ providers: ['anthropic', 'openai'] });
```

With a `providers` list set, a specifier naming any other provider fails at resolution. The list is exhaustive, so on the Cloudflare target include `'cloudflare'` when your agents use `cloudflare/...` models. Omit the field to keep the full set. See the [Provider API reference](/docs/reference/provider-api/) for the exact semantics.

An unknown specifier fails before any request is sent, with an error naming the unresolved provider and model ID. To use a model no built-in provider serves, such as a local model, a proxy, or a new release, register a provider yourself. See [Custom providers](#custom-providers).

On the Cloudflare target there is one more built-in provider ID: `cloudflare/...` model specifiers run on [Workers AI](#cloudflare-workers-ai-cloudflare-only) with no API key.

## Model reasoning effort

`useModel()` accepts an options object as its second argument: `thinkingLevel`, `compaction`, and the [request settings](#retries-and-request-options) `retry` and `stream`.

```ts
useModel('anthropic/claude-opus-4-6', {
  thinkingLevel: 'high',
  compaction: { keepRecentTokens: 16000 },
});
```

`thinkingLevel` sets the default reasoning effort for the agent's model calls: `'off'`, `'minimal'`, `'low'`, `'medium'`, `'high'`, `'xhigh'`, or `'max'`. When you don't set it, Pi's default applies: `'off'`.

Higher levels increase reasoning depth at the cost of latency and tokens, and `'off'` disables extended thinking. The value is a default that individual operations may override: a [subagent](/docs/guide/subagents/#the-delegates-model) can declare its own with `useModel()`, and each `harness.prompt(...)` call accepts one.

Thinking reaches the provider only for models marked reasoning-capable. Catalog models carry that flag. If you register a custom provider without its `reasoning` metadata, a `thinkingLevel` is silently dropped. See [Custom providers](#custom-providers).

## Compaction

Agent conversations can outgrow any context window. As a conversation approaches the model's limit, Flue **compacts** it: older history is folded into a summary, recent messages stay verbatim, and the conversation continues. The summary is written by the conversation's own model. The `compaction` option tunes when compaction runs:

```ts
useModel('anthropic/claude-opus-4-6', {
  compaction: {
    // Compaction runs when used tokens exceed contextWindow - reserveTokens.
    reserveTokens: 30000,
    // How much recent history stays verbatim after compaction.
    keepRecentTokens: 16000,
  },
});
```

The option takes the fields of Pi's compaction policy, each optional and overriding Pi's default; `backgroundTokens` also sets how early a background compaction starts.

Passing `compaction: false` disables automatic compaction, including the compact-and-retry that otherwise recovers when a provider rejects a request because the context is too long. The full field reference is in the [Agent Hooks API](/docs/reference/agent-hooks-api/).

## Retries and request options

When a model request fails with a retryable provider error, such as an overload or a rate limit, Pi retries it with exponential backoff, up to three times by default. The retry is durable: a restart during the wait resumes it. The `retry` option tunes the policy, and `stream` sets options on every provider request, such as a request timeout or extra headers:

```ts
useModel('anthropic/claude-opus-4-6', {
  retry: { maxRetries: 5, baseDelayMs: 1000 },
  stream: { timeoutMs: 120_000, headers: { 'x-team': 'support' } },
});
```

Both take Pi's own types, [`ConversationRetryPolicy`](/docs/reference/agent-hooks-api/#conversationretrypolicy) and [`ConversationStreamOptions`](/docs/reference/agent-hooks-api/#conversationstreamoptions). Like `compaction`, they are settings of the whole instance: the root agent's `useModel()` declares them, and they also apply to its subagents and `harness.prompt(...)` calls. A subagent's `useModel()` that sets `compaction`, `stream`, or `retry` throws.

## Changing models mid-conversation

The agent function re-renders when its state changes, and `useModel()` runs again each time, so the specifier can be computed from state. A common pattern is escalation, where durable state moves an agent from a cheap model to a strong one:

```ts title="src/agents/reviewer.ts"
'use agent';
import { useModel, usePersistentState, useTool } from '@flue/runtime';

export function Reviewer() {
  const [escalated, setEscalated] = usePersistentState('escalated', false);
  useModel(escalated ? 'anthropic/claude-opus-4-6' : 'anthropic/claude-haiku-4-5');

  useTool({
    name: 'escalate_review',
    description: 'Escalate when the change is too complex for a quick pass.',
    async run() {
      setEscalated(true);
      return 'Escalated. A stronger model will take over.';
    },
  });

  return 'Review the proposed change and leave actionable feedback.';
}
```

The model and thinking level are applied when a message is delivered to the agent, and again after each tool round. A different value computed by a re-render during a response takes effect from the next model request. In the example above, the model request that follows the `escalate_review` call already runs on the strong model. Compaction settings apply from the latest render.

`dispatch(...)` and the HTTP surface have no per-message model parameter. The agent function chooses the model.

## Provider credentials

Model providers authenticate with API keys, and the runtime resolves them from the environment, so your agent code never handles them.

### Local development

Put keys in a `.env` file at the project root, using the variable name each provider expects:

```bash title=".env"
ANTHROPIC_API_KEY="sk-ant-..."
OPENAI_API_KEY="sk-..."
GEMINI_API_KEY="..."
```

`anthropic` reads `ANTHROPIC_API_KEY`, `openai` reads `OPENAI_API_KEY`, `google` reads `GEMINI_API_KEY`, `groq` reads `GROQ_API_KEY`, and the same pattern holds across providers (see [Pi's provider documentation](https://pi.dev/docs/latest/providers) for the full list). Both local entry points load the file for you, with shell-exported values always winning over file values:

- [`flue run`](/docs/cli/run/) loads the project-root `.env`; pass `--env <path>` to select one alternate file.
- `vite dev` loads Vite's standard file set: `.env`, `.env.local`, `.env.<mode>`, `.env.<mode>.local`.

Don't commit `.env` files.

### Deployed environments

Deployed servers read only the real environment and do not load `.env` files:

- **Node.js**: supply keys as process environment variables through your host's secret mechanism. See [Environment and secrets](/docs/guide/node-target/#environment-and-secrets).
- **Cloudflare**: declare each key as a secret in `cloudflare.config.ts` (`ANTHROPIC_API_KEY: bindings.secret()`) and upload its value with `cf deploy --secrets-file .env`. Locally, the declared secrets come from `.env` or `.dev.vars`. See the [Cloudflare deploy guide](/docs/ecosystem/deploy/cloudflare/).

When the environment-variable convention doesn't fit, such as a gateway with its own credential or a secret manager that returns the value in code, declare the credential on a [custom provider](#custom-providers). A provider's `auth.apiKey.resolve()` returns whatever your code produces and runs per request, so rotating credentials work.

## Custom providers

Providers are [Pi](https://pi.dev/docs/latest/providers)'s own objects, and Flue accepts them directly: build one with Pi's `createProvider()` (or any provider factory) and hand it to `setProvider()` at module top level in `app.ts`, before any agent runs. Since your code now imports Pi directly, add `@earendil-works/pi-ai` to your project's dependencies at the exact version `@flue/runtime` depends on (listed in its `package.json`), so your project and Flue share one copy. The `Provider` type is re-exported from `@flue/runtime`. Registrations are keyed by the provider's `id`, and each call replaces that ID's previous provider, including a built-in. To override `anthropic`, register your own provider under that ID. [`flue run`](/docs/cli/run/) loads only the agent module and never `app.ts`, so when an agent must also work under `flue run`, put the registration in the agent module, or in a [shared module](#sharing-a-registration-with-flue-run) the agent imports.

Any OpenAI- or Anthropic-compatible endpoint works. Here's a local Ollama server:

```ts title="src/app.ts"
import { createProvider, envApiKeyAuth } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { setProvider } from '@flue/runtime';

setProvider(
  createProvider({
    id: 'ollama',
    // Keyless local server; use envApiKeyAuth('...', ['MY_KEY']) for real keys.
    auth: { apiKey: { name: 'Ollama (keyless)', resolve: async () => ({ auth: {} }) } },
    models: [
      {
        id: 'llama3.1:8b',
        name: 'Llama 3.1 8B (local)',
        api: 'openai-completions',
        provider: 'ollama',
        baseUrl: 'http://localhost:11434/v1',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
    ],
    api: openAICompletionsApi(),
  }),
);
```

```ts title="src/agents/local-assistant.ts"
useModel('ollama/llama3.1:8b');
```

The provider declares its models, and the runtime trusts that metadata: `reasoning: false` means a `thinkingLevel` is silently dropped, `input: ['text']` means attached images are replaced with an "(image omitted)" placeholder, and `contextWindow: 0` reads as unknown, so threshold compaction can't engage.

To route a built-in provider through a gateway or proxy, register your own provider under the built-in's ID, reusing its catalog models with your endpoint and credential:

```ts title="src/app.ts"
import { createProvider } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { setProvider } from '@flue/runtime';

setProvider(
  createProvider({
    id: 'anthropic',
    auth: {
      apiKey: {
        name: 'Gateway key',
        resolve: async () => ({ auth: { apiKey: process.env.GATEWAY_KEY } }),
      },
    },
    models: anthropicProvider()
      .getModels()
      .map((model) => ({ ...model, baseUrl: 'https://gateway.example.com/anthropic' })),
    api: anthropicMessagesApi(),
  }),
);
```

The agents' specifiers (`anthropic/claude-sonnet-4-6`) don't change, and cost, context-window, and capability metadata come from the catalog. Pi's provider protocol also supports OAuth, dynamic model discovery, and custom wire protocols through the `api` field, all documented in [Pi's provider guide](https://pi.dev/docs/latest/providers#custom-providers). Flue's own contract is in the [Provider API reference](/docs/reference/provider-api/).

### Sharing a registration with `flue run`

To register a provider once for both the server and [`flue run`](/docs/cli/run/), call `setProvider()` at top level in a module of its own and import it from `app.ts` and from each agent module that uses the provider. A module evaluates once per process, so the server registers it once:

```ts title="src/providers.ts"
import { setProvider } from '@flue/runtime';

setProvider(/* createProvider({ id: 'ollama', ... }) as above */);
```

```ts title="src/agents/local-assistant.ts"
'use agent';
import '../providers.ts';
import { useModel } from '@flue/runtime';
```

```ts title="src/app.ts"
import './providers.ts';
```

## Cloudflare Workers AI (Cloudflare only)

On the Cloudflare target, the `cloudflare` provider ID is registered automatically and runs models on [Workers AI](https://developers.cloudflare.com/workers-ai/) with no API key or external account. Authorization and billing follow the Worker, including the [Workers AI pricing and daily free allocation](https://developers.cloudflare.com/workers-ai/platform/pricing/):

```ts title="src/agents/assistant.ts"
export function Assistant() {
  useModel('cloudflare/@cf/moonshotai/kimi-k2.6');
  return 'Help the user with their question.';
}
```

Declare the `AI` binding the provider uses in your project's `cloudflare.config.ts`:

```ts title="cloudflare.config.ts"
import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    env: { AI: bindings.ai() },
  },
});
```

Everything after `cloudflare/` is the model ID. That can be a Workers AI model ID such as `@cf/moonshotai/kimi-k2.6`, or a binding-supported AI Gateway model ID such as `openai/gpt-5.5` when the Worker should reach that model through Cloudflare's gateway. `cloudflare/openai/gpt-5.5` bills through Cloudflare, and plain `openai/gpt-5.5` uses Flue's direct OpenAI provider and its API key.

By default, every `cloudflare/...` call routes through Cloudflare's [AI Gateway](https://developers.cloudflare.com/ai-gateway/), which provides caching, logging, and budget controls in the dashboard. To target a named gateway or tune caching and logging, register the `cloudflare` provider yourself in `app.ts`. Your registration takes precedence over the generated default:

```ts title="src/app.ts"
import { setProvider } from '@flue/runtime';
import { cloudflareBindingProvider } from '@flue/runtime/cloudflare';
import { env } from 'cloudflare:workers';

setProvider(
  cloudflareBindingProvider({
    binding: env.AI,
    gateway: { id: 'my-gateway', cacheTtl: 300, metadata: { tenant: 'acme' } },
  }),
);
```

Cloudflare's model surface is also reachable from any target through two ordinary catalog providers: `cloudflare-workers-ai/...` (URL-backed Workers AI) and `cloudflare-ai-gateway/...` (URL-backed AI Gateway), both authenticating with `CLOUDFLARE_API_KEY` like any other hosted provider. See the [Cloudflare target guide](/docs/guide/cloudflare-target/#workers-ai-and-ai-gateway) for the target's full model story.

## Next steps

- [Agent Hooks API](/docs/reference/agent-hooks-api/): the full `useModel()` contract, `ModelThinkingLevel`, and `CompactionPolicy`.
- [Provider API](/docs/reference/provider-api/): the `providers` config, `setProvider()`, and `cloudflareBindingProvider()`.
- [Subagents](/docs/guide/subagents/): give a delegate its own model and thinking level.
- [Durability](/docs/guide/durability/): how interrupted model work recovers.
