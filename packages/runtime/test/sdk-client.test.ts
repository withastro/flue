import type { AddressInfo } from 'node:net';
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from '@earendil-works/pi-ai';
import {
	type ConversationSnapshot,
	type ConversationView,
	conversationMessages,
	createConversation,
	createFlueClient,
} from '@flue/sdk';
import { type ServerType, serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { useModel } from '../src/model.ts';
import { type Flue, start } from '../src/node/start.ts';
import { createAgentRouter } from '../src/routing.ts';
import { useDelivery } from '../src/state.ts';
import { useTool } from '../src/tool.ts';

// `@flue/sdk` against a real Flue runtime: `start()` plus `createAgentRouter()`,
// served on a local socket, with a faux model provider.

let faux: FauxProviderHandle;
let model: string;
let flue: Flue | undefined;
let server: ServerType | undefined;

function createProvider() {
	faux = fauxProvider({ provider: `sdk-node-${crypto.randomUUID()}` });
	model = `${faux.provider.id}/${faux.getModel().id}`;
	return faux.provider;
}

/** Serve a router on an ephemeral local port; resolves to its origin. */
function listen(router: { fetch: (request: Request) => Response | Promise<Response> }) {
	return new Promise<string>((resolve) => {
		server = serve({ fetch: router.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => {
			resolve(`http://127.0.0.1:${info.port}`);
		});
	});
}

afterEach(async () => {
	server?.close();
	server = undefined;
	await flue?.stop();
	flue = undefined;
});

describe('createFlueClient() against a Node runtime', () => {
	it('resolves read() with the reply when a dispatch settles', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('pong')]);
		function Echo() {
			useModel(model);
			return 'Reply briefly.';
		}
		flue = await start({ agents: [Echo], providers: [provider] });
		const origin = await listen(createAgentRouter(Echo));
		const client = createFlueClient({ url: `${origin}/e1` });

		const receipt = await client.dispatch('ping');
		const reply = await client.read(receipt);

		expect(reply).toMatchObject({
			submissionId: receipt.submissionId,
			status: 'done',
			text: 'pong',
		});
	});

	it('converges on the original submission when a dispatch is retried with the same requestId', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('once')]);
		function Echo() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Echo], providers: [provider] });
		const origin = await listen(createAgentRouter(Echo));
		const client = createFlueClient({ url: `${origin}/e1` });

		const first = await client.dispatch({ message: 'ping', requestId: 'job-7' });
		const retried = await client.dispatch({ message: 'ping', requestId: 'job-7' });

		expect(retried).toEqual({ submissionId: first.submissionId });
		expect(await client.read(first)).toMatchObject({ text: 'once', requestId: 'job-7' });
	});

	it('keeps a user message metadata for useDelivery() and the conversation but not the model when a dispatch carries it', async () => {
		const provider = createProvider();
		let modelSaw = '';
		faux.setResponses([
			(context) => {
				modelSaw = JSON.stringify(context.messages);
				return fauxAssistantMessage('hi');
			},
		]);
		const deliveries: unknown[] = [];
		function Inbox() {
			useModel(model);
			deliveries.push(useDelivery());
			return '';
		}
		flue = await start({ agents: [Inbox], providers: [provider] });
		const origin = await listen(createAgentRouter(Inbox));
		const client = createFlueClient({ url: `${origin}/i1` });
		const message = {
			kind: 'user' as const,
			body: 'hello',
			metadata: { transport: 'slack-bridge', author: { id: 'u-42', seats: 3 } },
		};

		await client.read(await client.dispatch({ message }));

		expect(deliveries.at(-1)).toEqual(message);
		expect(modelSaw).toContain('hello');
		expect(modelSaw).not.toContain('slack-bridge');
		expect(conversationMessages(await client.view())[0]).toMatchObject({ type: 'user', message });
	});

	it('joins the running response when a dispatch passes whenBusy steer', async () => {
		const provider = createProvider();
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: (() => void) | undefined;
		const waiting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('wait', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('both answered'),
		]);
		function Steered() {
			useModel(model);
			useTool({
				name: 'wait',
				description: 'Wait',
				run: async () => {
					entered?.();
					await blocked;
					return 'ok';
				},
			});
			return '';
		}
		flue = await start({ agents: [Steered], providers: [provider] });
		const origin = await listen(createAgentRouter(Steered));
		const client = createFlueClient({ url: `${origin}/s1` });

		const first = await client.dispatch('first');
		await waiting;
		const second = await client.dispatch({ message: 'second', whenBusy: 'steer' });
		release?.();

		expect(await client.read(first)).toMatchObject({ status: 'done', text: 'both answered' });
		expect(await client.read(second)).toMatchObject({ status: 'done', text: 'both answered' });
	});

	it('withdraws a queued followUp and leaves a placed submission running when abortSubmission() is called', async () => {
		const provider = createProvider();
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: (() => void) | undefined;
		const waiting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('wait', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('first answered'),
		]);
		function Queued() {
			useModel(model);
			useTool({
				name: 'wait',
				description: 'Wait',
				run: async () => {
					entered?.();
					await blocked;
					return 'ok';
				},
			});
			return '';
		}
		flue = await start({ agents: [Queued], providers: [provider] });
		const origin = await listen(createAgentRouter(Queued));
		const client = createFlueClient({ url: `${origin}/q1` });

		const first = await client.dispatch('first');
		await waiting;
		const second = await client.dispatch('second');

		expect(await client.abortSubmission(second)).toBe('aborted');
		expect(await client.read(second)).toMatchObject({ status: 'unanswered', reason: 'aborted' });
		expect(await client.abortSubmission(first.submissionId)).toBe('already_placed');
		release?.();
		expect(await client.read(first)).toMatchObject({ status: 'done', text: 'first answered' });
		expect(await client.abortSubmission(first)).toBe('settled');
		await expect(client.abortSubmission(999)).rejects.toMatchObject({
			status: 404,
			type: 'submission_not_found',
		});
	});

	it('yields the conversation view first and then the view after each commit when a dispatch runs', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')]);
		function Chat() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], providers: [provider] });
		const origin = await listen(createAgentRouter(Chat));
		const client = createFlueClient({ url: `${origin}/c1` });
		await client.read(await client.dispatch('one'));

		const controller = new AbortController();
		const views: ConversationView[] = [];
		for await (const view of client.watch({ signal: controller.signal })) {
			views.push(view);
			if (views.length === 1) await client.dispatch('two');
			else if (
				view.docs['pi.live']?.run === undefined &&
				JSON.stringify(view.entries).includes('second')
			) {
				controller.abort();
			}
		}

		expect(JSON.stringify(views[0]?.entries)).toContain('first');
		expect(views.some((view) => view.docs['pi.live']?.run !== undefined)).toBe(true);
		expect(JSON.stringify(views.at(-1)?.entries)).toContain('second');
		expect(views.every((view) => !('pi.provider' in view.docs))).toBe(true);
	});

	it('pages the whole conversation newest first when entries() follows each next cursor', async () => {
		const provider = createProvider();
		faux.setResponses(Array.from({ length: 40 }, (_, n) => fauxAssistantMessage(`answer ${n}`)));
		function Chat() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], providers: [provider] });
		const origin = await listen(createAgentRouter(Chat));
		const client = createFlueClient({ url: `${origin}/c1` });
		for (let n = 0; n < 40; n++) await client.read(await client.dispatch(`question ${n}`));

		const view = await client.view();
		const pages: number[][] = [];
		let page = await client.entries({ limit: 25 });
		pages.push(page.items.map((entry) => entry.id));
		while (page.next !== undefined) {
			page = await client.entries({ limit: 25, cursor: page.next });
			pages.push(page.items.map((entry) => entry.id));
		}

		const ids = pages.flat();
		expect(pages.slice(0, -1).every((full) => full.length === 25)).toBe(true);
		expect(ids).toEqual([...ids].sort((a, b) => b - a));
		expect(new Set(ids).size).toBe(ids.length);
		// The first page ends where the view's window ends, and the window holds only the newest.
		expect(ids[0]).toBe(view.entries.at(-1)?.id);
		expect(view.entries.length).toBeLessThan(ids.length);
		const oldest = await client.entries({ maxEntryId: ids.at(-1), limit: 25 });
		expect(oldest).toEqual({ items: [expect.objectContaining({ id: ids.at(-1) })] });
	});

	it('settles the running submission as aborted when abort() is called', async () => {
		const provider = createProvider();
		let modelCalled: () => void = () => {};
		const running = new Promise<void>((resolve) => {
			modelCalled = resolve;
		});
		faux.setResponses([
			// A model call that ends only when the turn is cancelled.
			async (_context, options) => {
				modelCalled();
				await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve));
				return fauxAssistantMessage('', { stopReason: 'aborted' });
			},
		]);
		function Slow() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Slow], providers: [provider] });
		const origin = await listen(createAgentRouter(Slow));
		const client = createFlueClient({ url: `${origin}/s1` });

		const receipt = await client.dispatch('wait');
		const waiting = client.read(receipt);
		await running;
		const result = await client.abort();

		expect(result).toEqual({ aborted: true });
		await expect(waiting).resolves.toMatchObject({ status: 'unanswered', reason: 'aborted' });
	});
});

