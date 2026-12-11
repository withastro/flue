import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from '@earendil-works/pi-ai';
import { type ConversationView, FlueApiError } from '@flue/sdk';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentNotRegisteredError } from '../src/errors.ts';
import { dispatch, init } from '../src/instance-http.ts';
import { setProvider, useModel } from '../src/model.ts';
import { type AssembledNodeAgentRuntime, assembleNodeAgentRuntime } from '../src/node/runtime.ts';
import { type Flue, memory, sqlite, start } from '../src/node/start.ts';
import { createAgentRouter } from '../src/routing.ts';
import { defineTool, useTool } from '../src/tool.ts';
import type { FlueStorage } from '../src/types.ts';

let faux: FauxProviderHandle;
let model: string;
let flue: Flue | undefined;
let assembled: AssembledNodeAgentRuntime | undefined;
const dirs: string[] = [];

function createProvider() {
	faux = fauxProvider({ provider: `node-runtime-${crypto.randomUUID()}` });
	model = `${faux.provider.id}/${faux.getModel().id}`;
	return faux.provider;
}

/**
 * `inner`, recording in `events` each `open <id>`, and each Pi storage close as
 * `close <id>` when it starts and `closed <id>` once it finished. A close
 * waits for `beforeClose` first.
 */
function recordingStorage(
	inner: FlueStorage,
	events: string[],
	beforeClose: () => Promise<void> = async () => {},
): FlueStorage {
	return {
		open: async (address) => {
			events.push(`open ${address.id}`);
			const storage = await inner.open(address);
			return new Proxy(storage, {
				get(target, property) {
					if (property === 'close') {
						return async (...args: Parameters<typeof target.close>) => {
							events.push(`close ${address.id}`);
							await beforeClose();
							await target.close(...args);
							events.push(`closed ${address.id}`);
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === 'function' ? value.bind(target) : value;
				},
			});
		},
		exists: (address) => inner.exists(address),
	};
}

afterEach(async () => {
	await flue?.stop();
	flue = undefined;
	await assembled?.close();
	assembled = undefined;
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('start()', () => {
	it('answers an init() client dispatch when the runtime is started', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('pong')]);
		function Echo() {
			useModel(model);
			return 'Reply briefly.';
		}
		flue = await start({ agents: [Echo], providers: [provider] });

		const agent = init(Echo, { id: 'a' });
		const receipt = await agent.dispatch('ping');
		const reply = await agent.read(receipt);

		expect(reply.status).toBe('done');
		expect(reply.text).toBe('pong');
		expect(reply.submissionId).toBe(receipt.submissionId);
	});

	it('reads a top-level dispatch() through an init() client when both address the same id', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('done')]);
		function Worker() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Worker], providers: [provider] });

		const receipt = await dispatch(Worker, { id: 'w', message: 'go' });
		const reply = await init(Worker, { id: 'w' }).read(receipt.submissionId);

		expect(reply.text).toBe('done');
	});

	it('resolves read() with status failed when the model errors', async () => {
		const provider = createProvider();
		faux.setResponses([
			fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid api key' }),
		]);
		function Broken() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Broken], providers: [provider] });

		const agent = init(Broken, { id: 'b' });
		const receipt = await agent.dispatch('go');
		const reply = await agent.read(receipt);

		expect(reply).toMatchObject({
			submissionId: receipt.submissionId,
			status: 'unanswered',
			reason: expect.any(String),
		});
	});

	it('rejects read() with the signal reason and leaves the submission readable when the read is aborted', async () => {
		const provider = createProvider();
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		faux.setResponses([
			async () => {
				await held;
				return fauxAssistantMessage('late');
			},
		]);
		function Slow() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Slow], providers: [provider] });
		const agent = init(Slow, { id: 'cancel' });
		const receipt = await agent.dispatch('wait');

		const controller = new AbortController();
		const reading = agent.read(receipt, { signal: controller.signal });
		const reason = new Error('stop reading');
		controller.abort(reason);
		await expect(reading).rejects.toBe(reason);
		release();

		await expect(agent.read(receipt)).resolves.toMatchObject({ status: 'done', text: 'late' });
	});

	it('shows the tool calls in an init() client view when the agent called a tool', async () => {
		const provider = createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('refund', { order: '7' }), { stopReason: 'toolUse' }),
			fauxAssistantMessage('Refunded.'),
		]);
		function Support() {
			useModel(model);
			useTool(
				defineTool({
					name: 'refund',
					description: 'Refund an order',
					input: v.object({ order: v.string() }),
					run: () => 'refunded',
				}),
			);
			return 'Refund orders with the refund tool.';
		}
		flue = await start({ agents: [Support], providers: [provider] });

		const agent = init(Support, { id: 'eval-1' });
		await agent.read(await agent.dispatch('refund order 7'));
		const view = await agent.view();

		const messages = view.entries.flatMap((entry) => entry.model ?? []);
		expect(messages).toContainEqual(
			expect.objectContaining({ role: 'toolResult', toolName: 'refund', isError: false }),
		);
	});

	it('rejects with a FlueApiError of type agent_instance_not_found when reading a missing instance', async () => {
		const provider = createProvider();
		function Chat() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], providers: [provider] });

		const error = await init(Chat, { id: 'nobody' })
			.read(1)
			.catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(FlueApiError);
		expect(error).toMatchObject({ status: 404, type: 'agent_instance_not_found' });
	});

	it('continues the conversation when restarted over the same sqlite directory', async () => {
		const provider = createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-node-runtime-'));
		dirs.push(dir);
		let secondTurnMessages = 0;
		faux.setResponses([
			fauxAssistantMessage('first'),
			(context) => {
				secondTurnMessages = context.messages.length;
				return fauxAssistantMessage('second');
			},
		]);
		function Memo() {
			useModel(model);
			return '';
		}

		flue = await start({ agents: [Memo], db: sqlite(dir), providers: [provider] });
		const before = init(Memo, { id: 'm' });
		await before.read(await before.dispatch('one'));
		await flue.stop();

		flue = await start({ agents: [Memo], db: sqlite(dir), providers: [provider] });
		const after = init(Memo, { id: 'm' });
		const reply = await after.read(await after.dispatch('two'));

		expect(reply.text).toBe('second');
		expect(secondTurnMessages).toBe(3);
	});

	it('settles a submission done after a restart when the runtime stopped while a tool ran', async () => {
		const provider = createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-node-runtime-'));
		dirs.push(dir);
		let entered: () => void = () => {};
		const enteredTool = new Promise<void>((resolve) => {
			entered = resolve;
		});
		faux.setResponses([fauxAssistantMessage(fauxToolCall('wait', {}), { stopReason: 'toolUse' })]);
		function Waiter() {
			useModel(model);
			useTool(
				defineTool({
					name: 'wait',
					description: 'Wait until aborted',
					input: v.object({}),
					run: ({ context }) =>
						new Promise<string>((_resolve, reject) => {
							entered();
							context.abortSignal?.addEventListener('abort', () =>
								reject(context.abortSignal?.reason),
							);
						}),
				}),
			);
			return '';
		}
		flue = await start({ agents: [Waiter], db: sqlite(dir), providers: [provider] });
		const receipt = await init(Waiter, { id: 'w' }).dispatch('wait');
		await enteredTool;
		await flue.stop();

		faux.setResponses([fauxAssistantMessage('resumed')]);
		flue = await start({ agents: [Waiter], db: sqlite(dir), providers: [provider] });
		const reply = await init(Waiter, { id: 'w' }).read(receipt);

		expect(reply).toMatchObject({ status: 'done', text: 'resumed' });
	});

	it('runs tools in the async context of the dispatching request when sequential requests reach one instance', async () => {
		const provider = createProvider();
		const request = new AsyncLocalStorage<string>();
		const seen: (string | undefined)[] = [];
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('first'),
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('second'),
		]);
		function Probe() {
			useModel(model);
			useTool(
				defineTool({
					name: 'probe',
					description: 'Probe',
					input: v.object({}),
					run: () => {
						seen.push(request.getStore());
						return 'ok';
					},
				}),
			);
			return '';
		}
		flue = await start({ agents: [Probe], providers: [provider] });

		for (const id of ['request-a', 'request-b']) {
			await request.run(id, async () => {
				const agent = init(Probe, { id: 'p' });
				await agent.read(await agent.dispatch('go'));
			});
			// Pi resolves a reply before it has published the rest of the commits
			// stored with it, a macrotask apart; a submission admitted meanwhile is
			// stored and scheduled by that commit flight, in its async context.
			// Requests arriving over the network are always further apart.
			await new Promise((resolve) => setTimeout(resolve, 0));
		}

		expect(seen).toEqual(['request-a', 'request-b']);
	});

	it('fails with agent_render_failed over HTTP and the SDK when a restarted instance with live work cannot render', async () => {
		const provider = createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-node-runtime-'));
		dirs.push(dir);
		let entered: () => void = () => {};
		const enteredTool = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release: () => void = () => {};
		faux.setResponses([fauxAssistantMessage(fauxToolCall('wait', {}), { stopReason: 'toolUse' })]);
		let broken = false;
		function Waiter() {
			if (broken) throw new Error('render broke');
			useModel(model);
			useTool(
				defineTool({
					name: 'wait',
					description: 'Wait',
					input: v.object({}),
					run: async () => {
						entered();
						await new Promise<void>((resolve) => {
							release = resolve;
						});
						throw new Error('process went away');
					},
				}),
			);
			return '';
		}
		flue = await start({ agents: [Waiter], db: sqlite(dir), providers: [provider] });
		const receipt = await init(Waiter, { id: 'w' }).dispatch('wait');
		await enteredTool;
		// Stop while the tool is mid-run: the run stays live in storage.
		const stopping = flue.stop();
		release();
		await stopping;

		broken = true;
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		flue = await start({ agents: [Waiter], db: sqlite(dir), providers: [provider] });
		const response = await createAgentRouter(Waiter).request('/w');
		const error = await init(Waiter, { id: 'w' })
			.read(receipt)
			.catch((caught: unknown) => caught);
		const log = logged.mock.calls.map((call) => String(call[0])).join('\n');
		logged.mockRestore();

		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({
			error: { type: 'agent_render_failed', meta: { agent: 'Waiter' } },
		});
		expect(error).toBeInstanceOf(FlueApiError);
		expect(error).toMatchObject({ status: 500, type: 'agent_render_failed' });
		expect(log).toContain('render broke');
	});

	it('rejects a dispatch with agent_render_failed when the agent throws while rendering', async () => {
		const provider = createProvider();
		function Broken() {
			throw new Error('render broke');
		}
		flue = await start({ agents: [Broken], providers: [provider] });
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const error = await init(Broken, { id: 'b' })
			.dispatch('go')
			.catch((caught: unknown) => caught);
		logged.mockRestore();

		expect(error).toBeInstanceOf(FlueApiError);
		expect(error).toMatchObject({ status: 500, type: 'agent_render_failed' });
	});
});

