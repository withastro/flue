import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	getCurrentSystemPrompt,
} from '@earendil-works/pi-ai';
import { MemoryStorage, ProviderDoc } from '@earendil-works/pi-durable';
import { afterEach, describe, expect, it } from 'vitest';
import { FlueInstance } from '../src/instance.ts';
import { handleInstanceRequest } from '../src/instance-http.ts';
import { setProvider, useModel } from '../src/model.ts';
import { useInitialData } from '../src/state.ts';
import type { DispatchReceipt } from '../src/types.ts';

let faux: FauxProviderHandle;
let model: string;
const opened: FlueInstance[] = [];

function createProvider(): void {
	faux = fauxProvider({ provider: `instance-http-${crypto.randomUUID()}` });
	setProvider(faux.provider);
	model = `${faux.provider.id}/${faux.getModel().id}`;
}

async function openInstance(): Promise<FlueInstance> {
	function Chat() {
		useModel(model);
		return '';
	}
	const instance = await FlueInstance.open({
		agent: Chat,
		agentName: 'Chat',
		id: 'c1',
		storage: new MemoryStorage(),
	});
	opened.push(instance);
	return instance;
}

function get(instance: FlueInstance, init: RequestInit = {}): Promise<Response> {
	return handleInstanceRequest(
		{
			id: instance.id,
			open: async () => instance,
			exists: async () => instance.created,
			abort: () => instance.abort(),
		},
		new Request('https://flue.test/c1', init),
		'',
	);
}

/** Write the conversation's `pi.provider` document, as a provider session does. */
function writeProviderState(instance: FlueInstance, sessionId: string): Promise<void> {
	return instance.root.commit(async (tx) => {
		const provider = await tx.doc(ProviderDoc, instance.root.id);
		provider.sessionId = sessionId;
	}, BACKGROUND_CONTEXT);
}

afterEach(async () => {
	await Promise.all(opened.splice(0).map((instance) => instance.close()));
});

describe('GET <instance>', () => {
	it('leaves pi.provider out of the view and its operations when the conversation holds one', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('hello')]);
		const instance = await openInstance();
		await instance.read((await instance.submit({ kind: 'user', body: 'hi' })).submissionId);
		await writeProviderState(instance, 'secret-session-1');

		const json = await (await get(instance)).text();
		expect(json).toContain('hello');
		expect(json).not.toContain('pi.provider');
		expect(json).not.toContain('secret-session');

		const controller = new AbortController();
		const response = await get(instance, {
			headers: { accept: 'text/event-stream' },
			signal: controller.signal,
		});
		expect(response.headers.get('content-type')).toBe('text/event-stream');
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let text = decoder.decode((await reader.read()).value, { stream: true });
		await writeProviderState(instance, 'secret-session-2');
		faux.setResponses([fauxAssistantMessage('again')]);
		await instance.read((await instance.submit({ kind: 'user', body: 'more' })).submissionId);
		while (!text.includes('again'))
			text += decoder.decode((await reader.read()).value, { stream: true });
		controller.abort();
		await reader.cancel();

		expect(text.startsWith('event: view\n')).toBe(true);
		expect(text).toContain('event: ops\n');
		expect(text).not.toContain('pi.provider');
		expect(text).not.toContain('secret-session');
	});
});

describe('POST <instance>', () => {
	it('gives useInitialData() the initialData of the body when the POST creates the instance', async () => {
		createProvider();
		let prompt = '';
		faux.setResponses([
			(context) => {
				prompt = getCurrentSystemPrompt(context.messages);
				return fauxAssistantMessage('hello');
			},
		]);
		function Seeded() {
			useModel(model);
			const { plan } = useInitialData<{ plan: string }>();
			return `The customer is on the ${plan} plan.`;
		}
		const instance = await FlueInstance.open({
			agent: Seeded,
			agentName: 'Seeded',
			id: 's1',
			storage: new MemoryStorage(),
		});
		opened.push(instance);

		const response = await handleInstanceRequest(
			{
				id: instance.id,
				open: async () => instance,
				exists: async () => instance.created,
				abort: () => instance.abort(),
			},
			new Request('https://flue.test/s1', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ message: 'hi', initialData: { plan: 'pro' } }),
			}),
			'',
		);
		const { submissionId } = (await response.json()) as DispatchReceipt;
		const reply = await instance.read(submissionId);

		expect(response.status).toBe(202);
		expect(reply).toMatchObject({ status: 'done', text: 'hello' });
		expect(prompt).toContain('The customer is on the pro plan.');
	});
});
