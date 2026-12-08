import type {
	AssistantConversationMessage,
	CompactionConversationMessage,
	DataConversationMessage,
	LocalUserMessage,
	PiUserConversationMessage,
	ResetConversationMessage,
	UserConversationMessage,
} from '@flue/react';
import { AlertCircle, Bot, Check, Copy, History, Radio, Square } from 'lucide-react';
import { useState } from 'react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Button } from '@/components/ui/button';
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker';
import { Message, MessageAvatar, MessageContent, MessageFooter } from '@/components/ui/message';
import { isVisiblePart, partsOf } from '@/lib/parts';
import { cn } from '@/lib/utils';
import { usePreferences } from '@/state/preferences';
import { DataPart, MessagePart } from './message-parts';

export type UserGroupMessage = UserConversationMessage | LocalUserMessage;
export type AssistantGroupMessage = AssistantConversationMessage | DataConversationMessage;
/** Messages Pi placed itself: continuation text, compaction summaries, and resets. */
export type PiGroupMessage =
	PiUserConversationMessage | CompactionConversationMessage | ResetConversationMessage;

export interface GroupEvent {
	type: 'response-aborted' | 'response-failed';
	text: string;
}

/**
 * A run of consecutive same-role messages rendered as one visual block. A single
 * assistant reply often spans several messages (a tool-calling turn, then an
 * answer turn) plus data writes; grouping gives it one avatar and one footer
 * instead of repeating them per message.
 */
export type MessageGroup =
	| { id: string; role: 'user'; messages: UserGroupMessage[] }
	| { id: string; role: 'pi'; message: PiGroupMessage }
	| {
			id: string;
			role: 'assistant';
			messages: AssistantGroupMessage[];
			event?: GroupEvent;
	  };

/** Concatenated answer text (reasoning excluded) for the copy button. */
function answerText(messages: AssistantGroupMessage[]): string {
	return messages
		.flatMap((message) => (message.type === 'assistant' ? partsOf(message) : []))
		.map((part) => (part.type === 'text' ? part.text : ''))
		.join('');
}

/**
 * Relative "time ago" for the reply footer: agent-authored `timestamp`
 * metadata when present (`useResponseStart` / `useResponseFinish`), otherwise
 * the assistant message's own timestamp.
 */
