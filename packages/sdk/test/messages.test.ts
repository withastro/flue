import type { ConversationView } from '@earendil-works/pi-durable';
import { describe, expect, it } from 'vitest';
import { conversationMessages } from '../src/messages.ts';

const assistantFields = {
	api: 'anthropic-messages',
	provider: 'anthropic',
	model: 'claude',
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: 'stop',
	timestamp: 1,
} as const;

/** A view holding `entries` and the given `pi.live` document. */
function view(entries: unknown[], live?: unknown): ConversationView {
	return {
		conversation: { id: 1 },
		entries,
		docs: live === undefined ? {} : { 'pi.live': live },
	} as unknown as ConversationView;
}

function delivered(id: number, body: string, extra: Record<string, unknown> = {}) {
	return {
		id,
		conversationId: 1,
		kind: 'flue.message',
		data: { message: { kind: 'user', body }, requestId: `r${id}`, ...extra },
		model: [{ role: 'user', content: body, timestamp: id }],
	};
}

function assistant(id: number, content: unknown[], fields: Record<string, unknown> = {}) {
	return {
		id,
		conversationId: 1,
		kind: 'pi.assistant',
		model: [{ role: 'assistant', content, ...assistantFields, ...fields }],
		...(fields.byTaskId === undefined ? {} : { byTaskId: fields.byTaskId }),
	};
}

