import {
	type AssistantConversationMessage,
	type ConversationView,
	conversationMessages,
	type LiveState,
} from '@flue/sdk';

export interface LineViewPresenterOptions {
	write(line: string): void;
	dim?: (value: string) => string;
	textHeading?: string;
	textIndent?: string;
}

export interface LineViewPresenter {
	/**
	 * The conversation as it stood before this send, absent when the send
	 * creates the instance. Nothing it holds is presented.
	 */
	baseline(view: ConversationView | undefined): void;
	/** Present what a later view of the conversation adds. */
	present(view: ConversationView): void;
	flush(): void;
}

type BlockKind = 'text' | 'thinking';

/**
 * Renders one conversation's views, as `watch()` yields them, as terminal
 * lines: the assistant's text (and thinking) as it streams, tool calls as
 * they start and end, retries, compactions, and failed responses. Each view
 * is projected with `conversationMessages()` and compared with what has
 * been presented, per assistant message and content block, so a committed
 * message carrying text its throttled partials never showed still prints in
 * full, and views that skip commits lose nothing.
 */
export function createLineViewPresenter(options: LineViewPresenterOptions): LineViewPresenter {
	const dim = options.dim ?? ((value: string) => value);
	const textIndent = options.textIndent ?? '  ';
	/** Each kind's unfinished last line: a line prints whole, even while the stream alternates kinds. */
	const buffers: Record<BlockKind, string> = { text: '', thinking: '' };
	/** The kind of the last streamed line, so a heading marks each switch; cleared by `flush()`. */
	let lastKind: BlockKind | undefined;
	/** What has been presented of each assistant message, by message id, then content block index. */
	const presented = new Map<string, Map<number, string>>();
	/** The assistant message whose content streams now. */
	let streamingId: string | undefined;
	/** Tool calls whose start, and whose end, has been presented, by call id. */
	const startedTools = new Set<string>();
	const endedTools = new Set<string>();
	/** Assistant messages whose failure has been presented. */
	const failedMessages = new Set<string>();
	/** Retries, compactions, and compaction failures presented, by key. */
	const seenLive = new Set<string>();

	const writeLine = (kind: BlockKind, line: string) => {
		if (kind !== lastKind) {
			if (kind === 'thinking') options.write(dim('thinking'));
			else if (options.textHeading) options.write(options.textHeading);
			lastKind = kind;
		}
		options.write(kind === 'thinking' ? dim(`  ${line}`) : `${textIndent}${line}`);
	};
	const flushKind = (kind: BlockKind) => {
		const rest = buffers[kind];
		buffers[kind] = '';
		if (rest) writeLine(kind, rest);
	};
	const flush = () => {
		flushKind('thinking');
		flushKind('text');
		lastKind = undefined;
	};
	const append = (kind: BlockKind, delta: string) => {
		if (!delta) return;
		const lines = (buffers[kind] + delta).split('\n');
		buffers[kind] = lines.pop() ?? '';
		for (const line of lines) writeLine(kind, line);
	};

	/** Bring each text and thinking block of a message up to its current content. */
	const presentContent = (message: AssistantConversationMessage, show: boolean) => {
		let blocks = presented.get(message.id);
		if (blocks === undefined) {
			blocks = new Map();
			presented.set(message.id, blocks);
		}
		for (const [index, block] of message.message.content.entries()) {
			const kind: BlockKind | undefined =
				block.type === 'text' ? 'text' : block.type === 'thinking' ? 'thinking' : undefined;
			if (kind === undefined) continue;
			const full =
				block.type === 'text' ? block.text : block.type === 'thinking' ? block.thinking : '';
			const shown = blocks.get(index) ?? '';
			if (shown.startsWith(full)) continue;
			// A block that no longer extends what was shown belongs to a retried attempt: it prints anew.
			const restarted = !full.startsWith(shown);
			blocks.set(index, full);
			if (!show) continue;
			if (streamingId !== message.id || restarted) {
				// A new message or attempt starts: the previous one's last lines print first.
				flush();
				streamingId = message.id;
			}
			append(kind, restarted ? full : full.slice(shown.length));
		}
	};

	const presentTools = (message: AssistantConversationMessage, show: boolean) => {
		for (const tool of message.tools) {
			if (tool.status === 'pending') continue;
			if (!startedTools.has(tool.callId)) {
				startedTools.add(tool.callId);
				if (show) {
					flush();
					options.write(`${dim('tool')} ${tool.name}`);
				}
			}
			if (tool.status !== 'done' || endedTools.has(tool.callId)) continue;
			endedTools.add(tool.callId);
			if (!show) continue;
			// No result: the tool task faulted, was orphaned, or its run ended first.
			const failed = tool.result === undefined || tool.result.isError;
			options.write(`${dim(failed ? 'tool error' : 'tool done')} ${tool.name}`.trimEnd());
		}
	};

	const presentFailure = (message: AssistantConversationMessage, show: boolean) => {
		if (message.streaming || message.message.stopReason !== 'error') return;
		if (failedMessages.has(message.id)) return;
		failedMessages.add(message.id);
		if (!show) return;
		flush();
		options.write(dim(`error ${message.message.errorMessage ?? 'the response failed'}`));
	};

	const presentLive = (live: LiveState, show: boolean) => {
		const retry = live.generation?.retry;
		if (retry !== undefined) {
			const key = `retry:${live.generation?.attempt}:${retry.at}`;
			if (!seenLive.has(key)) {
				seenLive.add(key);
				if (show) {
					flush();
					const seconds = Math.max(0, Math.round((retry.at - Date.now()) / 1000));
					options.write(dim(`retry ${live.generation?.attempt} in ${seconds}s: ${retry.error}`));
				}
			}
		}
		for (const compaction of live.compactions ?? []) {
			const key = `compaction:${compaction.taskId}`;
			if (seenLive.has(key)) continue;
			seenLive.add(key);
			if (show) {
				flush();
				options.write(dim('compacting'));
			}
		}
		const failure = live.compactionFailure;
		if (failure !== undefined) {
			const key = `compaction-failure:${failure.taskId}`;
			if (!seenLive.has(key)) {
				seenLive.add(key);
				if (show) options.write(dim(`compaction failed: ${failure.error}`));
			}
		}
	};

	const update = (view: ConversationView, show: boolean) => {
		for (const message of conversationMessages(view)) {
			if (message.type !== 'assistant') continue;
			presentContent(message, show);
			presentTools(message, show);
			presentFailure(message, show);
		}
		presentLive((view.docs['pi.live'] ?? {}) as LiveState, show);
	};

	return {
		baseline(view) {
			if (view !== undefined) update(view, false);
		},
		present(view) {
			update(view, true);
		},
		flush,
	};
}
