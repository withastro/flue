import type { ConversationView, DispatchReceipt, FlueClient } from '@flue/sdk';
import { act, renderHook, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { describe, expect, it } from 'vitest';
import { useFlueAgent } from '../src/use-agent.ts';

/** A view stream the test pushes views into. */
function channel() {
	const batches: ConversationView[] = [];
	let wake: (() => void) | undefined;
	return {
		push(view: ConversationView) {
			batches.push(view);
			wake?.();
		},
		async *watch(options?: { signal?: AbortSignal }) {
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
		},
	};
}

const empty = {
	conversation: { id: 1 },
	entries: [],
	docs: {},
} as unknown as ConversationView;

const delivered = {
	id: 1,
	conversationId: 1,
	kind: 'flue.message',
	data: { message: { kind: 'user', body: 'hi' }, requestId: 'r9' },
};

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

describe('useFlueAgent()', () => {
	it('renders the conversation and its run status as views arrive', async () => {
		const stream = channel();
		const client = fakeClient({ watch: stream.watch });
		const { result, unmount } = renderHook(() => useFlueAgent({ client }));

		expect(result.current.status).toBe('connecting');
		expect(result.current.messages).toEqual([]);

		act(() => stream.push(empty));
		await waitFor(() => expect(result.current.status).toBe('idle'));

		act(() =>
			stream.push({
				...empty,
				entries: [delivered],
				docs: { 'pi.live': { run: { taskId: 2, inputs: [9] } } },
			} as unknown as ConversationView),
		);
		await waitFor(() => expect(result.current.status).toBe('running'));
		expect(result.current.messages).toEqual([
			{
				type: 'user',
				id: 'entry:1',
				entryId: 1,
				message: { kind: 'user', body: 'hi' },
				requestId: 'r9',
			},
		]);

		act(() => stream.push({ ...empty, entries: [delivered] } as unknown as ConversationView));
		await waitFor(() => expect(result.current.status).toBe('idle'));
		unmount();
	});

	it('renders a message sent through the hook before its receipt arrives', async () => {
		const stream = channel();
		const client = fakeClient({ watch: stream.watch, dispatch: () => new Promise(() => {}) });
		const { result, unmount } = renderHook(() => useFlueAgent({ client }));
		act(() => stream.push(empty));
		await waitFor(() => expect(result.current.status).toBe('idle'));

		act(() => {
			void result.current.send('hello');
		});

		expect(result.current.status).toBe('sending');
		expect(result.current.messages).toEqual([
			{ type: 'local', id: 'local:0', message: { kind: 'user', body: 'hello' }, status: 'sending' },
		]);
		unmount();
	});

	it('follows the conversation when React StrictMode remounts the hook', async () => {
		const stream = channel();
		const client = fakeClient({ watch: stream.watch });
		const { result, unmount } = renderHook(() => useFlueAgent({ client }), { wrapper: StrictMode });

		act(() => stream.push(empty));
		await waitFor(() => expect(result.current.status).toBe('idle'));
		unmount();
	});
});
