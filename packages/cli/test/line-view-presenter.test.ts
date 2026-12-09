import type { ConversationView, EntryRecord, LiveState } from '@flue/sdk';
import { describe, expect, it } from 'vitest';
import { createLineViewPresenter } from '../src/lib/line-view-presenter.ts';

/** Incidental Pi fields the presenter never reads. */
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: unknown[], stopReason = 'stop', errorMessage?: string) {
	return {
		role: 'assistant',
		api: 'faux',
		provider: 'faux',
		model: 'faux-model',
		stopReason,
		timestamp: 0,
		usage,
		content,
		...(errorMessage === undefined ? {} : { errorMessage }),
	};
}

function entry(id: number, message: unknown, byTaskId?: number): EntryRecord {
	return {
		id,
		conversationId: 1,
		kind: 'pi.message',
		model: [message],
		...(byTaskId === undefined ? {} : { byTaskId }),
	} as unknown as EntryRecord;
}

function toolResult(id: number, callId: string, isError = false): EntryRecord {
	return entry(id, { role: 'toolResult', toolCallId: callId, toolName: 'x', content: [], isError });
}

function view(entries: EntryRecord[], live: LiveState = {}): ConversationView {
	return {
		conversation: {},
		entries,
		docs: { 'pi.live': live },
	} as unknown as ConversationView;
}

/** A run whose generation task 7 streams `message`. */
function streaming(entries: EntryRecord[], message: unknown): ConversationView {
	return view(entries, {
		run: { taskId: 7, inputs: [1] },
		generation: { attempt: 1, message },
	} as LiveState);
}

const user = entry(1, { role: 'user', content: 'hi', timestamp: 0 });

describe('createLineViewPresenter()', () => {
	it('streams assistant text as indented lines and announces tool calls when they start and end', () => {
		const lines: string[] = [];
		const presenter = createLineViewPresenter({ write: (line) => lines.push(line) });
		const call = { type: 'toolCall', id: 't1', name: 'bash', arguments: {} };
		const answer = assistant([{ type: 'text', text: 'hello\n' }, call], 'toolUse');

		presenter.baseline(undefined);
		presenter.present(streaming([user], assistant([{ type: 'text', text: 'hel' }])));
		presenter.present(streaming([user], assistant([{ type: 'text', text: 'hello\n' }])));
		presenter.present(
			view([user, entry(2, answer, 7)], {
				run: { taskId: 8, inputs: [1] },
				tools: [{ callId: 't1', name: 'bash', status: 'running' }],
			} as LiveState),
		);
		presenter.present(view([user, entry(2, answer, 7), toolResult(3, 't1')]));

		expect(lines).toEqual(['  hello', 'tool bash', 'tool done bash']);
	});

	it('presents nothing the conversation held before the send', () => {
		const lines: string[] = [];
		const presenter = createLineViewPresenter({ write: (line) => lines.push(line) });
		const before = [user, entry(2, assistant([{ type: 'text', text: 'earlier\n' }]), 3)];

		presenter.baseline(view(before));
		presenter.present(
			view([...before, entry(4, assistant([{ type: 'text', text: 'later\n' }]), 5)]),
		);

		expect(lines).toEqual(['  later']);
	});

	it('prints the text a committed message carries beyond the presented partials', () => {
		const lines: string[] = [];
		const presenter = createLineViewPresenter({ write: (line) => lines.push(line) });

		presenter.present(streaming([user], assistant([{ type: 'text', text: 'hello ' }])));
		presenter.present(
			view([user, entry(2, assistant([{ type: 'text', text: 'hello world' }]), 7)]),
		);
		presenter.flush();

		expect(lines).toEqual(['  hello world']);
	});

	it('announces retries and failed responses', () => {
		const lines: string[] = [];
		const presenter = createLineViewPresenter({ write: (line) => lines.push(line) });
		const retrying = {
			run: { taskId: 7, inputs: [1] },
			generation: { attempt: 1, retry: { at: Date.now(), error: '503 overloaded' } },
		} as LiveState;

		presenter.present(view([user], retrying));
		presenter.present(view([user], retrying));
		presenter.present(view([user, entry(2, assistant([], 'error', 'quota exhausted'), 7)]));

		expect(lines).toEqual(['retry 1 in 0s: 503 overloaded', 'error quota exhausted']);
	});
});