describe('assembleNodeAgentRuntime()', () => {
	it('closes an idle instance and continues its conversation on the next contact when the idle period passes', async () => {
		const provider = createProvider();
		setProvider(provider);
		const dir = await mkdtemp(join(tmpdir(), 'flue-node-runtime-'));
		dirs.push(dir);
		const events: string[] = [];
		const storage = recordingStorage(sqlite(dir), events);
		let secondTurnMessages = 0;
		faux.setResponses([
			fauxAssistantMessage('first'),
			(context) => {
				secondTurnMessages = context.messages.length;
				return fauxAssistantMessage('second');
			},
		]);
		function Memo() {
			useModel(model);
			return '';
		}
		assembled = assembleNodeAgentRuntime({
			agents: [{ agentName: 'Memo', agent: Memo }],
			storage,
			idleCloseMs: 20,
		});

		const agent = init(Memo, { id: 'm' });
		await agent.read(await agent.dispatch('one'));
		await expect.poll(() => events).toEqual(['open m', 'close m', 'closed m']);
		const reply = await agent.read(await agent.dispatch('two'));

		expect(events).toEqual(['open m', 'close m', 'closed m', 'open m']);
		expect(reply.text).toBe('second');
		expect(secondTurnMessages).toBe(3);
	});

	it('keeps a memory() instance when it reopens after an idle close', async () => {
		const provider = createProvider();
		setProvider(provider);
		let secondTurnMessages = 0;
		faux.setResponses([
			fauxAssistantMessage('first'),
			(context) => {
				secondTurnMessages = context.messages.length;
				return fauxAssistantMessage('second');
			},
		]);
		function Memo() {
			useModel(model);
			return '';
		}
		const events: string[] = [];
		assembled = assembleNodeAgentRuntime({
			agents: [{ agentName: 'Memo', agent: Memo }],
			storage: recordingStorage(memory(), events),
			idleCloseMs: 20,
		});

		const agent = init(Memo, { id: 'm' });
		await agent.read(await agent.dispatch('one'));
		await expect.poll(() => events).toEqual(['open m', 'close m', 'closed m']);
		const reply = await agent.read(await agent.dispatch('two'));

		expect(events).toEqual(['open m', 'close m', 'closed m', 'open m']);
		expect(reply.text).toBe('second');
		expect(secondTurnMessages).toBe(3);
	});

	it('serves a request that arrives during an idle close from the instance reopened after the close', async () => {
		const provider = createProvider();
		setProvider(provider);
		let secondTurnMessages = 0;
		faux.setResponses([
			fauxAssistantMessage('first'),
			(context) => {
				secondTurnMessages = context.messages.length;
				return fauxAssistantMessage('second');
			},
		]);
		function Memo() {
			useModel(model);
			return '';
		}
		let finishClose: () => void = () => {};
		const closeHeld = new Promise<void>((resolve) => {
			finishClose = resolve;
		});
		const events: string[] = [];
		assembled = assembleNodeAgentRuntime({
			agents: [{ agentName: 'Memo', agent: Memo }],
			storage: recordingStorage(memory(), events, () => closeHeld),
			idleCloseMs: 20,
		});

		const agent = init(Memo, { id: 'm' });
		await agent.read(await agent.dispatch('one'));
		await expect.poll(() => events).toEqual(['open m', 'close m']);
		const dispatching = agent.dispatch('two');
		// Nothing observable happens while the request waits for the close, so
		// give it time to reach the runtime before the close finishes.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(events).toEqual(['open m', 'close m']);
		finishClose();
		const reply = await agent.read(await dispatching);

		expect(events).toEqual(['open m', 'close m', 'closed m', 'open m']);
		expect(reply.text).toBe('second');
		expect(secondTurnMessages).toBe(3);
	});

	it('keeps an instance open when its run outlasts the idle period', async () => {
		const provider = createProvider();
		setProvider(provider);
		const db = memory();
		const opened: string[] = [];
		const storage: FlueStorage = {
			open: (address) => {
				opened.push(address.id);
				return db.open(address);
			},
			exists: (address) => db.exists(address),
		};
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		faux.setResponses([
			async () => {
				await held;
				return fauxAssistantMessage('late');
			},
		]);
		function Slow() {
			useModel(model);
			return '';
		}
		assembled = assembleNodeAgentRuntime({
			agents: [{ agentName: 'Slow', agent: Slow }],
			storage,
			idleCloseMs: 20,
		});

		const agent = init(Slow, { id: 's' });
		const receipt = await agent.dispatch('wait');
		await new Promise((resolve) => setTimeout(resolve, 100));
		release();
		const reply = await agent.read(receipt);

		expect(reply).toMatchObject({ status: 'done', text: 'late' });
		expect(opened).toEqual(['s']);
	});

	it('keeps an instance open when an event stream watches it through the idle period', async () => {
		const provider = createProvider();
		setProvider(provider);
		const db = memory();
		const opened: string[] = [];
		const storage: FlueStorage = {
			open: (address) => {
				opened.push(address.id);
				return db.open(address);
			},
			exists: (address) => db.exists(address),
		};
		faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('streamed')]);
		function Chat() {
			useModel(model);
			return '';
		}
		assembled = assembleNodeAgentRuntime({
			agents: [{ agentName: 'Chat', agent: Chat }],
			storage,
			idleCloseMs: 20,
		});
		const agent = init(Chat, { id: 'watch' });
		await agent.read(await agent.dispatch('one'));

		const controller = new AbortController();
		const views: ConversationView[] = [];
		for await (const view of agent.watch({ signal: controller.signal })) {
			views.push(view);
			if (views.length === 1) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				await agent.dispatch('two');
			} else if (
				view.docs['pi.live']?.run === undefined &&
				JSON.stringify(view.entries).includes('streamed')
			) {
				controller.abort();
			}
		}

		expect(JSON.stringify(views.at(-1)?.entries)).toContain('streamed');
		expect(opened).toEqual(['watch']);
	});
});

