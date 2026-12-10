import { rm } from 'node:fs/promises';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { type FauxProviderHandle, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import {
	createRegistry,
	defineDoc,
	Harness,
	type HarnessOptions,
	MemoryStorage,
	type Storage,
} from '@earendil-works/pi-durable';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	type AgentHostClass,
	createFlueAgentClass,
	type PiHarnessClass,
} from '../src/cloudflare/runtime.ts';
import { FlueMessageEntry } from '../src/entries.ts';
import { setProvider, useModel } from '../src/model.ts';

let faux: FauxProviderHandle;
let model: string;
const harnesses: Harness[] = [];
const dirs: string[] = [];

function createProvider(): void {
	faux = fauxProvider({ provider: `cf-agent-${crypto.randomUUID()}` });
	setProvider(faux.provider);
	model = `${faux.provider.id}/${faux.getModel().id}`;
}

afterEach(async () => {
	await Promise.all(harnesses.splice(0).map((harness) => harness.close(BACKGROUND_CONTEXT)));
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/**
 * The agents `Agent` base as the class uses it: an object addressed by name
 * whose Lifecycle startup opens its capabilities (PiHarness opens Pi) and
 * whose `fetch` routes to `onRequest`. `keepAliveWhile` records the root's
 * delivered messages before and after the work it holds the object's alarm
 * for.
 */
class FakeAgent {
	readonly ctx: { id: { toString(): string; name: string }; storage: { sql: object } };
	readonly env: Record<string, unknown>;
	readonly capabilities: object[] = [];
	readonly lifecycle = {
		use: (capability: object) => this.capabilities.push(capability),
		start: async () => {
			for (const capability of this.capabilities) await (capability as FakePiHarness).pi();
		},
	};
	readonly keptAlive: { before: number; after: number }[] = [];
	constructor(ctx: FakeAgent['ctx'], env: Record<string, unknown>) {
		this.ctx = ctx;
		this.env = env;
	}
	async fetch(request: Request): Promise<Response> {
		return this.onRequest(request);
	}
	async alarm(): Promise<void> {}
	async onBeforeSubAgent(): Promise<void> {}
	async keepAliveWhile<T>(fn: () => Promise<T>): Promise<T> {
		const deliveries = async () => {
			const pi = await (this.capabilities[0] as FakePiHarness).pi();
			const root = await pi.root(BACKGROUND_CONTEXT);
			const entries = (await root.entries({}, 100, undefined, BACKGROUND_CONTEXT)).items;
			return entries.filter((entry) => entry.kind === FlueMessageEntry.kind).length;
		};
		const before = await deliveries();
		const result = await fn();
		this.keptAlive.push({ before, after: await deliveries() });
		return result;
	}
	onRequest(_request: Request): Response | Promise<Response> {
		return new Response('not handled', { status: 404 });
	}
}

type FakeFactory = (context: {
	storage: Storage;
	context: Context;
	instrument: (options: HarnessOptions) => HarnessOptions;
}) => Promise<Harness>;

/**
 * `agents/harness/pi`'s PiHarness, reduced to what the class relies on: it
 * opens Pi through the factory and resumes it itself.
 */
class FakePiHarness {
	/** The object's SQLite database; a subclass reopens one file to model a restart. */
	protected storage_(): Storage | Promise<Storage> {
		return new MemoryStorage();
	}
	readonly #factory: FakeFactory;
	#opening: Promise<{ pi: Harness; storage: Storage }> | undefined;

	constructor(options: { harness: FakeFactory }) {
		this.#factory = options.harness;
	}

	#open() {
		this.#opening ??= (async () => {
			const storage = await this.storage_();
			const pi = await this.#factory({
				storage,
				context: BACKGROUND_CONTEXT,
				instrument: (options) => options,
			});
			harnesses.push(pi);
			await pi.root(BACKGROUND_CONTEXT, { agent: {} });
			pi.resume();
			return { pi, storage };
		})();
		return this.#opening;
	}

	async pi(): Promise<Harness> {
		return (await this.#open()).pi;
	}

	async dispose(): Promise<void> {
		const opening = this.#opening;
		this.#opening = undefined;
		await (await opening)?.pi.close(BACKGROUND_CONTEXT);
	}
}

function instanceRequest(path: string, init?: RequestInit): Request {
	return new Request(`https://flue.instance${path}`, init);
}

