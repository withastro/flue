import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
} from '@earendil-works/pi-ai';
import {
	type ConversationView,
	defineExtension,
	hook,
	type LiveState,
	MemoryStorage,
	ToolTask,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { conversationMessages } from '@flue/sdk';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { InvalidRequestError, PayloadTooLargeError } from '../src/errors.ts';
import { FlueInstance } from '../src/instance.ts';
import {
	useAgentFinish,
	useAgentStart,
	useResponseFinish,
	useResponseStart,
} from '../src/lifecycle.ts';
import { setProvider, useModel } from '../src/model.ts';
import { local } from '../src/node/local.ts';
import { useExtension, useInstruction } from '../src/render.ts';
import { onReport } from '../src/report.ts';
import type { SandboxFactory } from '../src/sandbox.ts';
import { useSandbox } from '../src/sandbox.ts';
import {
	useDataWriter,
	useDelivery,
	useDispatch,
	useInitialData,
	usePersistentState,
} from '../src/state.ts';
import { defineTool, useTool } from '../src/tool.ts';
import type { AgentProps, DispatchReceipt } from '../src/types.ts';

let faux: FauxProviderHandle;
let model: string;
const dirs: string[] = [];

function createProvider(): void {
	faux = fauxProvider({ provider: `pi-spike-${crypto.randomUUID()}` });
	setProvider(faux.provider);
	model = `${faux.provider.id}/${faux.getModel().id}`;
}

/** The root conversation's current view. */
async function viewOf(instance: FlueInstance): Promise<ConversationView> {
	const watch = await instance.root.watch(BACKGROUND_CONTEXT);
	await watch.stop();
	return watch.value;
}

/** The instance's first live state that satisfies `ready`, polled for up to a second. */
async function liveWhen(
	instance: FlueInstance,
	ready: (live: LiveState) => boolean,
): Promise<LiveState> {
	for (let attempt = 0; ; attempt++) {
		const live = ((await viewOf(instance)).docs['pi.live'] ?? {}) as LiveState;
		if (ready(live) || attempt === 100) return live;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Deliver one message and wait for the answer text. */
async function prompt(instance: FlueInstance, message: string): Promise<string> {
	const receipt = await instance.submit({ kind: 'user', body: message });
	const reply = await instance.read(receipt.submissionId);
	expect(reply.status).toBe('done');
	return reply.text;
}

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const increment = defineTool({
	name: 'increment',
	description: 'Add one to the counter',
	input: v.object({}),
	structuredOutput: v.number(),
	run: () => ({ structuredOutput: 0 }),
});

describe('FlueInstance', () => {
	it('puts the returned instruction and then useInstruction() contributions in call order in the system prompt when the agent renders', async () => {
		createProvider();
		let systemPrompt = '';
		faux.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				return fauxAssistantMessage('Paris.');
			},
		]);
		function useBrevity() {
			useInstruction('Answer in one word.');
		}
		function Geo({ id }: AgentProps) {
			useModel(model);
			useInstruction('Prefer capitals.');
			useBrevity();
			return `You are the geography assistant for ${id}.`;
		}
		const instance = await FlueInstance.open({
			agent: Geo,
			agentName: 'geo',
			id: 'geo-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Capital of France?')).toBe('Paris.');
		const order = [
			'You are the geography assistant for geo-1.',
			'Prefer capitals.',
			'Answer in one word.',
		].map((part) => systemPrompt.indexOf(part));
		expect(order.every((index) => index >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		await instance.close();
	});

	it('requests the useModel() thinking level when the model supports reasoning', async () => {
		faux = fauxProvider({
			provider: `pi-spike-${crypto.randomUUID()}`,
			models: [{ id: 'thinker', reasoning: true }],
		});
		setProvider(faux.provider);
		const requested: unknown[] = [];
		faux.setResponses([
			(_context, options) => {
				requested.push(options?.reasoning);
				return fauxAssistantMessage('ok');
			},
		]);
		function Thinker() {
			useModel(`${faux.provider.id}/thinker`, { thinkingLevel: 'high' });
			return 'Think hard.';
		}
		const instance = await FlueInstance.open({
			agent: Thinker,
			agentName: 'thinker',
			id: 'thinker-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('ok');
		expect(requested).toEqual(['high']);
		await instance.close();
	});

	it('shows the next request the new state and the tool it enables when a tool writes state', async () => {
		createProvider();
		const prompts: string[] = [];
		const offered: string[][] = [];
		faux.setResponses([
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage(fauxToolCall('increment', {}), { stopReason: 'toolUse' });
			},
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage('done');
			},
		]);
		function Counter() {
			useModel(model);
			const [count, setCount] = usePersistentState('count', 0);
			useTool({
				...increment,
				run: () => {
					setCount((previous) => previous + 1);
					return { structuredOutput: count + 1 };
				},
			});
			if (count > 0) {
				useTool(
					defineTool({ name: 'reset', description: 'Reset', input: v.object({}), run: () => 'ok' }),
				);
			}
			return `Count is ${count}.`;
		}
		const instance = await FlueInstance.open({
			agent: Counter,
			agentName: 'counter',
			id: 'counter-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(instance.state()).toEqual({ count: 1 });
		expect(prompts[0]).toContain('Count is 0.');
		expect(prompts[1]).toContain('Count is 1.');
		expect(offered[0]).toEqual(['increment']);
		expect(offered[1]).toEqual(['increment', 'reset']);
		await instance.close();
	});

	it('keeps the last good instructions and tools when a render during the run throws', async () => {
		createProvider();
		let systemPrompt = '';
		let offered: string[] = [];
		let toolResult = '';
		faux.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				offered = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(fauxToolCall('lookup', {}), { stopReason: 'toolUse' });
			},
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('done');
			},
		]);
		let broken = false;
		const renderError = new Error('render broke');
		function Lookup() {
			if (broken) throw renderError;
			useModel(model);
			useTool(
				defineTool({
					name: 'lookup',
					description: 'Look up',
					input: v.object({}),
					run: () => 'found',
				}),
			);
			// Every render after this message's admission throws.
			useAgentStart(() => {
				broken = true;
			});
			return 'Lookup agent.';
		}
		const reports: unknown[] = [];
		onReport((report) => reports.push(report.error));
		const instance = await FlueInstance.open({
			agent: Lookup,
			agentName: 'lookup',
			id: 'lookup-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(systemPrompt).toContain('Lookup agent.');
		expect(offered).toEqual(['lookup']);
		expect(toolResult).toContain('found');
		expect(reports).toContain(renderError);
		await instance.close();
	});

	it('fails to open and resumes nothing when the agent function of a created instance throws', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-spike-'));
		dirs.push(dir);
		const file = join(dir, 'instance.sqlite');
		let entered: (() => void) | undefined;
		const enteredTool = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release: (() => void) | undefined;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('wait', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('after restart'),
		]);
		let broken = false;
		const renderError = new Error('render broke');
		function Waiter() {
			if (broken) throw renderError;
			useModel(model);
			useTool(
				defineTool({
					name: 'wait',
					description: 'Wait',
					input: v.object({}),
					run: async () => {
						entered?.();
						await new Promise<void>((resolve) => {
							release = resolve;
						});
						throw new Error('process went away');
					},
				}),
			);
			return 'Waiter.';
		}
		const options = { agent: Waiter, agentName: 'waiter', id: 'waiter-1' };
		const first = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		await first.submit({ kind: 'user', body: 'wait' });
		await enteredTool;
		// Close while the tool is mid-run: the run stays live in storage.
		const closing = first.close();
		release?.();
		await closing;

		broken = true;
		onReport(() => {});
		const opening = FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		await expect(opening).rejects.toMatchObject({
			type: 'agent_render_failed',
			cause: renderError,
		});
		expect(faux.state.callCount).toBe(1);
	});

	it('answers with the newly rendered model when a tool changes the model mid-run', async () => {
		createProvider();
		const first = faux;
		const firstModel = model;
		const second = fauxProvider({ provider: `pi-spike-second-${crypto.randomUUID()}` });
		setProvider(second.provider);
		const secondModel = `${second.provider.id}/${second.getModel().id}`;
		first.setResponses([
			fauxAssistantMessage(fauxToolCall('escalate', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('From the first model.'),
		]);
		second.setResponses([fauxAssistantMessage('From the second model.')]);
		function Escalating() {
			const [escalated, setEscalated] = usePersistentState('escalated', false);
			useModel(escalated ? secondModel : firstModel);
			useTool(
				defineTool({
					name: 'escalate',
					description: 'Switch to the stronger model',
					input: v.object({}),
					run: () => {
						setEscalated(true);
						return 'escalated';
					},
				}),
			);
			return '';
		}
		const instance = await FlueInstance.open({
			agent: Escalating,
			agentName: 'escalating',
			id: 'escalating-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('From the second model.');
		await instance.close();
	});

	it('continues the run with the appended signal when a useAgentFinish callback appends one on yield', async () => {
		createProvider();
		const seen: string[] = [];
		faux.setResponses([
			fauxAssistantMessage('draft'),
			(context) => {
				const last = context.messages.at(-1);
				seen.push(JSON.stringify(last?.content));
				return fauxAssistantMessage('final');
			},
		]);
		function Reviewer() {
			useModel(model);
			const [checked, setChecked] = usePersistentState('checked', false);
			useAgentFinish((ctx) => {
				if (checked) return;
				setChecked(true);
				ctx.append({ kind: 'signal', type: 'review', body: 'Double-check your answer.' });
			});
			return 'Be careful.';
		}
		const instance = await FlueInstance.open({
			agent: Reviewer,
			agentName: 'reviewer',
			id: 'reviewer-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'answer')).toBe('final');
		expect(seen[0]).toContain('Double-check your answer.');
		expect(seen[0]).toContain('signal type=');
		expect(instance.state()).toEqual({ checked: true });
		await instance.close();
	});

	it('commits neither the guard nor the signal of a useAgentFinish callback when a useResponseFinish callback throws', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('answered')]);
		function Reminder() {
			useModel(model);
			const [reminded, setReminded] = usePersistentState('reminded', false);
			useAgentFinish(({ append }) => {
				if (reminded) return;
				setReminded(true);
				append({ kind: 'signal', type: 'reminder', body: 'Post your answer.' });
			});
			useResponseFinish(() => {
				throw new Error('metadata failed');
			});
			return 'Reminder.';
		}
		const reported: unknown[] = [];
		onReport((report) => reported.push(report.error));
		const instance = await FlueInstance.open({
			agent: Reminder,
			agentName: 'reminder',
			id: 'reminder-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'answer' });
		expect(await instance.read(receipt.submissionId)).toMatchObject({
			status: 'done',
			text: 'answered',
		});
		expect(instance.state()).toEqual({});
		expect(reported).not.toHaveLength(0);
		await instance.close();
	});

	it('shows useAgentFinish the tool results from earlier in the response when the agent called a tool', async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('post_message', { text: 'hi' }), { stopReason: 'toolUse' }),
			fauxAssistantMessage('done'),
		]);
		const seen: string[][] = [];
		function Poster() {
			useModel(model);
			useTool(
				defineTool({
					name: 'post_message',
					description: 'Post a message',
					input: v.object({ text: v.string() }),
					run: () => 'posted',
				}),
			);
			useAgentFinish(({ response, append }) => {
				seen.push(response.messages.map((message) => message.role));
				const posted = response.messages.some(
					(message) =>
						message.role === 'toolResult' &&
						message.toolName === 'post_message' &&
						!message.isError,
				);
				if (!posted) append({ kind: 'signal', type: 'reminder', body: 'Post your answer.' });
			});
			return 'Post answers with post_message.';
		}
		const instance = await FlueInstance.open({
			agent: Poster,
			agentName: 'poster',
			id: 'poster-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'say hi')).toBe('done');
		// One yield, no continuation: the finish hook saw the post and the answer last.
		expect(seen).toHaveLength(1);
		expect(seen[0]?.[0]).toBe('user');
		expect(seen[0]).toContain('toolResult');
		expect(seen[0]?.at(-1)).toBe('assistant');
		await instance.close();
	});

	it('blocks an agent tool call when a useExtension beforeTool hook blocks it', async () => {
		createProvider();
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('increment', {}), { stopReason: 'toolUse' }),
			(context) => {
				const last = context.messages.at(-1);
				toolResult = JSON.stringify(last?.content);
				return fauxAssistantMessage('blocked');
			},
		]);
		const Guard = defineExtension({
			name: 'guard',
			hooks: [hook(ToolTask, { beforeTool: () => ({ block: 'Not allowed here' }) })],
		});
		let ran = false;
		function Guarded() {
			useModel(model);
			useExtension(Guard);
			useTool({
				...increment,
				run: () => {
					ran = true;
					return { structuredOutput: 1 };
				},
			});
			return 'Guarded agent.';
		}
		const instance = await FlueInstance.open({
			agent: Guarded,
			agentName: 'guarded',
			id: 'guarded-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('blocked');
		expect(ran).toBe(false);
		expect(toolResult).toContain('Not allowed here');
		await instance.close();
	});
});

describe('FlueInstance submit()', () => {
	it('records creation data for useInitialData() when the first send creates the instance', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two')]);
		const seen: unknown[] = [];
		function Seeded() {
			useModel(model);
			seen.push(useInitialData());
			return 'Seeded.';
		}
		Seeded.initialData = v.object({ order: v.number() });
		const instance = await FlueInstance.open({
			agent: Seeded,
			agentName: 'seeded',
			id: 'seeded-1',
			storage: new MemoryStorage(),
		});
		const first = await instance.submit(
			{ kind: 'user', body: 'hi' },
			{ initialData: { order: 7 } },
		);
		await instance.read(first.submissionId);
		const second = await instance.submit(
			{ kind: 'user', body: 'again' },
			{ initialData: { order: 99 } },
		);
		await instance.read(second.submissionId);
		expect(seen.at(-1)).toEqual({ order: 7 });
		await instance.close();
	});

	it("rejects with PayloadTooLargeError and admits nothing when the message's record exceeds the storage's record limit", async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('small one')]);
		function Echo() {
			useModel(model);
			return 'Echo.';
		}
		const instance = await FlueInstance.open({
			agent: Echo,
			agentName: 'echo',
			id: 'echo-limit',
			storage: new MemoryStorage(),
			maxRecordBytes: 10_000,
		});

		// 6,000 characters of text fit the limit once, but the entry stores the text twice.
		const error = await instance
			.submit({ kind: 'user', body: 'a'.repeat(6_000) })
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PayloadTooLargeError);
		expect(error).toMatchObject({ status: 413, limit: 10_000 });
		expect(instance.created).toBe(false);

		const receipt = await instance.submit({ kind: 'user', body: 'small' });
		expect((await instance.read(receipt.submissionId)).text).toBe('small one');
		await instance.close();
	});

	it('rejects creation data that does not match the agent schema when creating', async () => {
		createProvider();
		function Seeded() {
			useModel(model);
			return 'Seeded.';
		}
		Seeded.initialData = z.object({ order: z.number() });
		const instance = await FlueInstance.open({
			agent: Seeded,
			agentName: 'seeded',
			id: 'seeded-2',
			storage: new MemoryStorage(),
		});
		await expect(
			instance.submit({ kind: 'user', body: 'hi' }, { initialData: { order: 'x' } }),
		).rejects.toBeInstanceOf(InvalidRequestError);
		await instance.close();
	});

	it('leaves no instance when a creating send is rejected by useAgentStart', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('created')]);
		const seen: unknown[] = [];
		function Guarded() {
			useModel(model);
			const seed = useInitialData<{ order: number }>();
			seen.push(seed);
			useAgentStart(() => {
				if (seed.order === 1) throw new Error('order 1 is not accepted');
			});
			return 'Guarded.';
		}
		Guarded.initialData = v.object({ order: v.number() });
		const instance = await FlueInstance.open({
			agent: Guarded,
			agentName: 'guarded',
			id: 'guarded-1',
			storage: new MemoryStorage(),
		});
		await expect(
			instance.submit({ kind: 'user', body: 'hi' }, { initialData: { order: 1 } }),
		).rejects.toThrow('order 1 is not accepted');
		expect(instance.created).toBe(false);
		const created = await instance.submit(
			{ kind: 'user', body: 'hi' },
			{ initialData: { order: 2 } },
		);
		expect(instance.created).toBe(true);
		expect((await instance.read(created.submissionId)).text).toBe('created');
		expect(seen.at(-1)).toEqual({ order: 2 });
		await instance.close();
	});

	it('commits no useAgentStart writes and delivers the signal on retry when a later callback rejects the send', async () => {
		createProvider();
		let lastUser = '';
		faux.setResponses([
			fauxAssistantMessage('created'),
			(context) => {
				lastUser = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('noted');
			},
		]);
		let rejectNext = false;
		function Intake() {
			useModel(model);
			const [noted, setNoted] = usePersistentState('noted', false);
			const delivery = useDelivery();
			useAgentStart(({ append }) => {
				if (noted || delivery.body !== 'note') return;
				setNoted(true);
				append({ kind: 'signal', type: 'note', body: 'Queued note 7.' });
			});
			useAgentStart(() => {
				if (rejectNext) {
					rejectNext = false;
					throw new Error('briefly unavailable');
				}
			});
			return 'Intake.';
		}
		const instance = await FlueInstance.open({
			agent: Intake,
			agentName: 'intake',
			id: 'intake-1',
			storage: new MemoryStorage(),
		});
		await prompt(instance, 'hello');
		rejectNext = true;
		await expect(
			instance.submit({ kind: 'user', body: 'note' }, { requestId: 'note-7' }),
		).rejects.toThrow('briefly unavailable');
		expect(instance.state()).toEqual({});
		const retried = await instance.submit({ kind: 'user', body: 'note' }, { requestId: 'note-7' });
		expect((await instance.read(retried.submissionId)).text).toBe('noted');
		expect(lastUser).toContain('Queued note 7.');
		expect(instance.state()).toEqual({ noted: true });
		await instance.close();
	});

	it('runs useAgentStart once when two sends with the same request id race', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('once')]);
		let starts = 0;
		function Counted() {
			useModel(model);
			useAgentStart(async () => {
				starts += 1;
				await new Promise((resolve) => setTimeout(resolve, 5));
			});
			return 'Counted.';
		}
		const instance = await FlueInstance.open({
			agent: Counted,
			agentName: 'counted',
			id: 'counted-1',
			storage: new MemoryStorage(),
		});
		const [a, b] = await Promise.all([
			instance.submit({ kind: 'user', body: 'hi' }, { requestId: 'k' }),
			instance.submit({ kind: 'user', body: 'hi' }, { requestId: 'k' }),
		]);
		expect(b).toEqual({ submissionId: a.submissionId });
		expect(starts).toBe(1);
		await instance.read(a.submissionId);
		await instance.close();
	});

	it('places sends in arrival order when the first send has the slower useAgentStart', async () => {
		createProvider();
		const requests: string[] = [];
		faux.setResponses([
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage('one');
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage('two');
			},
		]);
		let release: (() => void) | undefined;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		function Ordered() {
			useModel(model);
			const delivery = useDelivery();
			useAgentStart(async () => {
				if (delivery.body === 'first-message') await released;
			});
			return 'Ordered.';
		}
		const instance = await FlueInstance.open({
			agent: Ordered,
			agentName: 'ordered',
			id: 'ordered-1',
			storage: new MemoryStorage(),
		});
		const first = instance.submit({ kind: 'user', body: 'first-message' });
		const second = instance.submit({ kind: 'user', body: 'second-message' });
		await new Promise((resolve) => setTimeout(resolve, 10));
		release?.();
		await instance.read((await first).submissionId);
		await instance.read((await second).submissionId);
		const last = requests.at(-1) ?? '';
		expect(last.indexOf('first-message')).toBeGreaterThan(-1);
		expect(last.indexOf('first-message')).toBeLessThan(last.indexOf('second-message'));
		await instance.close();
	});

	it('runs a guarded useAgentStart side effect once when two sends overlap', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two')]);
		let intakes = 0;
		function Intake() {
			useModel(model);
			const [loaded, setLoaded] = usePersistentState('loaded', false);
			useAgentStart(async () => {
				if (loaded) return;
				intakes += 1;
				await new Promise((resolve) => setTimeout(resolve, 5));
				setLoaded(true);
			});
			return 'Intake.';
		}
		const instance = await FlueInstance.open({
			agent: Intake,
			agentName: 'intake',
			id: 'intake-1',
			storage: new MemoryStorage(),
		});
		const [a, b] = await Promise.all([
			instance.submit({ kind: 'user', body: 'one' }),
			instance.submit({ kind: 'user', body: 'two' }),
		]);
		await instance.read(a.submissionId);
		await instance.read(b.submissionId);
		expect(intakes).toBe(1);
		await instance.close();
	});

	it('keeps neither the useAgentStart writes nor the message, and the retry delivers the signal, when the admitting commit fails', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-atomic-admission-'));
		dirs.push(dir);
		const file = join(dir, 'instance.sqlite');
		let lastUser = '';
		faux.setResponses([
			(context) => {
				lastUser = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('created');
			},
		]);
		const seen: unknown[] = [];
		function Intake() {
			useModel(model);
			const [noted, setNoted] = usePersistentState('noted', false);
			seen.push(useInitialData());
			useAgentStart(({ append }) => {
				if (noted) return;
				setNoted(true);
				append({ kind: 'signal', type: 'note', body: 'Queued note 7.' });
			});
			return 'Intake.';
		}
		const options = { agent: Intake, agentName: 'intake', id: 'intake-atomic' };
		// The process goes away as it stores the commit that admits a submission.
		const stored = await openNodeSqliteStorage(file);
		const failing = new Proxy(stored, {
			get(target, key) {
				if (key === 'commit') {
					return (batches: Parameters<typeof stored.commit>[0], ...rest: unknown[]) =>
						batches.some((batch) => batch.some((write) => write.type === 'submission'))
							? Promise.reject(new Error('process went away'))
							: (target.commit as (...args: unknown[]) => unknown)(batches, ...rest);
				}
				const value = Reflect.get(target, key, target);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const first = await FlueInstance.open({ ...options, storage: failing });
		await expect(
			first.submit({ kind: 'user', body: 'note' }, { initialData: { order: 1 } }),
		).rejects.toThrow();
		await first.close().catch(() => {});

		const second = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		expect(second.created).toBe(false);
		expect(second.state()).toEqual({});
		const entries = await second.root.entries({}, 10, undefined, BACKGROUND_CONTEXT);
		expect(entries.items.some((entry) => entry.kind === 'flue.message')).toBe(false);
		const receipt = await second.submit(
			{ kind: 'user', body: 'note' },
			{ initialData: { order: 2 } },
		);
		expect((await second.read(receipt.submissionId)).text).toBe('created');
		expect(lastUser).toContain('Queued note 7.');
		expect(second.state()).toEqual({ noted: true });
		expect(seen.at(-1)).toEqual({ order: 2 });
		await second.close();
	});

	it('renders the delivered message for useDelivery() and shows signals to the model as XML', async () => {
		createProvider();
		let lastUser: unknown;
		faux.setResponses([
			(context) => {
				lastUser = context.messages.at(-1)?.content;
				return fauxAssistantMessage('ok');
			},
		]);
		const deliveries: unknown[] = [];
		function Listener() {
			useModel(model);
			deliveries.push(useDelivery());
			return 'Listener.';
		}
		const instance = await FlueInstance.open({
			agent: Listener,
			agentName: 'listener',
			id: 'listener-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({
			kind: 'signal',
			type: 'github.push',
			body: 'main moved',
			attributes: { repo: 'flue' },
		});
		await instance.read(receipt.submissionId);
		expect(lastUser).toEqual([
			{ type: 'text', text: '<signal type="github.push" repo="flue">\nmain moved\n</signal>' },
		]);
		expect(deliveries.at(-1)).toMatchObject({ kind: 'signal', type: 'github.push' });
		await instance.close();
	});

	it('returns attachments with their data from useDelivery() and the conversation view when a user message carries images', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('ok')]);
		const deliveries: unknown[] = [];
		function Viewer() {
			useModel(model);
			deliveries.push(useDelivery());
			return 'Viewer.';
		}
		const instance = await FlueInstance.open({
			agent: Viewer,
			agentName: 'viewer',
			id: 'viewer-1',
			storage: new MemoryStorage(),
		});
		const message = {
			kind: 'user' as const,
			body: 'two pictures',
			attachments: [
				{
					type: 'image' as const,
					mimeType: 'image/png',
					data: 'iVBORw0KGgoAAAAA',
					filename: 'a.png',
				},
				{ type: 'image' as const, mimeType: 'image/gif', data: 'R0lGODlhAAAA' },
			],
		};
		const receipt = await instance.submit(message);
		await instance.read(receipt.submissionId);

		expect(deliveries.at(-1)).toEqual(message);
		expect(conversationMessages(await viewOf(instance))[0]).toMatchObject({
			type: 'user',
			message,
		});
		await instance.close();
	});

	it('renders the newest delivery for useDelivery() after a restart when compaction cut it from the active transcript', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-delivery-'));
		dirs.push(dir);
		const file = join(dir, 'instance.sqlite');
		faux.setResponses([fauxAssistantMessage('ok'), fauxAssistantMessage('A summary.')]);
		const deliveries: unknown[] = [];
		function Listener() {
			useModel(model, { compaction: { keepRecentTokens: 1 } });
			deliveries.push(useDelivery().body);
			return 'Listener.';
		}
		const options = { agent: Listener, agentName: 'listener', id: 'listener-compact' };
		const first = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		await prompt(first, 'remember me');
		const compaction = await first.root.compact(undefined, BACKGROUND_CONTEXT);
		await first.harness.waitForTask(compaction, BACKGROUND_CONTEXT);
		const active = await first.root.context(BACKGROUND_CONTEXT);
		expect(active.entries.map((entry) => entry.kind)).not.toContain('flue.message');
		await first.close();

		deliveries.length = 0;
		const reports: unknown[] = [];
		onReport((report) => reports.push(report.error));
		const second = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		expect(reports).toEqual([]);
		expect(deliveries.at(-1)).toBe('remember me');
		await second.close();
	});

	it('appends useAgentStart signals to the delivered input when the message arrives', async () => {
		createProvider();
		let lastUser = '';
		faux.setResponses([
			(context) => {
				lastUser = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('ok');
			},
		]);
		function Briefed() {
			useModel(model);
			useAgentStart((ctx) => {
				ctx.append({ kind: 'signal', type: 'brief', body: 'Customer is on the gold plan.' });
			});
			return 'Briefed.';
		}
		const instance = await FlueInstance.open({
			agent: Briefed,
			agentName: 'briefed',
			id: 'briefed-1',
			storage: new MemoryStorage(),
		});
		await prompt(instance, 'hello');
		expect(lastUser).toContain('hello');
		expect(lastUser).toContain('Customer is on the gold plan.');
		await instance.close();
	});
});