describe('conversationMessages()', () => {
	it('projects a delivered message and its answer when the view holds both', () => {
		const answer = assistant(3, [{ type: 'text', text: 'hello' }]);

		expect(conversationMessages(view([delivered(1, 'hi'), answer]))).toEqual([
			{
				type: 'user',
				id: 'entry:1',
				entryId: 1,
				message: { kind: 'user', body: 'hi' },
				requestId: 'r1',
			},
			{
				type: 'assistant',
				id: 'entry:3',
				entryId: 3,
				message: answer.model[0],
				tools: [],
				streaming: false,
			},
		]);
	});

	it('keeps the streamed partial id on the committed message when the generation commits it', () => {
		const partial = {
			role: 'assistant',
			content: [{ type: 'text', text: 'hel' }],
			...assistantFields,
			stopReason: 'pending',
		};
		const streaming = conversationMessages(
			view([delivered(1, 'hi')], {
				run: { taskId: 7, inputs: [1] },
				generation: { attempt: 1, message: partial },
			}),
		);
		expect(streaming.at(-1)).toEqual({
			type: 'assistant',
			id: 'generation:7',
			message: partial,
			tools: [],
			streaming: true,
		});

		const committed = conversationMessages(
			view([delivered(1, 'hi'), assistant(3, [{ type: 'text', text: 'hello' }], { byTaskId: 7 })]),
		);
		expect(committed.at(-1)).toMatchObject({ id: 'generation:7', entryId: 3, streaming: false });
	});

	it('lists a streaming tool call as pending with the arguments streamed so far', () => {
		const partial = {
			role: 'assistant',
			content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls -la' } }],
			...assistantFields,
			stopReason: 'pending',
		};

		expect(
			conversationMessages(view([], { generation: { attempt: 1, message: partial } })),
		).toEqual([
			{
				type: 'assistant',
				id: 'pending',
				message: partial,
				tools: [{ callId: 'call-1', name: 'bash', args: { command: 'ls -la' }, status: 'pending' }],
				streaming: true,
			},
		]);
	});

	it("shows a running tool call's output from its slot and its result once the result entry lands", () => {
		const call = { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } };
		const calling = assistant(1, [call], { stopReason: 'toolUse' });
		const running = conversationMessages(
			view([calling], {
				tools: [{ callId: 'call-1', name: 'bash', status: 'running', output: 'a\n' }],
			}),
		);
		expect(running[0]).toMatchObject({
			tools: [
				{
					callId: 'call-1',
					name: 'bash',
					args: { command: 'ls' },
					status: 'running',
					output: 'a\n',
				},
			],
		});

		const result = {
			role: 'toolResult',
			toolCallId: 'call-1',
			toolName: 'bash',
			content: [{ type: 'text', text: 'a\nb\n' }],
			isError: false,
			timestamp: 2,
		};
		const done = conversationMessages(
			view([calling, { id: 2, conversationId: 1, kind: 'pi.tool-result', model: [result] }]),
		);
		expect(done).toHaveLength(1);
		expect(done[0]).toMatchObject({ tools: [{ callId: 'call-1', status: 'done', result }] });
	});

	it("places a data part from a running tool slot's details", () => {
		const call = { type: 'toolCall', id: 'call-1', name: 'import', arguments: {} };
		const messages = conversationMessages(
			view([assistant(1, [call], { stopReason: 'toolUse' })], {
				tools: [
					{
						callId: 'call-1',
						name: 'import',
						taskId: 7,
						status: 'running',
						details: { data: { progress: { rows: 50 } } },
					},
				],
			}),
		);

		expect(messages).toEqual([
			expect.objectContaining({
				type: 'assistant',
				entryId: 1,
				tools: [
					expect.objectContaining({
						status: 'running',
						details: { data: { progress: { rows: 50 } } },
					}),
				],
			}),
			{
				type: 'data',
				id: 'tool:call-1:data:progress',
				entryId: 1,
				name: 'progress',
				data: { rows: 50 },
			},
		]);
	});

	it("places a data part from a tool result's details when the call settled", () => {
		const call = { type: 'toolCall', id: 'call-1', name: 'import', arguments: {} };
		const result = {
			role: 'toolResult',
			toolCallId: 'call-1',
			toolName: 'import',
			content: [{ type: 'text', text: 'ok' }],
			details: { data: { progress: { rows: 100 } } },
			isError: false,
			timestamp: 2,
		};
		const messages = conversationMessages(
			view([
				assistant(1, [call], { stopReason: 'toolUse' }),
				{ id: 2, conversationId: 1, kind: 'pi.tool-result', model: [result] },
			]),
		);

		expect(messages).toEqual([
			expect.objectContaining({
				type: 'assistant',
				tools: [expect.objectContaining({ status: 'done', result })],
			}),
			{
				type: 'data',
				id: 'tool:call-1:data:progress',
				entryId: 1,
				name: 'progress',
				data: { rows: 100 },
			},
		]);
	});

	it('puts the response metadata on the answer committed after it and places data writes in order', () => {
		const messages = conversationMessages(
			view([
				delivered(1, 'Weather in Oslo?'),
				assistant(
					3,
					[{ type: 'toolCall', id: 'call-1', name: 'get_weather', arguments: { city: 'Oslo' } }],
					{
						stopReason: 'toolUse',
					},
				),
				{
					id: 5,
					conversationId: 1,
					kind: 'flue.response',
					data: {
						metadata: { startedAt: 100, elapsedMs: 40 },
						data: { weather: { city: 'Oslo' } },
					},
				},
				assistant(6, [{ type: 'text', text: 'Rainy.' }]),
			]),
		);

		expect(messages).toEqual([
			expect.objectContaining({ type: 'user', entryId: 1 }),
			expect.objectContaining({ type: 'assistant', entryId: 3 }),
			{
				type: 'data',
				id: 'entry:5:data:weather',
				entryId: 5,
				name: 'weather',
				data: { city: 'Oslo' },
			},
			expect.objectContaining({
				type: 'assistant',
				entryId: 6,
				metadata: { startedAt: 100, elapsedMs: 40 },
			}),
		]);
		expect(messages[1]).not.toHaveProperty('metadata');
	});

	it('keeps one data part holding the latest value when a useAgentFinish continuation extends the run', () => {
		const signal = {
			role: 'user',
			content: [{ type: 'text', text: '<signal>check</signal>' }],
			timestamp: 3,
		};
		const messages = conversationMessages(
			view([
				delivered(1, 'first', { dataParts: { card: { step: 1 } } }),
				assistant(2, [{ type: 'text', text: 'Draft.' }], { byTaskId: 7 }),
				{ id: 3, conversationId: 1, kind: 'pi.user', model: [signal], byTaskId: 7 },
				{
					id: 4,
					conversationId: 1,
					kind: 'flue.response',
					data: { data: { card: { step: 2 } } },
					byTaskId: 8,
				},
				assistant(5, [{ type: 'text', text: 'Final.' }], { byTaskId: 8 }),
			]),
		);

		expect(messages).toEqual([
			expect.objectContaining({ type: 'user', entryId: 1 }),
			{ type: 'data', id: 'entry:1:data:card', entryId: 1, name: 'card', data: { step: 2 } },
			expect.objectContaining({ type: 'assistant', entryId: 2 }),
			expect.objectContaining({ type: 'pi.user', entryId: 3 }),
			expect.objectContaining({ type: 'assistant', entryId: 5 }),
		]);
	});

	it('updates the run data part when a message steered into the run writes the same name', () => {
		const call = { type: 'toolCall', id: 'call-1', name: 'lookup', arguments: {} };
		const result = {
			role: 'toolResult',
			toolCallId: 'call-1',
			toolName: 'lookup',
			content: [{ type: 'text', text: 'ok' }],
			details: { data: { card: { step: 1 } } },
			isError: false,
			timestamp: 3,
		};
		const messages = conversationMessages(
			view([
				delivered(1, 'first'),
				assistant(2, [call], { stopReason: 'toolUse', byTaskId: 7 }),
				{ id: 3, conversationId: 1, kind: 'pi.tool-result', model: [result], byTaskId: 9 },
				{
					...delivered(4, 'also this', { dataParts: { card: { step: 2 } } }),
					byTaskId: 7,
				},
				assistant(5, [{ type: 'text', text: 'Done.' }], { byTaskId: 10 }),
			]),
		);

		expect(messages).toEqual([
			expect.objectContaining({ type: 'user', entryId: 1 }),
			expect.objectContaining({ type: 'assistant', entryId: 2 }),
			{ type: 'data', id: 'tool:call-1:data:card', entryId: 2, name: 'card', data: { step: 2 } },
			expect.objectContaining({ type: 'user', entryId: 4 }),
			expect.objectContaining({ type: 'assistant', entryId: 5 }),
		]);
	});

	it('starts a new data part when a message delivered while idle starts the next run', () => {
		const messages = conversationMessages(
			view([
				delivered(1, 'first', { dataParts: { card: { step: 1 } } }),
				{
					id: 2,
					conversationId: 1,
					kind: 'flue.response',
					data: { data: { card: { step: 2 } } },
					byTaskId: 7,
				},
				assistant(3, [{ type: 'text', text: 'One.' }], { byTaskId: 7 }),
				delivered(4, 'second'),
				{
					id: 5,
					conversationId: 1,
					kind: 'flue.response',
					data: { data: { card: { step: 3 } } },
					byTaskId: 8,
				},
				assistant(6, [{ type: 'text', text: 'Two.' }], { byTaskId: 8 }),
			]),
		);

		expect(messages).toEqual([
			expect.objectContaining({ type: 'user', entryId: 1 }),
			{ type: 'data', id: 'entry:1:data:card', entryId: 1, name: 'card', data: { step: 2 } },
			expect.objectContaining({ type: 'assistant', entryId: 3 }),
			expect.objectContaining({ type: 'user', entryId: 4 }),
			{ type: 'data', id: 'entry:5:data:card', entryId: 5, name: 'card', data: { step: 3 } },
			expect.objectContaining({ type: 'assistant', entryId: 6 }),
		]);
	});

	it('starts with the compaction summary when the view starts at one', () => {
		const summary = { role: 'user', content: 'Summary: said old.', timestamp: 3 };
		const messages = conversationMessages(
			view([
				{
					id: 3,
					conversationId: 1,
					kind: 'pi.compaction',
					head: 2,
					data: { reason: 'threshold' },
					model: [summary],
				},
				delivered(2, 'kept'),
			]),
		);

		expect(messages).toEqual([
			{ type: 'pi.compaction', id: 'entry:3', entryId: 3, message: summary, reason: 'threshold' },
			expect.objectContaining({ type: 'user', entryId: 2 }),
		]);
	});
});