describe('createAgentRouter()', () => {
	it('admits a POST with 202 and serves the settled reply when the submission is awaited', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('hi there')]);
		function Chat() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], db: memory(), providers: [provider] });
		const router = createAgentRouter(Chat);

		const posted = await router.request('/c1', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: { kind: 'user', body: 'hello' } }),
		});
		expect(posted.status).toBe(202);
		const receipt = (await posted.json()) as { submissionId: string };

		const settled = await router.request(`/c1/submissions/${receipt.submissionId}?wait=5`);
		expect(settled.status).toBe(200);
		expect(await settled.json()).toMatchObject({
			submissionId: receipt.submissionId,
			status: 'done',
			text: 'hi there',
		});
	});

	it('delivers a bare string message as a user message when the POST body names it as message', async () => {
		const provider = createProvider();
		let modelSaw = '';
		faux.setResponses([
			(context) => {
				modelSaw = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('hi there');
			},
		]);
		function Chat() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], db: memory(), providers: [provider] });
		const router = createAgentRouter(Chat);

		const posted = await router.request('/c1', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: 'hello from a string' }),
		});
		expect(posted.status).toBe(202);
		const receipt = (await posted.json()) as { submissionId: string };

		const settled = await router.request(`/c1/submissions/${receipt.submissionId}?wait=5`);
		expect(await settled.json()).toMatchObject({ status: 'done', text: 'hi there' });
		expect(modelSaw).toContain('hello from a string');
	});

	it('responds 400 invalid_request and opens no storage when the attachments together exceed the image data limit', async () => {
		const provider = createProvider();
		function Chat() {
			useModel(model);
			return '';
		}
		const db = memory();
		const opens = vi.spyOn(db, 'open');
		flue = await start({ agents: [Chat], providers: [provider], db });
		const router = createAgentRouter(Chat);
		// Each attachment is within the limit (4,718,592 base64 characters); the two together are not.
		const png = `iVBORw0KGgo${'A'.repeat(3 * 1024 * 1024 - 11)}`;

		const response = await router.request('/c1', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				message: {
					kind: 'user',
					body: 'two screenshots',
					attachments: [
						{ type: 'image', mimeType: 'image/png', data: png },
						{ type: 'image', mimeType: 'image/png', data: png },
					],
				},
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: { type: 'invalid_request' } });
		expect(opens).not.toHaveBeenCalled();
	});

	it('admits a single attachment of the full image data limit and rejects one past it with 400 invalid_request', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('seen')]);
		function Chat() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], providers: [provider], db: memory() });
		const router = createAgentRouter(Chat);
		const post = (id: string, data: string) =>
			router.request(`/${id}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					message: {
						kind: 'user',
						body: 'one screenshot',
						attachments: [{ type: 'image', mimeType: 'image/png', data }],
					},
				}),
			});

		// 4,718,592 base64 characters is the documented limit on a message's image data.
		const atLimit = await post('c1', `iVBORw0KGgo${'A'.repeat(4_718_592 - 11)}`);
		expect(atLimit.status).toBe(202);
		const overLimit = await post('c2', `iVBORw0KGgo${'A'.repeat(4_718_596 - 11)}`);
		expect(overLimit.status).toBe(400);
		expect(await overLimit.json()).toMatchObject({ error: { type: 'invalid_request' } });
	});

	it('responds 413 payload_too_large and opens no storage when the body exceeds the byte limit', async () => {
		const provider = createProvider();
		function Chat() {
			useModel(model);
			return '';
		}
		const db = memory();
		const opens = vi.spyOn(db, 'open');
		flue = await start({ agents: [Chat], providers: [provider], db });
		const router = createAgentRouter(Chat);

		const response = await router.request('/c1', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: { kind: 'user', body: 'x'.repeat(11 * 1024 * 1024) } }),
		});

		expect(response.status).toBe(413);
		expect(await response.json()).toMatchObject({
			error: { type: 'payload_too_large', meta: { limit: 10 * 1024 * 1024 } },
		});
		expect(opens).not.toHaveBeenCalled();
	});

	it('rejects with AgentNotRegisteredError when init() addresses an agent the runtime does not serve', async () => {
		const provider = createProvider();
		function Chat() {
			useModel(model);
			return '';
		}
		function Stray() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], providers: [provider] });

		const error = await init(Stray, { id: 'c1' })
			.dispatch('hello')
			.catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AgentNotRegisteredError);
		expect(error).toMatchObject({
			type: 'agent_not_registered',
			agent: 'Stray',
			dev: expect.stringContaining("Export it from a 'use agent' module"),
		});
	});

	it('folds the commits a client fell behind on into fewer frames when it does not read', async () => {
		const provider = createProvider();
		const answer = () => {
			faux.appendResponses([answer]);
			return fauxAssistantMessage('ok');
		};
		faux.setResponses([answer]);
		function Chat() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], providers: [provider] });
		const agent = init(Chat, { id: 'slow' });
		await agent.read(await agent.dispatch('first'));

		const controller = new AbortController();
		const response = await createAgentRouter(Chat).request('/slow', {
			headers: { accept: 'text/event-stream' },
			signal: controller.signal,
		});
		// Many commits while the client reads nothing; the watch folds them.
		for (let index = 0; index < 40; index += 1) {
			await agent.read(await agent.dispatch(`message ${index}`));
		}
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let text = '';
		while (!text.includes('message 39')) {
			const { value } = await reader.read();
			text += decoder.decode(value, { stream: true });
		}
		controller.abort();
		await reader.cancel();

		const events = [...text.matchAll(/^event: (\w+)$/gm)].map((match) => match[1]);
		expect(events[0]).toBe('view');
		expect(events.length).toBeLessThan(40);
	});

	it('sends the flue-protocol version header when answering both success and error responses', async () => {
		const provider = createProvider();
		function Chat() {
			useModel(model);
			return '';
		}
		flue = await start({ agents: [Chat], providers: [provider] });
		const router = createAgentRouter(Chat);

		const aborted = await router.request('/nobody/abort', { method: 'POST' });
		const missing = await router.request('/nobody');

		expect(aborted.status).toBe(200);
		expect(aborted.headers.get('flue-protocol')).toBe('1');
		expect(missing.status).toBe(404);
		expect(missing.headers.get('flue-protocol')).toBe('1');
	});
});
