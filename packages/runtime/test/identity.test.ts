import { type FauxProviderHandle, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it } from 'vitest';
import { registerFlueAgents } from '../src/identity.ts';
import { dispatch, init } from '../src/instance-http.ts';
import { useModel } from '../src/model.ts';
import { type Flue, memory, start } from '../src/node/start.ts';
import { createAgentRouter } from '../src/routing.ts';
import type { Agent, FlueStorage, InstanceAddress } from '../src/types.ts';

let flue: Flue | undefined;

afterEach(async () => {
	await flue?.stop();
	flue = undefined;
});

function testAgent(): Agent {
	return function TestAgent() {
		useModel('anthropic/claude-haiku-4-5');
		return 'Test agent.';
	};
}

function createProvider(): { faux: FauxProviderHandle; model: string } {
	const faux = fauxProvider({ provider: `identity-${crypto.randomUUID()}` });
	return { faux, model: `${faux.provider.id}/${faux.getModel().id}` };
}

/** A memory storage that records the addresses it opens. */
function recordingStorage(opened: InstanceAddress[]): FlueStorage {
	const inner = memory();
	return {
		open(address) {
			opened.push(address);
			return inner.open(address);
		},
		exists: (address) => inner.exists(address),
	};
}

describe('registerFlueAgents()', () => {
	it('rejects the set when two records share a name', () => {
		expect(() =>
			registerFlueAgents([
				{ agentName: 'triage', agent: testAgent() },
				{ agentName: 'triage', agent: testAgent() },
			]),
		).toThrow('Duplicate agent name "triage"');
	});
});

describe('agent names', () => {
	it('keys storage by the agentName static when the agent declares one', async () => {
		const { faux, model } = createProvider();
		faux.setResponses([fauxAssistantMessage('pong')]);
		function Echo() {
			useModel(model);
			return 'Reply briefly.';
		}
		Echo.agentName = 'echo-bot';
		const opened: InstanceAddress[] = [];
		flue = await start({
			agents: [Echo],
			db: recordingStorage(opened),
			providers: [faux.provider],
		});

		const agent = init(Echo, { id: 'a' });
		await agent.read(await agent.dispatch('ping'));

		expect(opened).toEqual([{ agentName: 'echo-bot', id: 'a' }]);
	});

	it('routes init(), dispatch() and createAgentRouter() to a start() name override when the function is anonymous', async () => {
		const { faux, model } = createProvider();
		faux.setResponses([
			fauxAssistantMessage('one'),
			fauxAssistantMessage('two'),
			fauxAssistantMessage('three'),
		]);
		const anonymous: Agent = (() => () => {
			useModel(model);
			return 'Reply briefly.';
		})();
		const opened: InstanceAddress[] = [];
		flue = await start({
			agents: [{ agent: anonymous, agentName: 'renamed' }],
			db: recordingStorage(opened),
			providers: [faux.provider],
		});

		const client = init(anonymous, { id: 'a' });
		const first = await client.read(await client.dispatch('ping'));
		const second = await client.read(await dispatch(anonymous, { id: 'a', message: 'again' }));
		const response = await createAgentRouter(anonymous).request('/a', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: { kind: 'user', body: 'third' } }),
		});

		expect(anonymous.name).toBe('');
		expect(first.text).toBe('one');
		expect(second.text).toBe('two');
		expect(response.status).toBe(202);
		expect(opened).toEqual([{ agentName: 'renamed', id: 'a' }]);
	});
});