describe('FlueInstance read()', () => {
	it('returns data parts and merged start and finish metadata when the agent wrote them', async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('report', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('reported'),
		]);
		function Reporter() {
			useModel(model);
			const write = useDataWriter('chart');
			useResponseStart(() => ({ startedBy: 'reporter' }));
			useResponseFinish(({ metadata, response }) => ({
				finishSaw: metadata.startedBy,
				toolResults: response.messages.filter((message) => message.role === 'toolResult').length,
			}));
			useTool(
				defineTool({
					name: 'report',
					description: 'Report',
					input: v.object({}),
					run: () => {
						write({ points: [1, 2] });
						return 'ok';
					},
				}),
			);
			return 'Reporter.';
		}
		const instance = await FlueInstance.open({
			agent: Reporter,
			agentName: 'reporter',
			id: 'reporter-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'report' });
		const reply = await instance.read(receipt.submissionId);
		expect(reply).toMatchObject({
			status: 'done',
			text: 'reported',
			data: { chart: { points: [1, 2] } },
			metadata: { startedBy: 'reporter', finishSaw: 'reporter', toolResults: 1 },
		});
		await instance.close();
	});

	it('validates data part writes through their schema, and fails a write whose schema validates asynchronously', async () => {
		createProvider();
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall('count', {}), fauxToolCall('slow', {})], {
				stopReason: 'toolUse',
			}),
			(context) => {
				toolResult = JSON.stringify(context.messages.slice(-2));
				return fauxAssistantMessage('counted');
			},
		]);
		const slowSchema = {
			'~standard': {
				version: 1 as const,
				vendor: 'fake',
				validate: async (value: unknown) => ({ value }),
			},
		};
		function Counter() {
			useModel(model);
			const writeCountData = useDataWriter('count', { schema: z.object({ n: z.number() }) });
			const writeSlowData = useDataWriter('slow', { schema: slowSchema });
			useTool({
				name: 'count',
				description: 'Count.',
				run: () => {
					writeCountData({ n: 1 });
					return 'ok';
				},
			});
			useTool({
				name: 'slow',
				description: 'Slow.',
				run: () => {
					writeSlowData({ n: 2 });
					return 'ok';
				},
			});
			return 'Counter.';
		}
		const instance = await FlueInstance.open({
			agent: Counter,
			agentName: 'counter',
			id: 'counter-schema',
			storage: new MemoryStorage(),
		});
		const reply = await instance.read(
			(await instance.submit({ kind: 'user', body: 'go' })).submissionId,
		);
		expect(reply).toMatchObject({ status: 'done', data: { count: { n: 1 } } });
		expect(toolResult).toContain('Data part \\"slow\\" schema validated asynchronously');
		await instance.close();
	});

	it("shows a tool's data part on its running slot when the tool writes and then blocks", async () => {
		createProvider();
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('import', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('imported'),
		]);
		function Importer() {
			useModel(model);
			const writeProgressData = useDataWriter('progress');
			useTool(
				defineTool({
					name: 'import',
					description: 'Import rows',
					input: v.object({}),
					run: async () => {
						writeProgressData({ rows: 50 });
						await blocked;
						writeProgressData({ rows: 100 });
						return 'ok';
					},
				}),
			);
			return 'Importer.';
		}
		const instance = await FlueInstance.open({
			agent: Importer,
			agentName: 'importer',
			id: 'importer-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'import' });
		const live = await liveWhen(instance, (state) => state.tools?.[0]?.details !== undefined);
		expect(live.tools?.[0]?.details).toEqual({ data: { progress: { rows: 50 } } });
		expect(await instance.peek(receipt.submissionId)).toEqual({
			submissionId: receipt.submissionId,
			status: 'placed',
		});
		release?.();
		expect(await instance.read(receipt.submissionId)).toMatchObject({
			status: 'done',
			text: 'imported',
			data: { progress: { rows: 100 } },
		});
		await instance.close();
	});

	it('appends no entry per write and replies with the latest value when a tool writes many times', async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('count', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('counted'),
		]);
		function Counter() {
			useModel(model);
			const writeCountData = useDataWriter('count');
			useTool(
				defineTool({
					name: 'count',
					description: 'Count',
					input: v.object({}),
					run: async () => {
						for (let n = 1; n <= 200; n++) {
							writeCountData({ n });
							if (n % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 5));
						}
						return 'ok';
					},
				}),
			);
			return 'Counter.';
		}
		const instance = await FlueInstance.open({
			agent: Counter,
			agentName: 'counter',
			id: 'counter-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'count' });
		expect((await instance.read(receipt.submissionId)).data).toEqual({ count: { n: 200 } });
		const kinds = (await viewOf(instance)).entries.map((entry) => entry.kind);
		expect(kinds).toEqual([
			'flue.message',
			'pi.system',
			'pi.assistant',
			'pi.tool-result',
			'pi.assistant',
		]);
		await instance.close();
	});

	it('keeps the last committed data part on the tool result when the call is aborted mid-run', async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('import', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('never'),
		]);
		function Importer() {
			useModel(model);
			const writeProgressData = useDataWriter('progress');
			useTool(
				defineTool({
					name: 'import',
					description: 'Import rows',
					input: v.object({}),
					run: ({ context: { abortSignal: signal } }) =>
						new Promise<string>((_resolve, reject) => {
							writeProgressData({ rows: 50 });
							signal?.addEventListener('abort', () => reject(signal.reason));
						}),
				}),
			);
			return 'Importer.';
		}
		const instance = await FlueInstance.open({
			agent: Importer,
			agentName: 'importer',
			id: 'importer-2',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'import' });
		await liveWhen(instance, (live) => live.tools?.[0]?.details !== undefined);
		expect(await instance.abort()).toBe(true);
		expect(await instance.read(receipt.submissionId)).toMatchObject({
			status: 'unanswered',
			reason: 'aborted',
		});
		const result = (await viewOf(instance)).entries.find(
			(entry) => entry.kind === 'pi.tool-result',
		);
		expect(result?.model?.[0]).toMatchObject({
			isError: true,
			details: { data: { progress: { rows: 50 } } },
		});
		await instance.close();
	});

	it('returns the data parts useAgentStart wrote, updated by later writes, when the response is read', async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('lookup', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('found'),
		]);
		function Lookup() {
			useModel(model);
			const writeCaseData = useDataWriter('case');
			const writeCustomerData = useDataWriter('customer');
			useAgentStart(() => {
				writeCaseData({ status: 'loading' });
				writeCustomerData({ name: 'Ada' });
			});
			useTool(
				defineTool({
					name: 'lookup',
					description: 'Look up the case',
					input: v.object({}),
					run: () => {
						writeCaseData({ status: 'open' });
						return 'ok';
					},
				}),
			);
			return 'Lookup.';
		}
		const instance = await FlueInstance.open({
			agent: Lookup,
			agentName: 'lookup',
			id: 'lookup-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'find it' });
		expect((await instance.read(receipt.submissionId)).data).toEqual({
			case: { status: 'open' },
			customer: { name: 'Ada' },
		});
		await instance.close();
	});

	it('answers a message sent while busy with its own response after the running one when whenBusy is omitted', async () => {
		createProvider();
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: (() => void) | undefined;
		const waiting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let followUpRequest = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('wait', {}), { stopReason: 'toolUse' }),
			(context) => {
				expect(JSON.stringify(context.messages)).not.toContain('second');
				return fauxAssistantMessage('first answered');
			},
			(context) => {
				followUpRequest = JSON.stringify(context.messages);
				return fauxAssistantMessage('second answered');
			},
		]);
		function FollowedUp() {
			useModel(model);
			useTool(
				defineTool({
					name: 'wait',
					description: 'Wait',
					input: v.object({}),
					run: async () => {
						entered?.();
						await blocked;
						return 'ok';
					},
				}),
			);
			return 'Followed up.';
		}
		const instance = await FlueInstance.open({
			agent: FollowedUp,
			agentName: 'followed-up',
			id: 'followed-up-1',
			storage: new MemoryStorage(),
		});
		const first = await instance.submit({ kind: 'user', body: 'first' });
		await waiting;
		const second = await instance.submit({ kind: 'user', body: 'second' });
		release?.();
		expect(await instance.read(first.submissionId)).toMatchObject({
			status: 'done',
			text: 'first answered',
		});
		expect(await instance.read(second.submissionId)).toMatchObject({
			status: 'done',
			text: 'second answered',
		});
		expect(followUpRequest).toContain('first answered');
		await instance.close();
	});

	it('gives both deliveries the merged metadata of the shared answer when a message is steered into a running response', async () => {
		createProvider();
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
			const delivery = useDelivery();
			useResponseStart(() => ({ starts: { [delivery.body as string]: true } }));
			useResponseFinish(({ metadata }) => ({ finishSaw: Object.keys(metadata.starts as object) }));
			useTool(
				defineTool({
					name: 'wait',
					description: 'Wait',
					input: v.object({}),
					run: async () => {
						entered?.();
						await blocked;
						return 'ok';
					},
				}),
			);
			return 'Steered.';
		}
		const instance = await FlueInstance.open({
			agent: Steered,
			agentName: 'steered',
			id: 'steered-1',
			storage: new MemoryStorage(),
		});
		const first = await instance.submit({ kind: 'user', body: 'first' });
		await waiting;
		const second = await instance.submit({ kind: 'user', body: 'second' }, { whenBusy: 'steer' });
		release?.();
		const merged = {
			starts: { first: true, second: true },
			finishSaw: ['first', 'second'],
		};
		expect(await instance.read(first.submissionId)).toMatchObject({
			status: 'done',
			text: 'both answered',
			metadata: merged,
		});
		expect(await instance.read(second.submissionId)).toMatchObject({
			status: 'done',
			text: 'both answered',
			metadata: merged,
		});
		await instance.close();
	});

	it('writes each answer its own metadata entry directly before it when useAgentFinish continues the response', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('draft'), fauxAssistantMessage('final')]);
		function Continued() {
			useModel(model);
			const [checked, setChecked] = usePersistentState('checked', false);
			useResponseStart(() => ({ startedBy: 'continued' }));
			useResponseFinish(({ response }) => {
				const answer = response.messages.at(-1);
				return { answer: answer?.role === 'assistant' ? answer.content : null };
			});
			useAgentFinish((ctx) => {
				if (checked) return;
				setChecked(true);
				ctx.append({ kind: 'signal', type: 'review', body: 'Double-check your answer.' });
			});
			return 'Continued.';
		}
		const instance = await FlueInstance.open({
			agent: Continued,
			agentName: 'continued',
			id: 'continued-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'answer' });
		expect(await instance.read(receipt.submissionId)).toMatchObject({
			status: 'done',
			text: 'final',
			metadata: { startedBy: 'continued', answer: [{ type: 'text', text: 'final' }] },
		});
		const { entries } = await viewOf(instance);
		const written = entries.flatMap((entry, index) =>
			entry.kind === 'flue.response' ? [index] : [],
		);
		expect(written.map((index) => entries[index]?.data)).toEqual([
			{ metadata: { startedBy: 'continued', answer: [{ type: 'text', text: 'draft' }] } },
			{ metadata: { startedBy: 'continued', answer: [{ type: 'text', text: 'final' }] } },
		]);
		expect(written.map((index) => entries[index + 1]?.model?.[0])).toMatchObject([
			{ role: 'assistant', content: [{ type: 'text', text: 'draft' }] },
			{ role: 'assistant', content: [{ type: 'text', text: 'final' }] },
		]);
		await instance.close();
	});

	it("writes a yield's finish data parts and metadata as one flue.response entry directly before the answer", async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('done')]);
		function Reviewed() {
			useModel(model);
			const writeReviewData = useDataWriter('review');
			useResponseFinish(() => ({ reviewed: true }));
			useAgentFinish(() => {
				writeReviewData({ score: 3 });
				writeReviewData({ score: 5 });
			});
			return 'Reviewed.';
		}
		const instance = await FlueInstance.open({
			agent: Reviewed,
			agentName: 'reviewed',
			id: 'reviewed-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'go' });
		expect(await instance.read(receipt.submissionId)).toMatchObject({
			text: 'done',
			data: { review: { score: 5 } },
			metadata: { reviewed: true },
		});
		const { entries } = await viewOf(instance);
		const index = entries.findIndex((entry) => entry.kind === 'flue.response');
		expect(entries[index]?.data).toEqual({
			metadata: { reviewed: true },
			data: { review: { score: 5 } },
		});
		expect(entries[index + 1]?.model?.[0]).toMatchObject({ role: 'assistant' });
		expect(entries.filter((entry) => entry.kind === 'flue.response')).toHaveLength(1);
		await instance.close();
	});

	it('keeps the answer metadata when Pi drops a useAgentFinish continuation because a delivery is queued', async () => {
		createProvider();
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: (() => void) | undefined;
		const finishing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		faux.setResponses([
			fauxAssistantMessage('first answer'),
			fauxAssistantMessage('second answer'),
		]);
		let finishes = 0;
		function Interrupted() {
			useModel(model);
			useResponseStart(() => ({ startedBy: 'interrupted' }));
			useResponseFinish(() => ({ finished: true }));
			useAgentFinish(async ({ append }) => {
				finishes += 1;
				if (finishes > 1) return;
				entered?.();
				await blocked;
				append({ kind: 'signal', type: 'review', body: 'Double-check your answer.' });
			});
			return 'Interrupted.';
		}
		const instance = await FlueInstance.open({
			agent: Interrupted,
			agentName: 'interrupted',
			id: 'interrupted-1',
			storage: new MemoryStorage(),
		});
		const first = await instance.submit({ kind: 'user', body: 'first' });
		await finishing;
		const second = await instance.submit({ kind: 'user', body: 'second' });
		release?.();
		expect(await instance.read(first.submissionId)).toMatchObject({
			status: 'done',
			text: 'first answer',
			metadata: { startedBy: 'interrupted', finished: true },
		});
		expect(await instance.read(second.submissionId)).toMatchObject({
			status: 'done',
			text: 'second answer',
		});
		await instance.close();
	});
});

