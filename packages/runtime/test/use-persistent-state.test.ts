import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from '@earendil-works/pi-ai';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { FlueInstance } from '../src/instance.ts';
import { useAgentFinish } from '../src/lifecycle.ts';
import { setProvider, useModel } from '../src/model.ts';
import { onReport } from '../src/report.ts';
import { usePersistentState } from '../src/state.ts';
import { defineTool, useTool } from '../src/tool.ts';

let faux: FauxProviderHandle;
let model: string;
const dirs: string[] = [];

function createProvider(): void {
	faux = fauxProvider({ provider: `pi-state-${crypto.randomUUID()}` });
	setProvider(faux.provider);
	model = `${faux.provider.id}/${faux.getModel().id}`;
}

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('usePersistentState()', () => {
	it('keeps a write made before a memo store when a replay-safe tool reruns after the process goes away', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-state-'));
		dirs.push(dir);
		const file = join(dir, 'instance.sqlite');
		let entered: (() => void) | undefined;
		const enteredAfterMemo = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release: (() => void) | undefined;
		let goAway = true;
		let charges = 0;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('charge', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('charged'),
		]);
		function Billing() {
			useModel(model);
			const [, setStatus] = usePersistentState('status', 'new');
			useTool(
				defineTool({
					name: 'charge',
					description: 'Charge the card, then send a receipt',
					input: v.object({}),
					replay: 'safe',
					run: async ({ memo, context }) => {
						if ((await memo('charged', context)) === undefined) {
							charges++;
							setStatus('charging');
							setStatus('charged');
							await memo('charged', true, context);
						}
						if (goAway) {
							entered?.();
							await new Promise<void>((resolve) => {
								release = resolve;
							});
							throw new Error('process went away');
						}
						return 'done';
					},
				}),
			);
			return 'Billing agent.';
		}
		const options = { agent: Billing, agentName: 'billing', id: 'billing-1' };
		const first = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		const receipt = await first.submit(
			{ kind: 'user', body: 'charge it' },
			{ requestId: 'charge-1' },
		);
		await enteredAfterMemo;
		// The process goes away mid-call; the `charged` memo is stored.
		const closing = first.close();
		release?.();
		await closing;

		goAway = false;
		const second = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		const again = await second.submit(
			{ kind: 'user', body: 'charge it' },
			{ requestId: 'charge-1' },
		);
		expect(again.submissionId).toBe(receipt.submissionId);
		expect((await second.read(again.submissionId)).text).toBe('charged');
		expect(second.state()).toEqual({ status: 'charged' });
		expect(charges).toBe(1);
		await second.close();
	});

	it('applies both updaters when two parallel tool calls update the same name', async () => {
		createProvider();
		let arrived = 0;
		let release: (() => void) | undefined;
		const bothRunning = new Promise<void>((resolve) => {
			release = resolve;
		});
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall('add_tag', { tag: 'a' }), fauxToolCall('add_tag', { tag: 'b' })],
				{
					stopReason: 'toolUse',
				},
			),
			fauxAssistantMessage('tagged'),
		]);
		function Tagger() {
			useModel(model);
			const [, setTags] = usePersistentState<string[]>('tags', []);
			useTool(
				defineTool({
					name: 'add_tag',
					description: 'Add a tag',
					input: v.object({ tag: v.string() }),
					run: async ({ data }) => {
						arrived += 1;
						if (arrived === 2) release?.();
						await bothRunning;
						setTags((previous) => [...previous, data.tag]);
						return 'ok';
					},
				}),
			);
			return 'Tagger.';
		}
		const instance = await FlueInstance.open({
			agent: Tagger,
			agentName: 'tagger',
			id: 'tagger-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'tag it' });
		expect((await instance.read(receipt.submissionId)).text).toBe('tagged');
		expect((instance.state().tags as string[]).toSorted()).toEqual(['a', 'b']);
		await instance.close();
	});

	it('keeps the writes a tool made before it throws when the tool fails', async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('migrate', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('migration failed'),
		]);
		function Migrator() {
			useModel(model);
			const [, setPhase] = usePersistentState('phase', 'idle');
			useTool(
				defineTool({
					name: 'migrate',
					description: 'Run the migration',
					input: v.object({}),
					run: async () => {
						setPhase('started');
						throw new Error('disk full');
					},
				}),
			);
			return 'Migrator.';
		}
		const instance = await FlueInstance.open({
			agent: Migrator,
			agentName: 'migrator',
			id: 'migrator-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'migrate' });
		expect((await instance.read(receipt.submissionId)).text).toBe('migration failed');
		expect(instance.state()).toEqual({ phase: 'started' });
		await instance.close();
	});

	it("fails the tool call and keeps the stored state when its writes exceed the storage's record limit", async () => {
		createProvider();
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('save', {}), { stopReason: 'toolUse' }),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1));
				return fauxAssistantMessage('could not save');
			},
		]);
		function Notes() {
			useModel(model);
			const [, setNotes] = usePersistentState('notes', 'kept');
			useTool(
				defineTool({
					name: 'save',
					description: 'Save the notes',
					input: v.object({}),
					run: async () => {
						setNotes('n'.repeat(20_000));
						return 'saved';
					},
				}),
			);
			return 'Notes.';
		}
		const instance = await FlueInstance.open({
			agent: Notes,
			agentName: 'notes',
			id: 'notes-limit',
			storage: new MemoryStorage(),
			maxRecordBytes: 10_000,
		});
		const receipt = await instance.submit({ kind: 'user', body: 'save' });

		const reply = await instance.read(receipt.submissionId);
		expect(reply).toMatchObject({ status: 'done', text: 'could not save' });
		expect(JSON.parse(toolResult)).toMatchObject({ role: 'toolResult', isError: true });
		expect(instance.state()).toEqual({});
		await instance.close();
	});

	it('reports writes over the record limit from a tool call that then throws', async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('save', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('could not save'),
		]);
		function Notes() {
			useModel(model);
			const [, setNotes] = usePersistentState('notes', 'kept');
			useTool(
				defineTool({
					name: 'save',
					description: 'Save the notes',
					input: v.object({}),
					run: async () => {
						setNotes('n'.repeat(20_000));
						throw new Error('save failed');
					},
				}),
			);
			return 'Notes.';
		}
		const reported: unknown[] = [];
		onReport((report) => reported.push(report.error));
		const instance = await FlueInstance.open({
			agent: Notes,
			agentName: 'notes',
			id: 'notes-limit-throw',
			storage: new MemoryStorage(),
			maxRecordBytes: 10_000,
		});
		const receipt = await instance.submit({ kind: 'user', body: 'save' });

		expect(await instance.read(receipt.submissionId)).toMatchObject({ status: 'done', text: 'could not save' });
		expect(instance.state()).toEqual({});
		expect(reported).toEqual([expect.objectContaining({ message: expect.stringContaining('[flue] State not saved') })]);
		await instance.close();
	});

	it('keeps the state a tool wrote when the call is aborted', async () => {
		createProvider();
		let entered: (() => void) | undefined;
		const running = new Promise<void>((resolve) => {
			entered = resolve;
		});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('charge', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('never'),
		]);
		function Billing() {
			useModel(model);
			const [, setOrderId] = usePersistentState<string | null>('orderId', null);
			useTool(
				defineTool({
					name: 'charge',
					description: 'Charge the card, then wait for the receipt',
					input: v.object({}),
					run: ({ context: { abortSignal: signal } }) =>
						new Promise<string>((_resolve, reject) => {
							setOrderId('order-1');
							signal?.addEventListener('abort', () => reject(signal.reason));
							entered?.();
						}),
				}),
			);
			return 'Billing agent.';
		}
		const instance = await FlueInstance.open({
			agent: Billing,
			agentName: 'billing',
			id: 'billing-abort-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'charge it' });
		await running;
		expect(await instance.abort()).toBe(true);
		expect(await instance.read(receipt.submissionId)).toMatchObject({
			status: 'unanswered',
			reason: 'aborted',
		});
		expect(instance.state()).toEqual({ orderId: 'order-1' });
		await instance.close();
	});

	it("commits no useAgentFinish callback's writes when a later one throws", async () => {
		createProvider();
		faux.setResponses([fauxAssistantMessage('answered')]);
		function Reviewer() {
			useModel(model);
			const [, setReviewed] = usePersistentState('reviewed', false);
			const [, setScore] = usePersistentState('score', 0);
			useAgentFinish(() => {
				setReviewed(true);
			});
			useAgentFinish(() => {
				setScore(10);
				throw new Error('scoring failed');
			});
			return 'Reviewer.';
		}
		const reported: unknown[] = [];
		onReport((report) => reported.push(report.error));
		const instance = await FlueInstance.open({
			agent: Reviewer,
			agentName: 'reviewer',
			id: 'reviewer-1',
			storage: new MemoryStorage(),
		});
		const receipt = await instance.submit({ kind: 'user', body: 'review' });
		expect((await instance.read(receipt.submissionId)).text).toBe('answered');
		expect(instance.state()).toEqual({});
		expect(reported).not.toHaveLength(0);
		await instance.close();
	});
});
