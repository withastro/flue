import type { Api, Model, Provider } from '@earendil-works/pi-ai';
import { cloudflareAIGatewayProvider } from '@earendil-works/pi-ai/providers/cloudflare-ai-gateway';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DYNAMIC_MODEL_TEMPLATE } from '../src/model.ts';

// The provider registry and its warn-once flag are process-wide, so each test
// reads them from a fresh module.
let piModels: typeof import('../src/model.ts').piModels;
let resolveModel: typeof import('../src/model.ts').resolveModel;
let setProvider: typeof import('../src/model.ts').setProvider;

beforeEach(async () => {
	vi.resetModules();
	({ piModels, resolveModel, setProvider } = await import('../src/model.ts'));
});

afterEach(() => {
	vi.restoreAllMocks();
});

function providerWith(providerId: string, models: Model<any>[], template?: unknown): Provider {
	const provider: Provider = {
		id: providerId,
		name: providerId,
		baseUrl: 'https://example.test',
		getModels: () => models,
		stream: () => {
			throw new Error('unused in this test');
		},
	} as unknown as Provider;
	if (template !== undefined) {
		(provider as unknown as Record<symbol, unknown>)[DYNAMIC_MODEL_TEMPLATE] = template;
	}
	return provider;
}

describe('dynamic model templates', () => {
	it('synthesizes the model with a zero cost table and unknown limits when the provider catalog does not know the id', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		setProvider(
			providerWith('test', [], {
				api: 'anthropic-messages',
				baseUrl: 'https://example.test',
			}),
		);
		const model = resolveModel('test/fresh-model');
		expect(model.id).toBe('fresh-model');
		expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		// `shouldCompact` treats a non-positive window as unknown.
		expect(model.contextWindow).toBe(0);
		expect(model.maxTokens).toBe(0);
	});
});

function catalogModel(providerId: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: 'anthropic-messages',
		provider: providerId,
		baseUrl: 'https://example.test',
		reasoning: false,
		input: ['text'],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 500,
	};
}

describe('undeclared model ids', () => {
	it('suggests the declared id when the specifier differs from it only in version separators', () => {
		setProvider(providerWith('test', [catalogModel('test', 'claude-sonnet-4.6')]));
		expect(() => resolveModel('test/claude-sonnet-4-6')).toThrow(
			'[flue] Unknown model ID "claude-sonnet-4-6" for provider "test". Did you mean "claude-sonnet-4.6"? Declared model IDs: claude-sonnet-4.6.',
		);
	});
});

describe('Cloudflare AI Gateway catalog', () => {
	it('resolves a dashed Anthropic id when the shipped pi-ai gateway catalog has no dotted ids', () => {
		setProvider(cloudflareAIGatewayProvider());
		const anthropic = piModels()
			.getModels('cloudflare-ai-gateway')
			.filter((model) => model.api === 'anthropic-messages');
		expect(anthropic.length).toBeGreaterThan(0);
		expect(anthropic.filter((model) => /\d\.\d/.test(model.id)).map((model) => model.id)).toEqual(
			[],
		);
		expect(resolveModel('cloudflare-ai-gateway/claude-sonnet-4-6').id).toBe('claude-sonnet-4-6');
	});
});