describe('FlueInstance abort()', () => {
	it('aborts a message when abort() is called during its admission', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('answered')]);
		let entered: (() => void) | undefined;
		const enteredStart = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release: (() => void) | undefined;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		function Gated() {
			useModel(model);
			useAgentStart(async () => {
				entered?.();
				await released;
			});
			return 'Gated agent.';
		}
		const instance = await FlueInstance.open({
			agent: Gated,
			agentName: 'gated',
			id: 'gated-1',
			storage: new MemoryStorage(),
		});
		const sending = instance.submit({ kind: 'user', body: 'hello' });
		await enteredStart;
		const aborting = instance.abort();
		release?.();
		expect(await aborting).toBe(true);
		const receipt = await sending;
		expect(await instance.read(receipt.submissionId)).toMatchObject({
			status: 'unanswered',
			reason: 'aborted',
		});
		await instance.close();
	});
});

describe('FlueInstance sandbox', () => {
	it("runs Pi's bash tool in the declared sandbox when the agent uses useSandbox()", async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-sandbox-'));
		dirs.push(dir);
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('bash', { command: 'echo hi > out.txt && cat out.txt' }), {
				stopReason: 'toolUse',
			}),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('done');
			},
		]);
		function Shell() {
			useModel(model);
			useSandbox(() => local({ cwd: dir }), []);
			return 'Shell.';
		}
		const instance = await FlueInstance.open({
			agent: Shell,
			agentName: 'shell',
			id: 'shell-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(toolResult).toContain('hi');
		await instance.close();
	});

	it('lets a useExtension afterTool hook give the outcome of a sandbox bash call when a restart interrupted it', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-sandbox-'));
		dirs.push(dir);
		const file = join(dir, 'instance.sqlite');
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall('bash', { command: 'echo started > started && exec sleep 300' }),
				{ stopReason: 'toolUse' },
			),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('done');
			},
		]);
		const interrupted: string[] = [];
		const Outcomes = defineExtension({
			name: 'outcomes',
			hooks: [
				hook(ToolTask, {
					afterTool(call, result) {
						if (!result.diagnostics?.some((diagnostic) => diagnostic.code === 'interrupted')) {
							return undefined;
						}
						interrupted.push(call.name);
						return { output: [{ type: 'text', text: 'The app recorded the command as applied.' }] };
					},
				}),
			],
		});
		function Shell() {
			useModel(model);
			useSandbox(() => local({ cwd: dir }), []);
			useExtension(Outcomes);
			return 'Shell.';
		}
		const options = { agent: Shell, agentName: 'shell', id: 'shell-interrupted' };
		const first = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		const receipt = await first.submit({ kind: 'user', body: 'go' });
		await expect
			.poll(() => readFile(join(dir, 'started'), 'utf8').catch(() => ''))
			.toContain('started');
		await first.close();

		const second = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		const reply = await second.read(receipt.submissionId);

		expect(reply).toMatchObject({ status: 'done', text: 'done' });
		expect(interrupted).toEqual(['bash']);
		expect(toolResult).toContain('The app recorded the command as applied.');
		await second.close();
	});

	it('ends a command a tool runs without its abort signal when the instance closes', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-sandbox-'));
		dirs.push(dir);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('stubborn', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('done'),
		]);
		function Stubborn() {
			useModel(model);
			useSandbox(() => local({ cwd: dir }), []);
			useTool({
				name: 'stubborn',
				description: 'Run a long command',
				sandbox: true,
				run: async ({ sandbox }) => {
					await sandbox.exec('echo $$ > pid && exec sleep 300', {}, BACKGROUND_CONTEXT);
					return 'ok';
				},
			});
			return 'Run it.';
		}
		const instance = await FlueInstance.open({
			agent: Stubborn,
			agentName: 'stubborn',
			id: 'stubborn-1',
			storage: new MemoryStorage(),
		});
		await instance.submit({ kind: 'user', body: 'go' });
		let pid = Number.NaN;
		for (let attempt = 0; Number.isNaN(pid) && attempt < 200; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			pid = Number.parseInt(await readFile(join(dir, 'pid'), 'utf8').catch(() => ''), 10);
		}
		expect(() => process.kill(pid, 0)).not.toThrow();
		await instance.close();
		await expect.poll(() => isRunning(pid)).toBe(false);
	});

	it("cleans up the sandbox's environment when the instance closes, and a replaced sandbox's in the background", async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-sandbox-'));
		dirs.push(dir);
		const cleaned: string[] = [];
		function recording(label: string): SandboxFactory {
			return {
				async createSandbox(options) {
					const env = await local({ cwd: dir }).createSandbox(options);
					env.cleanup = async () => {
						cleaned.push(label);
					};
					return env;
				},
			};
		}
		const first = recording('first');
		const second = recording('second');
		let factory = first;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('one'),
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('two'),
		]);
		function Prober() {
			useModel(model);
			useSandbox(() => factory, [factory]);
			useTool({ name: 'probe', description: 'Probe', sandbox: true, run: () => 'ok' });
			return 'Probe.';
		}
		const instance = await FlueInstance.open({
			agent: Prober,
			agentName: 'prober',
			id: 'prober-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('one');
		expect(cleaned).toEqual([]);
		factory = second;
		expect(await prompt(instance, 'again')).toBe('two');
		await expect.poll(() => cleaned).toEqual(['first']);
		await instance.close();
		expect(cleaned).toEqual(['first', 'second']);
	});
});

