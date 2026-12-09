import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import {
	createRegistry,
	defineExtension,
	defineTask,
	Harness,
	type HookApi,
	MemoryStorage,
	type TaskRuntime,
	type ToolExecutionApi,
} from '@earendil-works/pi-durable';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { createSteps, type MemoApi } from '../src/index.ts';

type Phase = { phase: 'first' } | { phase: 'replay' };
type Runtime = TaskRuntime<null, Phase, null, object>;
type Run = (runtime: Runtime, context: Context) => Promise<void>;

/**
 * Run `first`, then `replay`, as two invocations of one Pi task: the second
 * sees the memos the first stored, as a rerun after a crash does.
 */
async function inTask(first: Run, replay: Run = async () => {}): Promise<void> {
	const Task = defineTask<null, Phase, null>({
		name: 'test.steps',
		version: 1,
		initial: () => ({ phase: 'first' }),
		phases: {
			first: async (_task, runtime, ctx) => {
				await first(runtime, ctx);
				await runtime.commit(() => ({ status: 'running', checkpoint: { phase: 'replay' } }), ctx);
			},
			replay: async (_task, runtime, ctx) => {
				await replay(runtime, ctx);
				await runtime.commit(
					() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }),
					ctx,
				);
			},
		},
		abort: async () => {},
	});
	const registry = createRegistry();
	registry.install(defineExtension({ name: 'tasks', tasks: [Task] }));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry },
		context,
	);
	const conversation = await harness.createConversation(
		{ ownership: { kind: 'ownerless' } },
		context,
	);
	const id = await conversation.commit(
		(tx) => tx.createTask(Task, null, { ownership: { kind: 'conversation' } }),
		context,
	);
	harness.resume();
	const receipt = await harness.waitForTask(id, context);
	await harness.close(context);
	expect(receipt.state.outcome).toEqual({ status: 'completed', result: null });
}

describe('createSteps', () => {
	it('accepts the memo of a Pi tool, task, and hook', () => {
		expectTypeOf<ToolExecutionApi>().toExtend<MemoApi>();
		expectTypeOf<Runtime>().toExtend<MemoApi>();
		expectTypeOf<HookApi>().toExtend<MemoApi>();
	});

	it('returns the recorded value on a replay without running the step again', async () => {
		const ran: string[] = [];
		const seen: unknown[] = [];
		await inTask(
			async (runtime, ctx) => {
				const step = createSteps(runtime, ctx);
				seen.push(
					await step.do('create', () => {
						ran.push('first');
						return { id: 't_1', note: undefined };
					}),
				);
			},
			async (runtime, ctx) => {
				const step = createSteps(runtime, ctx);
				seen.push(
					await step.do('create', () => {
						ran.push('replay');
						return { id: 't_2' };
					}),
				);
				seen.push(
					await step.do('next', () => {
						ran.push('next');
						return 'ran';
					}),
				);
			},
		);
		expect(ran).toEqual(['first', 'next']);
		// The first run returns the JSON clone it recorded, the same shape a replay reads.
		expect(seen).toStrictEqual([{ id: 't_1' }, { id: 't_1' }, 'ran']);
	});

	it('records a step that returns undefined', async () => {
		let runs = 0;
		const seen: unknown[] = [];
		await inTask(
			async (runtime, ctx) => {
				seen.push(await createSteps(runtime, ctx).do('effect', () => void runs++));
			},
			async (runtime, ctx) => {
				seen.push(await createSteps(runtime, ctx).do('effect', () => void runs++));
			},
		);
		expect(runs).toBe(1);
		expect(seen).toEqual([undefined, undefined]);
	});

	it('throws without running the step when a name is reused or empty', async () => {
		const ran: string[] = [];
		const errors: string[] = [];
		await inTask(async (runtime, ctx) => {
			const step = createSteps(runtime, ctx);
			await step.do('upsert', () => void ran.push('first'));
			await step
				.do('upsert', () => void ran.push('second'))
				.catch((e: Error) => errors.push(e.message));
			await step.do(' ', () => void ran.push('blank')).catch((e: Error) => errors.push(e.message));
		});
		expect(ran).toEqual(['first']);
		expect(errors).toEqual([
			expect.stringContaining('[pi-durable-steps] step.do("upsert") ran twice'),
			expect.stringContaining('[pi-durable-steps] step.do() requires a non-empty step name'),
		]);
	});

	it('records nothing when the step throws', async () => {
		const seen: unknown[] = [];
		await inTask(
			async (runtime, ctx) => {
				await createSteps(runtime, ctx)
					.do('flaky', () => {
						throw new Error('down');
					})
					.catch((e: Error) => seen.push(e.message));
			},
			async (runtime, ctx) => {
				seen.push(await createSteps(runtime, ctx).do('flaky', () => 'up'));
			},
		);
		expect(seen).toEqual(['down', 'up']);
	});

	it('gives racing runs of one step the value recorded first', async () => {
		let winners: unknown[] = [];
		await inTask(async (runtime, ctx) => {
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const slow = createSteps(runtime, ctx).do('pick', async () => {
				await gate;
				return 'slow';
			});
			const fast = createSteps(runtime, ctx).do('pick', () => 'fast');
			const fastWinner = await fast;
			release();
			winners = [await slow, fastWinner];
		});
		expect(winners).toEqual(['fast', 'fast']);
	});
});
