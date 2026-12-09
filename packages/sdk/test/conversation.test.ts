import type { ConversationView } from '@earendil-works/pi-durable';
import { describe, expect, it, vi } from 'vitest';
import { FlueApiError, type FlueClient } from '../src/client.ts';
import {
	type ConversationSnapshot,
	type ConversationStore,
	createConversation,
} from '../src/conversation.ts';
import type { DispatchReceipt } from '../src/types.ts';

/** A view stream the test pushes views into; counts open streams. */
function channel() {
	const batches: ConversationView[] = [];
	let wake: (() => void) | undefined;
	const state = { open: 0 };
	return {
		state,
		push(view: unknown) {
			batches.push(view as ConversationView);
			wake?.();
		},
		async *watch(options?: { signal?: AbortSignal }) {
			state.open += 1;
			try {
				for (;;) {
					if (options?.signal?.aborted) return;
					const next = batches.shift();
					if (next) {
						yield next;
						continue;
					}
					await new Promise<void>((resolve) => {
						wake = resolve;
						options?.signal?.addEventListener('abort', () => resolve(), { once: true });
					});
				}
			} finally {
				state.open -= 1;
			}
		},
	};
}

/** A view stream that fails on its first read. */
function failing(error: unknown): AsyncIterable<ConversationView> {
	return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }) };
}

/** Resolves with the first snapshot that satisfies `predicate`. */
function until(
	conversation: ConversationStore,
	predicate: (snapshot: ConversationSnapshot) => boolean,
): Promise<ConversationSnapshot> {
	return new Promise((resolve) => {
		const check = () => {
			const snapshot = conversation.getSnapshot();
			if (!predicate(snapshot)) return false;
			unsubscribe();
			resolve(snapshot);
			return true;
		};
		const unsubscribe = conversation.subscribe(check);
		check();
	});
}

const empty = { conversation: { id: 1 }, entries: [], docs: {} };

/** A `flue.message` entry delivering `body` under request id `requestId`. */
function delivered(id: number, body: string, requestId: string | undefined) {
	return {
		id,
		conversationId: 1,
		kind: 'flue.message',
		data: { message: { kind: 'user', body }, requestId },
	};
}

/** A `pi.inbox` item waiting for a boundary. */
function waiting(id: number, requestId: string | undefined) {
	return {
		id,
		mode: 'steer',
		content: [],
		entry: { kind: 'flue.message', data: { message: { kind: 'user', body: '' }, requestId } },
	};
}

const receipt = { submissionId: 9 } as DispatchReceipt;

function fakeClient(overrides: Partial<FlueClient>): FlueClient {
	return {
		url: 'https://flue.test/agents/agent/id',
		id: 'id',
		dispatch: async () => receipt,
		read: async () => ({ submissionId: receipt.submissionId, status: 'done', text: '', data: {} }),
		abortSubmission: async () => 'aborted',
		abort: async () => ({ aborted: true }),
		view: async () => {
			throw new Error('unused');
		},
		watch: () => {
			throw new Error('unused');
		},
		entries: async () => {
			throw new Error('unused');
		},
		...overrides,
	};
}