describe('createFlueAgentClass()', () => {
	it('serves the instance surface and admits each delivery under a keep-alive alarm when the object receives requests', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('from the object')]);
		function Echo() {
			useModel(model);
			return '';
		}
		const FlueEchoAgent = createFlueAgentClass({
			Agent: FakeAgent as unknown as AgentHostClass,
			PiHarness: FakePiHarness as unknown as PiHarnessClass,
			agent: Echo,
			agentName: 'echo',
			className: 'FlueEchoAgent',
		});
		const object = new FlueEchoAgent(
			{ id: { toString: () => 'do-1', name: 'conv-1' }, storage: { sql: {} } } as never,
			{},
		) as unknown as FakeAgent;

		const posted = await object.fetch(
			instanceRequest('/', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ message: { kind: 'user', body: 'hello' } }),
			}),
		);
		expect(posted.status).toBe(202);
		const receipt = (await posted.json()) as { submissionId: string };
		const settled = await object.fetch(
			instanceRequest(`/submissions/${receipt.submissionId}?wait=5`),
		);

		expect(await settled.json()).toMatchObject({ status: 'done', text: 'from the object' });
		// The delivery was admitted, as Flue's entry kind, while the object's keep-alive alarm was held.
		expect(object.keptAlive).toEqual([{ before: 0, after: 1 }]);
		expect((await object.fetch(instanceRequest('/'))).status).toBe(200);
	});

	it('answers 500 internal_error without the cause when the stored instance document is a version this code cannot read', async () => {
		createProvider();
		function Echo() {
			useModel(model);
			return '';
		}
		const storage = new MemoryStorage();
		const older = await Harness.open(
			storage,
			{ models: createModels(), registry: createRegistry() },
			BACKGROUND_CONTEXT,
		);
		const root = await older.root(BACKGROUND_CONTEXT, { agent: {} });
		await root.commit(async (tx) => {
			await tx.doc(
				defineDoc({
					kind: 'flue.instance',
					version: 2,
					scope: 'session',
					initial: () => ({}),
					checkpointWhen: () => false,
				}),
			);
		}, BACKGROUND_CONTEXT);
		await older.close(BACKGROUND_CONTEXT);
		class StoredPiHarness extends FakePiHarness {
			protected override storage_(): Storage {
				return storage;
			}
		}
		const FlueEchoAgent = createFlueAgentClass({
			Agent: FakeAgent as unknown as AgentHostClass,
			PiHarness: StoredPiHarness as unknown as PiHarnessClass,
			agent: Echo,
			agentName: 'echo',
			className: 'FlueEchoAgent',
		});
		const object = new FlueEchoAgent(
			{ id: { toString: () => 'do-5', name: 'conv-5' }, storage: { sql: {} } } as never,
			{},
		) as unknown as FakeAgent;

		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const response = await object.fetch(instanceRequest('/'));
		logged.mockRestore();

		expect(response.status).toBe(500);
		expect(response.headers.get('flue-protocol')).toBe('1');
		const body = await response.text();
		expect(JSON.parse(body)).toMatchObject({ error: { type: 'internal_error' } });
		expect(body).not.toContain('flue.instance');
	});

	it('closes the object it replaces on the same Durable Object before the new one opens Pi', async () => {
		createProvider();
		function Echo() {
			useModel(model);
			return '';
		}
		const events: string[] = [];
		class TracedPiHarness extends FakePiHarness {
			protected override storage_(): Storage {
				events.push('open');
				return new MemoryStorage();
			}
			override async dispose(): Promise<void> {
				await super.dispose();
				events.push('close');
			}
		}
		const FlueEchoAgent = createFlueAgentClass({
			Agent: FakeAgent as unknown as AgentHostClass,
			PiHarness: TracedPiHarness as unknown as PiHarnessClass,
			agent: Echo,
			agentName: 'echo',
			className: 'FlueEchoAgent',
		});
		const ctx = { id: { toString: () => 'do-4', name: 'conv-4' }, storage: { sql: {} } };
		const first = new FlueEchoAgent(ctx as never, {}) as unknown as FakeAgent;
		await first.fetch(instanceRequest('/'));

		// The Vite plugin's Durable Object wrapper does this after a reload.
		const second = new FlueEchoAgent(ctx as never, {}) as unknown as FakeAgent;
		expect((await second.fetch(instanceRequest('/'))).status).toBe(404);
		expect(events).toEqual(['open', 'close', 'open']);
	});

	it("passes the app's tracing and the agent's name to PiHarness and opens Pi through its instrument()", async () => {
		createProvider();
		function Echo() {
			useModel(model);
			return '';
		}
		const tracing = { exporter: { ingest() {} } };
		const seen: { tracing?: unknown; agentName?: string; instrumented: number } = {
			instrumented: 0,
		};
		class InstrumentedPiHarness extends FakePiHarness {
			constructor(options: { harness: FakeFactory; tracing?: unknown; agentName?: string }) {
				super({
					harness: (context) =>
						options.harness({
							...context,
							instrument: (harnessOptions) => {
								seen.instrumented++;
								return harnessOptions;
							},
						}),
				});
				seen.tracing = options.tracing;
				seen.agentName = options.agentName;
			}
		}
		const FlueEchoAgent = createFlueAgentClass({
			Agent: FakeAgent as unknown as AgentHostClass,
			PiHarness: InstrumentedPiHarness as unknown as PiHarnessClass<typeof tracing>,
			agent: Echo,
			agentName: 'echo',
			className: 'FlueEchoAgent',
			tracing,
		});
		const object = new FlueEchoAgent(
			{ id: { toString: () => 'do-6', name: 'conv-6' }, storage: { sql: {} } } as never,
			{},
		) as unknown as FakeAgent;

		await object.fetch(instanceRequest('/'));
		expect(seen.tracing).toBe(tracing);
		expect(seen.instrumented).toBe(1);
		expect(seen.agentName).toBe('echo');
	});

	it('opens Pi without instrument() when PiHarness passes none (agents before 0.35)', async () => {
		createProvider();
		function Echo() {
			useModel(model);
			return '';
		}
		class OlderPiHarness extends FakePiHarness {
			constructor(options: { harness: FakeFactory }) {
				super({
					harness: ({ storage, context }) =>
						options.harness({ storage, context } as Parameters<FakeFactory>[0]),
				});
			}
		}
		const FlueEchoAgent = createFlueAgentClass({
			Agent: FakeAgent as unknown as AgentHostClass,
			PiHarness: OlderPiHarness as unknown as PiHarnessClass,
			agent: Echo,
			agentName: 'echo',
			className: 'FlueEchoAgent',
		});
		const object = new FlueEchoAgent(
			{ id: { toString: () => 'do-7', name: 'conv-7' }, storage: { sql: {} } } as never,
			{},
		) as unknown as FakeAgent;

		// Pi opened (a failed open answers 500); the instance has no messages yet.
		expect((await object.fetch(instanceRequest('/'))).status).toBe(404);
		expect(harnesses).toHaveLength(1);
	});
});
