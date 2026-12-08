import type { ConversationSnapshotMessage, ConversationStatus } from '@flue/react';
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker';
import {
	MessageScroller,
	MessageScrollerButton,
	MessageScrollerContent,
	MessageScrollerItem,
	MessageScrollerProvider,
	MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import { Spinner } from '@/components/ui/spinner';
import { isVisiblePart, partsOf } from '@/lib/parts';
import { usePreferences } from '@/state/preferences';
import { type GroupEvent, MessageItem, type MessageGroup } from './message-item';

function eventFor(outcome: 'aborted' | 'failed', detail?: string): GroupEvent {
	return outcome === 'aborted'
		? { type: 'response-aborted', text: 'Response was stopped.' }
		: {
				type: 'response-failed',
				text: detail
					? `The agent couldn't finish this response: ${detail}`
					: "The agent couldn't finish this response.",
			};
}

/**
 * Group adjacent messages from the same speaker into visual blocks: delivered
 * messages (and this client's not-yet-placed sends) on the user side; assistant
 * messages and data writes on the assistant side, dropping assistant messages
 * with nothing to show (e.g. only hidden reasoning).
 *
 * Failed and aborted responses are read from the transcript itself: an
 * assistant message that stopped with `aborted` or `error`, or an idle
 * conversation whose last response ends on a tool-calling turn. Pi follows
 * every tool round with another model turn unless the response is stopped,
 * so that last case is a response aborted mid-tool.
 */
function groupMessages(
	messages: ConversationSnapshotMessage[],
	showThinking: boolean,
	idle: boolean,
): MessageGroup[] {
	const groups: MessageGroup[] = [];
	// Whether the newest response so far ends on a tool-calling turn.
	let endsOnToolCall = false;

	for (const message of messages) {
		if (
			message.type === 'pi.user' ||
			message.type === 'pi.compaction' ||
			message.type === 'pi.reset'
		) {
			endsOnToolCall = false;
			groups.push({ id: message.id, role: 'pi', message });
			continue;
		}
		if (message.type === 'user' || message.type === 'local') {
			endsOnToolCall = false;
			const last = groups.at(-1);
			if (last?.role === 'user') last.messages.push(message);
			else groups.push({ id: message.id, role: 'user', messages: [message] });
			continue;
		}

		if (message.type === 'assistant') {
			endsOnToolCall = message.message.stopReason === 'toolUse' && message.tools.length > 0;
			const visible = partsOf(message).some((part) => isVisiblePart(part, showThinking));
			if (
				!visible &&
				message.message.stopReason !== 'aborted' &&
				message.message.stopReason !== 'error'
			) {
				continue;
			}
		}
		const last = groups.at(-1);
		const group: Extract<MessageGroup, { role: 'assistant' }> =
			last?.role === 'assistant' && !last.event
				? last
				: { id: message.id, role: 'assistant', messages: [] };
		if (group !== last) groups.push(group);
		group.messages.push(message);
		if (message.type === 'assistant') {
			const { stopReason, errorMessage } = message.message;
			if (stopReason === 'aborted') group.event = eventFor('aborted');
			else if (stopReason === 'error') group.event = eventFor('failed', errorMessage);
		}
	}
	if (idle && endsOnToolCall) {
		const last = groups.at(-1);
		const aborted = eventFor('aborted');
		if (last?.role === 'assistant' && !last.event) last.event = aborted;
		else
			groups.push({
				id: `event:${groups.length}`,
				role: 'assistant',
				messages: [],
				event: aborted,
			});
	}
	return groups;
}

export function MessageList({
	messages,
	status,
}: {
	messages: ConversationSnapshotMessage[];
	status: ConversationStatus;
}) {
	const { showThinking } = usePreferences();
	const busy = status === 'sending' || status === 'running';
	const groups = groupMessages(messages, showThinking, status === 'idle');
	// The group still in progress is the last one, skipping this client's sends
	// that are not placed yet: a message steered into a running answer trails it
	// until Pi places it, and must not mark the running group settled.
	const activeGroup = groups.findLast(
		(group) =>
			!(
				group.role === 'user' &&
				group.messages.every((message) => message.type === 'local' && message.status !== 'failed')
			),
	);

	// Show the transient "Thinking…" indicator while the agent is busy and the
	// newest assistant message shows no activity of its own: no streaming text,
	// no visible streaming reasoning, and no running tool (the caret and tool
	// spinner already signal activity). Data writes and steered messages that
	// trail it are skipped. This covers the initial wait, hidden reasoning, and
	// the gap between turns.
	const lastAssistant = messages.findLast((message) => message.type === 'assistant');
	const parts = lastAssistant ? partsOf(lastAssistant) : [];
	const lastText = parts.findLast((part) => part.type === 'text');
	const lastReasoning = parts.findLast((part) => part.type === 'reasoning');
	const active =
		!!lastAssistant &&
		(!!lastText?.streaming ||
			(showThinking && !!lastReasoning?.streaming) ||
			lastAssistant.tools.some((tool) => tool.status !== 'done'));
	const thinking = busy && !active;

	return (
		<MessageScrollerProvider autoScroll defaultScrollPosition="end">
			<MessageScroller className="min-h-0 flex-1">
				<MessageScrollerViewport>
					<MessageScrollerContent
						aria-busy={busy}
						className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6"
					>
						{groups.map((group) => (
							<MessageScrollerItem key={group.id} messageId={group.id}>
								<MessageItem group={group} settled={!(busy && group === activeGroup)} />
							</MessageScrollerItem>
						))}
						{thinking ? (
							<MessageScrollerItem>
								<Marker role="status">
									<MarkerIcon>
										<Spinner />
									</MarkerIcon>
									<MarkerContent className="shimmer">Thinking…</MarkerContent>
								</Marker>
							</MessageScrollerItem>
						) : null}
					</MessageScrollerContent>
				</MessageScrollerViewport>
				<MessageScrollerButton />
			</MessageScroller>
		</MessageScrollerProvider>
	);
}