describe('createConversation() against a Node runtime', () => {
	it('shows a sent message once and returns to idle when the reply arrives', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('pong')]);
		function Echo() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Echo], providers: [provider] });
		const origin = await listen(createAgentRouter(Echo));
		const conversation = createConversation(createFlueClient({ url: `${origin}/e1` }));
		const seen: ConversationSnapshot[] = [];
		const unsubscribe = conversation.subscribe(() => seen.push(conversation.getSnapshot()));

		await conversation.send('ping');
		const settled = await new Promise<ConversationSnapshot>((resolve) => {
			const check = () => {
				const current = conversation.getSnapshot();
				if (current.status === 'idle' && current.messages.some((m) => m.type === 'assistant')) {
					stop();
					resolve(current);
				}
			};
			const stop = conversation.subscribe(check);
			check();
		});
		unsubscribe();
		conversation.dispose();

		expect(settled.messages.map((message) => message.type)).toEqual(['user', 'assistant']);
		expect(JSON.stringify(settled.messages[1])).toContain('pong');
		// The local copy and the stored message never show at the same time.
		for (const snapshot of seen) {
			const pings = snapshot.messages.filter(
				(message) =>
					(message.type === 'user' || message.type === 'local') && message.message.body === 'ping',
			);
			expect(pings.length).toBeLessThanOrEqual(1);
		}
	});

	it('loads the conversation back to its first message when loadEarlier() runs until hasEarlier is false', async () => {
		const provider = createProvider();
		faux.setResponses(Array.from({ length: 40 }, (_, n) => fauxAssistantMessage(`answer ${n}`)));
		function Chat() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], providers: [provider] });
		const origin = await listen(createAgentRouter(Chat));
		const client = createFlueClient({ url: `${origin}/c1` });
		for (let n = 0; n < 40; n++) await client.read(await client.dispatch(`question ${n}`));
		const conversation = createConversation(client);
		const unsubscribe = conversation.subscribe(() => {});
		const attached = await new Promise<ConversationSnapshot>((resolve) => {
			const check = () => {
				const current = conversation.getSnapshot();
				if (current.status !== 'idle') return;
				stop();
				resolve(current);
			};
			const stop = conversation.subscribe(check);
			check();
		});
		expect(attached.hasEarlier).toBe(true);

		while (conversation.getSnapshot().hasEarlier) await conversation.loadEarlier();
		const loaded = conversation.getSnapshot();
		unsubscribe();
		conversation.dispose();

		const questions = loaded.messages.flatMap((message) =>
			message.type === 'user' && message.message.kind === 'user' ? [message.message.body] : [],
		);
		expect(questions).toEqual(Array.from({ length: 40 }, (_, n) => `question ${n}`));
		const ids = loaded.messages.map((message) => message.id);
		expect(new Set(ids).size).toBe(ids.length);
		// The same messages as projecting every entry of the conversation at once.
		const all = await client.entries({ order: 'ascending', limit: 200 });
		expect(all.next).toBeUndefined();
		const view = await client.view();
		expect(loaded.messages).toEqual(conversationMessages({ ...view, entries: all.items }));
	});
});