describe('createConversation()', () => {
	it('returns the same snapshot object when nothing changed', async () => {
		const stream = channel();
		const conversation = createConversation(fakeClient({ watch: stream.watch }));
		const unsubscribe = conversation.subscribe(() => {});

		stream.push(empty);
		await until(conversation, (current) => current.status === 'idle');

		expect(conversation.getSnapshot()).toBe(conversation.getSnapshot());
		unsubscribe();
	});

	it('drops a sent message when a view shows it delivered before the send returns its receipt', async () => {
		const stream = channel();
		let key: string | undefined;
		let deliver!: (receipt: DispatchReceipt) => void;
		const conversation = createConversation(
			fakeClient({
				watch: stream.watch,
				dispatch: (request) => {
					key = typeof request === 'object' && 'message' in request ? request.requestId : undefined;
					return new Promise((resolve) => (deliver = resolve));
				},
			}),
		);
		const unsubscribe = conversation.subscribe(() => {});
		stream.push(empty);
		await until(conversation, (current) => current.status === 'idle');

		const sending = conversation.send('hello');
		expect(key).toEqual(expect.any(String));
		stream.push({ ...empty, entries: [delivered(1, 'hello', key)] });
		const placed = await until(conversation, (current) => current.messages[0]?.type === 'user');
		expect(placed.messages).toEqual([
			{
				type: 'user',
				id: 'entry:1',
				entryId: 1,
				message: { kind: 'user', body: 'hello' },
				requestId: key,
			},
		]);

		deliver(receipt);
		await sending;
		expect(conversation.getSnapshot().messages).toEqual([
			{
				type: 'user',
				id: 'entry:1',
				entryId: 1,
				message: { kind: 'user', body: 'hello' },
				requestId: key,
			},
		]);
		expect(conversation.getSnapshot().status).toBe('idle');
		unsubscribe();
	});

	it('keeps a rejected send in the transcript with its error', async () => {
		const stream = channel();
		const rejection = new FlueApiError(400, {
			error: { type: 'invalid_request', message: 'Request is malformed.' },
		});
		const conversation = createConversation(
			fakeClient({
				watch: stream.watch,
				dispatch: async () => {
					throw rejection;
				},
			}),
		);
		const unsubscribe = conversation.subscribe(() => {});
		stream.push(empty);
		await until(conversation, (current) => current.status === 'idle');

		await expect(conversation.send('hello')).rejects.toBe(rejection);

		const current = conversation.getSnapshot();
		expect(current.status).toBe('idle');
		expect(current.messages).toEqual([
			{
				type: 'local',
				id: 'local:0',
				message: { kind: 'user', body: 'hello' },
				status: 'failed',
				error: rejection,
			},
		]);
		unsubscribe();
	});

	it('treats a missing instance as an empty idle conversation and attaches once a send creates it', async () => {
		const stream = channel();
		let attachments = 0;
		const conversation = createConversation(
			fakeClient({
				watch: (options) => {
					attachments += 1;
					if (attachments === 1) {
						return failing(
							new FlueApiError(404, {
								error: { type: 'agent_instance_not_found', message: 'No such instance.' },
							}),
						);
					}
					return stream.watch(options);
				},
			}),
		);
		const unsubscribe = conversation.subscribe(() => {});

		const missing = await until(conversation, (current) => current.status === 'idle');
		expect(missing.error).toBeUndefined();
		expect(missing.view).toBeUndefined();
		expect(missing.messages).toEqual([]);

		await conversation.send('first');
		stream.push({ ...empty, docs: { 'pi.inbox': { items: [waiting(9, undefined)] } } });
		const queued = await until(conversation, (current) => current.view !== undefined);
		expect(attachments).toBe(2);
		expect(queued.status).toBe('sending');
		expect(queued.messages).toMatchObject([{ type: 'local', status: 'queued', submissionId: 9 }]);
		unsubscribe();
	});

	it('reports a failed view stream through status and error', async () => {
		const failure = new TypeError('boom');
		const conversation = createConversation(fakeClient({ watch: () => failing(failure) }));
		const unsubscribe = conversation.subscribe(() => {});

		const failed = await until(conversation, (current) => current.status === 'error');
		expect(failed.error).toBe(failure);
		unsubscribe();
	});

	it('follows the view stream only while it has subscribers', async () => {
		const stream = channel();
		const conversation = createConversation(fakeClient({ watch: stream.watch }));
		expect(stream.state.open).toBe(0);

		const first = conversation.subscribe(() => {});
		first();
		const second = conversation.subscribe(() => {});
		stream.push(empty);
		await until(conversation, (current) => current.status === 'idle');
		expect(stream.state.open).toBe(1);

		second();
		await vi.waitFor(() => expect(stream.state.open).toBe(0));
	});

	describe('loadEarlier()', () => {
		it('keeps loaded pages and the entries a trim moved out of the window when the window moves', async () => {
			const stream = channel();
			const pages = [
				{ items: [delivered(10, 'ten', 'r10'), delivered(8, 'eight', 'r8')], next: { after: 8 } },
				{ items: [delivered(7, 'seven', 'r7')] },
			];
			const conversation = createConversation(
				fakeClient({ watch: stream.watch, entries: async () => pages.shift() as never }),
			);
			const unsubscribe = conversation.subscribe(() => {});
			stream.push({
				...empty,
				entries: [delivered(11, 'eleven', 'r11'), delivered(12, 'twelve', 'r12')],
				before: 10,
			});
			await until(conversation, (current) => current.status === 'idle');
			await conversation.loadEarlier();
			expect(conversation.getSnapshot().hasEarlier).toBe(true);

			// The window trims 11 and 12 as 13 and 14 arrive.
			stream.push({
				...empty,
				entries: [delivered(13, 'thirteen', 'r13'), delivered(14, 'fourteen', 'r14')],
				before: 12,
			});
			await until(conversation, (current) => current.messages.length === 6);
			await conversation.loadEarlier();

			const loaded = conversation.getSnapshot();
			expect(loaded.messages.map((message) => message.id)).toEqual([
				'entry:7',
				'entry:8',
				'entry:10',
				'entry:11',
				'entry:12',
				'entry:13',
				'entry:14',
			]);
			expect(loaded.hasEarlier).toBe(false);
			unsubscribe();
		});

		it('starts over from a window that does not continue the entries held when the stream re-attaches', async () => {
			const stream = channel();
			const conversation = createConversation(fakeClient({ watch: stream.watch }));
			const unsubscribe = conversation.subscribe(() => {});
			stream.push({ ...empty, entries: [delivered(1, 'one', 'r1'), delivered(2, 'two', 'r2')] });
			await until(conversation, (current) => current.messages.length === 2);

			// A re-attached stream's window: entries 3 to 8 were committed while it was away.
			stream.push({
				...empty,
				entries: [delivered(9, 'nine', 'r9'), delivered(10, 'ten', 'r10')],
				before: 8,
			});
			const resumed = await until(conversation, (current) =>
				current.messages.some((message) => message.id === 'entry:9'),
			);

			expect(resumed.messages.map((message) => message.id)).toEqual(['entry:9', 'entry:10']);
			expect(resumed.hasEarlier).toBe(true);
			unsubscribe();
		});
	});
});