function relativeTime(value: unknown): string | undefined {
	const at =
		typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN;
	if (Number.isNaN(at)) return undefined;
	const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
	if (seconds < 60) return 'just now';
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

function UserGroup({ messages }: { messages: UserGroupMessage[] }) {
	return (
		<Message align="end">
			<MessageContent>
				{messages.map((message) => {
					const delivered = message.message;
					const failure =
						message.type === 'local' && message.status === 'failed' ? message.error : undefined;
					const pending = message.type === 'local' && message.status !== 'failed';
					const attachments = delivered.kind === 'user' ? (delivered.attachments ?? []) : [];
					return (
						<div
							key={message.id}
							className={cn('flex flex-col items-end gap-1.5', pending && 'opacity-70')}
						>
							{delivered.kind === 'signal' ? (
								<span className="flex items-center gap-1 font-mono text-xs text-muted-foreground">
									<Radio className="size-3" />
									{delivered.type}
								</span>
							) : null}
							{delivered.body ? (
								<Bubble align="end" className={failure ? 'border border-destructive' : undefined}>
									<BubbleContent>
										<p className="whitespace-pre-wrap break-words">{delivered.body}</p>
									</BubbleContent>
								</Bubble>
							) : null}
							{attachments.map((attachment, index) => (
								<img
									key={index}
									src={`data:${attachment.mimeType};base64,${attachment.data}`}
									alt={attachment.filename ?? attachment.mimeType}
									className="my-1.5 max-h-64 w-fit rounded-lg border border-border object-contain"
								/>
							))}
							{failure ? (
								<span className="flex items-center gap-1 text-xs text-destructive">
									<AlertCircle className="size-3.5" />
									Failed to send. {failure.message}
								</span>
							) : null}
						</div>
					);
				})}
			</MessageContent>
		</Message>
	);
}

function AssistantGroup({
	messages,
	event,
	settled,
}: {
	messages: AssistantGroupMessage[];
	event?: GroupEvent;
	settled: boolean;
}) {
	const { showThinking } = usePreferences();
	const [copied, setCopied] = useState(false);
	const last = messages.findLast((message) => message.type === 'assistant');
	// Agent-authored response metadata lands on the response's final answer.
	const metadata = last?.metadata ?? {};
	const model = typeof metadata.model === 'string' ? metadata.model : last?.message.model;
	const timeAgo = relativeTime(metadata.timestamp ?? last?.message.timestamp);

	const copy = async () => {
		try {
			await navigator.clipboard.writeText(answerText(messages));
			setCopied(true);
			setTimeout(() => setCopied(false), 1200);
		} catch {
			// Clipboard may be blocked; ignore.
		}
	};

	return (
		<Message align="start" className="group">
			<MessageAvatar>
				<Avatar>
					<AvatarFallback>
						<Bot className="size-4" />
					</AvatarFallback>
				</Avatar>
			</MessageAvatar>
			<MessageContent>
				<div className="min-w-0">
					{messages.flatMap((message) =>
						message.type === 'data'
							? [<DataPart key={message.id} name={message.name} data={message.data} />]
							: partsOf(message)
									.map((part, index) => ({ part, key: `${message.id}:${index}` }))
									.filter(({ part }) => isVisiblePart(part, showThinking))
									.map(({ part, key }) => <MessagePart key={key} part={part} />),
					)}
					{event ? (
						<Marker variant="border" className="my-1.5">
							<MarkerIcon>
								{event.type === 'response-failed' ? (
									<AlertCircle className="size-3.5" />
								) : (
									<Square className="size-3.5 fill-current" />
								)}
							</MarkerIcon>
							<MarkerContent>{event.text}</MarkerContent>
						</Marker>
					) : null}
				</div>
				{/* The footer (and its hover affordance) appears only once the reply has
            settled, so streaming replies stay quiet until they're done. */}
				{settled && !event ? (
					<MessageFooter className="opacity-0 transition-opacity group-hover:opacity-100">
						<Button
							variant="ghost"
							size="sm"
							className="h-7 gap-1.5 px-2 text-xs text-muted-foreground"
							onClick={copy}
						>
							{copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
							{copied ? 'Copied' : 'Copy'}
						</Button>
						{model ? <span className="text-xs text-muted-foreground">{model}</span> : null}
						{timeAgo ? <span className="text-xs text-muted-foreground">{timeAgo}</span> : null}
					</MessageFooter>
				) : null}
			</MessageContent>
		</Message>
	);
}

/** The text of a Pi user message. */
function userText(message: PiUserConversationMessage['message']): string {
	return typeof message.content === 'string'
		? message.content
		: message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
}

function PiNote({ message }: { message: PiGroupMessage }) {
	const label =
		message.type === 'pi.compaction'
			? 'Context compacted'
			: message.type === 'pi.reset'
				? 'Conversation reset'
				: undefined;
	const text = message.message ? userText(message.message) : undefined;
	return (
		<Marker variant="border" className="my-1.5">
			<MarkerIcon>
				{label ? <History className="size-3.5" /> : <Radio className="size-3.5" />}
			</MarkerIcon>
			<MarkerContent>
				{label ? <span className="font-medium">{label}</span> : null}
				{text ? <p className="whitespace-pre-wrap break-words">{text}</p> : null}
			</MarkerContent>
		</Marker>
	);
}

export function MessageItem({ group, settled }: { group: MessageGroup; settled: boolean }) {
	if (group.role === 'pi') return <PiNote message={group.message} />;
	return group.role === 'user' ? (
		<UserGroup messages={group.messages} />
	) : (
		<AssistantGroup messages={group.messages} event={group.event} settled={settled} />
	);
}