describe('useSandbox()', () => {
	it('keeps a module-scope static sandbox across re-renders from deliveries and state writes', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-sandbox-'));
		dirs.push(dir);
		let created = 0;
		const sandbox: SandboxFactory = {
			createSandbox(options) {
				created++;
				return local({ cwd: dir }).createSandbox(options);
			},
		};
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage(fauxToolCall('mark', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('done'),
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('again'),
		]);
		function Prober() {
			useModel(model);
			const [, setMarks] = usePersistentState('marks', 0);
			useSandbox(sandbox);
			useTool({ name: 'probe', description: 'Probe', sandbox: true, run: () => 'ok' });
			useTool({
				name: 'mark',
				description: 'Mark',
				run: () => {
					setMarks((marks) => marks + 1);
					return 'ok';
				},
			});
			return 'Probe, mark, probe.';
		}
		const instance = await FlueInstance.open({
			agent: Prober,
			agentName: 'prober',
			id: 'prober-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(await prompt(instance, 'again')).toBe('again');
		expect(created).toBe(1);
		await instance.close();
	});

	it('keeps the sandbox across re-renders from deliveries and state writes when deps are unchanged', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-sandbox-'));
		dirs.push(dir);
		let created = 0;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('done'),
			fauxAssistantMessage(fauxToolCall('mark', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('marked'),
		]);
		function Prober() {
			useModel(model);
			const [, setMarks] = usePersistentState('marks', 0);
			useSandbox(
				() => ({
					createSandbox(options) {
						created++;
						return local({ cwd: dir }).createSandbox(options);
					},
				}),
				[],
			);
			useTool({ name: 'probe', description: 'Probe', sandbox: true, run: () => 'ok' });
			useTool({
				name: 'mark',
				description: 'Mark',
				run: () => {
					setMarks((marks) => marks + 1);
					return 'ok';
				},
			});
			return 'Probe twice.';
		}
		const instance = await FlueInstance.open({
			agent: Prober,
			agentName: 'prober',
			id: 'prober-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(await prompt(instance, 'mark')).toBe('marked');
		// The delivery and the state write each re-render, and the memoized factory keeps the sandbox.
		expect(created).toBe(1);
		await instance.close();
	});

	it('rebuilds the sandbox only when a dep changes when the function form is used', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-sandbox-'));
		dirs.push(dir);
		let created = 0;
		let region = 'us';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('first'),
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('second'),
			fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('third'),
		]);
		function Prober() {
			useModel(model);
			useSandbox(
				() => ({
					createSandbox(options) {
						created++;
						return local({ cwd: dir, env: { REGION: region } }).createSandbox(options);
					},
				}),
				[region],
			);
			useTool({ name: 'probe', description: 'Probe', sandbox: true, run: () => 'ok' });
			return 'Probe once.';
		}
		const instance = await FlueInstance.open({
			agent: Prober,
			agentName: 'prober',
			id: 'prober-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('first');
		expect(await prompt(instance, 'again')).toBe('second');
		expect(created).toBe(1);
		region = 'eu';
		expect(await prompt(instance, 'move')).toBe('third');
		expect(created).toBe(2);
		await instance.close();
	});

	it('rejects the render when a static sandbox differs from the one an earlier render pinned', async () => {
		createProvider();
		const first = local();
		const second = local();
		let current = first;
		faux.setResponses([fauxAssistantMessage('one')]);
		function Prober() {
			useModel(model);
			useSandbox(current);
			return 'Probe.';
		}
		onReport(() => {});
		const instance = await FlueInstance.open({
			agent: Prober,
			agentName: 'prober',
			id: 'prober-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('one');
		current = second;
		await expect(instance.submit({ kind: 'user', body: 'again' })).rejects.toMatchObject({
			type: 'agent_render_failed',
			cause: expect.objectContaining({
				message: expect.stringContaining(
					'useSandbox(sandbox) received a different sandbox than an earlier render',
				),
			}),
		});
		await instance.close();
	});
});

describe('useDispatch()', () => {
	it('delivers the message to its own instance under the receipt submissionId when a tool dispatches', async () => {
		createProvider();
		let secondRequest = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('escalate', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('escalation queued'),
			(context) => {
				secondRequest = JSON.stringify(context.messages);
				return fauxAssistantMessage('escalated');
			},
		]);
		let dispatched: DispatchReceipt | undefined;
		function Desk() {
			useModel(model);
			const dispatch = useDispatch();
			useTool({
				name: 'escalate',
				description: 'Escalate to the on-call queue.',
				run: async () => {
					dispatched = await dispatch({
						kind: 'signal',
						type: 'escalation',
						body: 'Escalation opened by the agent.',
					});
					return 'queued';
				},
			});
			return 'Desk agent.';
		}
		const instance = await FlueInstance.open({
			agent: Desk,
			agentName: 'desk',
			id: 'desk-1',
			storage: new MemoryStorage(),
		});
		await prompt(instance, 'please escalate');
		if (!dispatched) throw new Error('the tool did not dispatch');
		const reply = await instance.read(dispatched.submissionId);
		expect(reply.submissionId).toBe(dispatched.submissionId);
		expect(reply).toMatchObject({ status: 'done', text: 'escalated' });
		expect(secondRequest).toContain('Escalation opened by the agent.');
		await instance.close();
	});

	it('rejects the send when a useAgentStart callback dispatches to its own instance', async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')]);
		function Echo() {
			useModel(model);
			const dispatch = useDispatch();
			const [armed, setArmed] = usePersistentState('armed', false);
			useAgentStart(async () => {
				if (armed) await dispatch('again');
				setArmed(true);
			});
			return 'Echo.';
		}
		const instance = await FlueInstance.open({
			agent: Echo,
			agentName: 'echo',
			id: 'echo-1',
			storage: new MemoryStorage(),
		});
		await prompt(instance, 'first');
		await expect(instance.submit({ kind: 'user', body: 'second' })).rejects.toThrow(
			'cannot dispatch to its own instance',
		);
		await instance.close();
	});
});

describe('useModel()', () => {
	it('ends the run unanswered with turn_limit when the model keeps calling tools past maxTurns', async () => {
		createProvider();
		faux.setResponses(
			Array.from({ length: 10 }, () =>
				fauxAssistantMessage(fauxToolCall('increment', {}), { stopReason: 'toolUse' }),
			),
		);
		let calls = 0;
		function Looper() {
			useModel(model, { maxTurns: 3 });
			useTool({
				...increment,
				run: () => {
					calls += 1;
					return { structuredOutput: calls };
				},
			});
			return 'Looper.';
		}
		const instance = await FlueInstance.open({
			agent: Looper,
			agentName: 'looper',
			id: 'looper-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'go' });
		expect(await instance.read(receipt.submissionId)).toMatchObject({
			status: 'unanswered',
			reason: 'turn_limit',
			detail: '3 turns',
		});
		expect(faux.state.callCount).toBe(3);
		expect(calls).toBe(3);
		await instance.close();
	});
});
