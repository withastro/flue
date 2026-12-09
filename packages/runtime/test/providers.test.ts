import type { Api, Model } from '@earendil-works/pi-ai';
import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The provider registry is process-wide, so each test reads it from a fresh module.
let setProvider: typeof import('../src/model.ts').setProvider;
let resolveModel: typeof import('../src/model.ts').resolveModel;
let hasProvider: typeof import('../src/model.ts').hasProvider;
let registerDefaultProviders: typeof import('../src/model.ts').registerDefaultProviders;

beforeEach(async () => {
	vi.resetModules();
	({ setProvider, resolveModel, hasProvider, registerDefaultProviders } =
		await import('../src/model.ts'));
});

function openAiModel(
	provider: string,
	id: string,
	overrides: Partial<Model<Api>> = {},
): Model<Api> {
	return {
		id,
		name: id,
		api: 'openai-completions',
		provider,
		baseUrl: 'http://providers.test/v1',
		reasoning: false,
		input: ['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 0,
		maxTokens: 0,
		...overrides,
	};
}

describe('setProvider()', () => {
	it('uses only the latest provider when the same id is registered repeatedly', () => {
		setProvider(
			createProvider<Api>({
				id: 'repeat-http',
				auth: { apiKey: { name: 'first', resolve: async () => ({ auth: {} }) } },
				models: [openAiModel('repeat-http', 'some-model', { baseUrl: 'http://first.test/v1' })],
				api: openAICompletionsApi(),
			}),
		);
		setProvider(
			createProvider<Api>({
				id: 'repeat-http',
				auth: { apiKey: { name: 'second', resolve: async () => ({ auth: {} }) } },
				models: [openAiModel('repeat-http', 'some-model', { baseUrl: 'http://second.test/v1' })],
				api: openAICompletionsApi(),
			}),
		);

		expect(resolveModel('repeat-http/some-model')).toMatchObject({
			baseUrl: 'http://second.test/v1',
		});
	});
});

describe('resolveModel()', () => {
	it('resolves catalog metadata when a built-in provider factory is registered', () => {
		setProvider(anthropicProvider());

		const resolved = resolveModel('anthropic/claude-sonnet-4-6');

		expect(resolved).toMatchObject({ id: 'claude-sonnet-4-6', provider: 'anthropic' });
		expect(resolved.contextWindow).toBeGreaterThan(0);
		expect(resolved.cost.input).toBeGreaterThan(0);
	});

	it('names the registration paths when the provider id is not registered', () => {
		setProvider(anthropicProvider());

		expect(() => resolveModel('groq/some-model')).toThrow(/Unknown provider "groq"/);
		expect(() => resolveModel('groq/some-model')).toThrow(/anthropic/);
		expect(() => resolveModel('groq/some-model')).toThrow(/setProvider\(\)/);
	});
});

describe('registerDefaultProviders()', () => {
	it('registers the built-in catalog without replacing a user registration when ids collide', () => {
		setProvider(
			createProvider<Api>({
				id: 'anthropic',
				auth: { apiKey: { name: 'custom', resolve: async () => ({ auth: {} }) } },
				models: [openAiModel('anthropic', 'custom-model')],
				api: openAICompletionsApi(),
			}),
		);

		registerDefaultProviders();

		// Built-ins joined the registry…
		expect(hasProvider('openai')).toBe(true);
		expect(hasProvider('google')).toBe(true);
		// …without clobbering the user's anthropic provider.
		expect(resolveModel('anthropic/custom-model')).toBeDefined();
	});
});
