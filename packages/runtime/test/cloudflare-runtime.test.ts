import { type FauxProviderHandle, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { FlueApiError } from '@flue/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createCloudflareRuntime } from '../src/cloudflare/runtime.ts';
import { registerFlueAgents } from '../src/identity.ts';
import { FlueInstance } from '../src/instance.ts';
import {
	configureFlueRuntime,
	dispatch,
	handleInstanceRequest,
	init,
} from '../src/instance-http.ts';
import { setProvider, useModel } from '../src/model.ts';
import { createAgentRouter } from '../src/routing.ts';
import type { Agent } from '../src/types.ts';

let faux: FauxProviderHandle;
let model: string;
const opened: FlueInstance[] = [];

function createProvider(): void {
	faux = fauxProvider({ provider: `cf-runtime-${crypto.randomUUID()}` });
	setProvider(faux.provider);
	model = `${faux.provider.id}/${faux.getModel().id}`;
}

/**
 * Fake Durable Object namespaces: one in-process instance per name,
 * serving the instance HTTP surface the way the generated agent class does.
 * Records each request the Worker side forwards with how it addressed the
 * object.
 */
function fakeNamespaces(agents: Record<string, Agent>) {
	const instances = new Map<string, Promise<FlueInstance>>();
	const requests: Array<{
		agentName: string;
		id: string;
		options: unknown;
		method: string;
		url: string;
	}> = [];
	const open = (agentName: string, id: string) => {
		const key = `${agentName}/${id}`;
		let instance = instances.get(key);
		if (!instance) {
			const agent = agents[agentName];
			if (!agent) throw new Error(`unknown agent ${agentName}`);
			instance = FlueInstance.open({ agent, agentName, id, storage: new MemoryStorage() });
			instance.then((value) => opened.push(value));
			instances.set(key, instance);
		}
		return instance;
	};
	const namespace = (agentName: string) =>
		({
			getByName: (id: string, options?: unknown) => ({
				fetch: async (request: Request) => {
					requests.push({
						agentName,
						id,
						options,
						method: request.method,
						url: request.url,
					});
					return handleInstanceRequest(
						{
							id,
							open: () => open(agentName, id),
							exists: async () => (await open(agentName, id)).created,
							abort: async () => (await open(agentName, id)).abort(),
						},
						request,
						new URL(request.url).pathname,
					);
				},
			}),
		}) as unknown as DurableObjectNamespace;
	return { requests, namespace };
}

afterEach(async () => {
	await Promise.all(opened.splice(0).map((instance) => instance.close()));
});

describe('createCloudflareRuntime()', () => {
	it('reports no instance before the first delivery and the instance after when a client asks the object', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('hi')]);
		function Echo() {
			useModel(model);
			return '';
		}
		const namespaces = fakeNamespaces({ echo: Echo });
		configureFlueRuntime(
			createCloudflareRuntime({
				agents: registerFlueAgents([{ agentName: 'echo', agent: Echo }]),
				namespace: namespaces.namespace,
			}),
		);

		await expect(init(Echo, { id: 'fresh' }).view()).rejects.toMatchObject({
			status: 404,
			type: 'agent_instance_not_found',
		});
		await dispatch(Echo, { id: 'fresh', message: 'hello' });

		await expect(init(Echo, { id: 'fresh' }).view()).resolves.toMatchObject({
			entries: expect.any(Array),
		});
	});

	it("addresses the object with the agent's location hint when every path reaches the instance", async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('one')]);
		function Echo() {
			useModel(model);
			return '';
		}
		Echo.cloudflare = { locationHint: 'apac' };
		const namespaces = fakeNamespaces({ echo: Echo });
		configureFlueRuntime(
			createCloudflareRuntime({
				agents: registerFlueAgents([{ agentName: 'echo', agent: Echo }]),
				namespace: namespaces.namespace,
			}),
		);

		await dispatch(Echo, { id: 'apac-1', message: 'hello' });
		await init(Echo, { id: 'apac-1' }).view();
		await createAgentRouter(Echo).request('/apac-1');

		expect(namespaces.requests.map(({ id, options }) => ({ id, options }))).toEqual([
			{ id: 'apac-1', options: { locationHint: 'apac' } },
			{ id: 'apac-1', options: { locationHint: 'apac' } },
			{ id: 'apac-1', options: { locationHint: 'apac' } },
		]);
	});

	it('rejects with a FlueApiError of type runtime_unavailable when the object is overloaded', async () => {
		function Echo() {
			return '';
		}
		const overloaded = Object.assign(new Error('Durable Object is overloaded.'), {
			overloaded: true,
			retryable: false,
		});
		configureFlueRuntime(
			createCloudflareRuntime({
				agents: registerFlueAgents([{ agentName: 'echo', agent: Echo }]),
				namespace: () =>
					({
						getByName: () => ({
							fetch: async () => {
								throw overloaded;
							},
						}),
					}) as unknown as DurableObjectNamespace,
			}),
		);

		const error = await init(Echo, { id: 'busy' })
			.view()
			.catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(FlueApiError);
		expect(error).toMatchObject({ status: 503, type: 'runtime_unavailable' });
	});
});
