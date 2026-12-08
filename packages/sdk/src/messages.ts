/**
 * Projects one conversation's Pi view into display messages: the active
 * transcript in entry order, Flue's delivered messages and data parts among
 * Pi's own entries, the streaming assistant partial, and each tool call with
 * its live progress.
 */
import type {
	AssistantMessage,
	Message,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from '@earendil-works/pi-ai';
import type {
	CompactionReason,
	ConversationView,
	EntryRecord,
	LiveState,
	TaskId,
	ToolSlot,
} from '@earendil-works/pi-durable';
import type { DeliveredMessage } from './types.ts';

/** One model-issued tool call: its arguments, live progress, and result. */
export interface ToolCallState {
	callId: string;
	name: string;
	args: Record<string, unknown>;
	/** Pi's tool slot status: `sleeping` or `waiting` while the call is parked; `done` once it has a result or its round ended. */
	status: 'pending' | 'running' | 'sleeping' | 'waiting' | 'done';
	/** Output the running tool published so far. */
	output?: string;
	/** The running tool's last `details()` value; its `data` holds the `useDataWriter` parts the call wrote. */
	details?: unknown;
	/** The tool result; absent while running, or when the tool task faulted or was aborted. */
	result?: ToolResultMessage;
}

/** A delivered message or signal (a `flue.message` entry, shown once the agent receives it). */
export interface UserConversationMessage {
	type: 'user';
	id: string;
	entryId: number;
	message: DeliveredMessage;
	/** The request id it shares with the input submission the agent answers. */
	requestId: string;
}

/**
 * An assistant message: committed, or the in-flight partial while
 * `streaming`. A failed or stopped response shows here as Pi recorded it:
 * `message.stopReason` is `'error'` or `'aborted'`, with `errorMessage`.
 */
export interface AssistantConversationMessage {
	type: 'assistant';
	/** Stays the same from the first streamed partial through the committed message. */
	id: string;
	/** Absent while streaming. */
	entryId?: number;
	message: AssistantMessage;
	/** The message's tool calls, in content order. */
	tools: ToolCallState[];
	streaming: boolean;
	/**
	 * Response metadata (`useResponseStart` and `useResponseFinish`), set on
	 * an answer: the committed message that directly follows its
	 * `flue.response` entry.
	 */
	metadata?: Record<string, unknown>;
}

/**
 * One `useDataWriter` part of a run, holding its latest value. The first
 * write to a name in a run places the part; later writes in the same run,
 * including those of a `useAgentFinish` continuation and of a message
 * steered into the run, update it in place. A tool call's writes arrive as
 * its `details.data`: on its running slot while it runs, and on its result.
 */
export interface DataConversationMessage {
	type: 'data';
	id: string;
	/**
	 * The entry that placed the part: the `flue.message` whose admission
	 * wrote it, the `flue.response` entry whose yield wrote it, or the
	 * assistant message whose tool call wrote it.
	 */
	entryId: number;
	name: string;
	data: unknown;
}

/**
 * A user message Pi placed itself (a `pi.user` entry), such as the signals a
 * `useAgentFinish` continuation appends.
 */
export interface PiUserConversationMessage {
	type: 'pi.user';
	id: string;
	entryId: number;
	message: UserMessage;
}

/**
 * A compaction summary (a `pi.compaction` entry), where it was written:
 * the model reads it in place of the entries before it.
 */
export interface CompactionConversationMessage {
	type: 'pi.compaction';
	id: string;
	entryId: number;
	/** The summary, as the model reads it. */
	message: UserMessage;
	reason: CompactionReason;
}

/**
 * A reset (a `pi.reset` entry), where it was written: the model reads
 * nothing before it but the handoff text, when a handoff wrote it.
 */
export interface ResetConversationMessage {
	type: 'pi.reset';
	id: string;
	entryId: number;
	/** The handoff text; absent for a plain reset. */
	message?: UserMessage;
}

export type ConversationMessage =
	| UserConversationMessage
	| PiUserConversationMessage
	| AssistantConversationMessage
	| DataConversationMessage
	| CompactionConversationMessage
	| ResetConversationMessage;

/**
 * The display messages of a conversation view: the entries of its window
 * in order, head markers (compaction summaries and resets) where they were
 * written, then the in-flight assistant partial from `pi.live`. The same
 * view always projects to the same messages, ids included.
 */
export function conversationMessages(view: ConversationView): ConversationMessage[] {
	return new Projection(view).messages;
}

class Projection {
	readonly messages: ConversationMessage[] = [];
	readonly #slots: ReadonlyMap<string, ToolSlot>;
	/** Each tool call's state, by call id, for its result entry and slot to update. */
	readonly #tools = new Map<string, { state: ToolCallState; issuer: number }>();
	/** Assistant message ids taken so far, so each stays unique. */
	readonly #ids = new Set<string>();
	/** The metadata of the `flue.response` entry projected last, waiting for the answer Pi commits right after it. */
	#metadata: Record<string, unknown> | undefined;
	/** The index of the message that started the current Pi run, where its data parts begin. */
	#runStart = -1;
	/** The generation in its tool round: inputs its `postTools` boundary places join the run. */
	#steerBy: TaskId | undefined;
	/** The generation that answered: a `pi.user` entry it placed is its `onYield` continuation. */
	#continueBy: TaskId | undefined;

	constructor(view: ConversationView) {
		const live = (view.docs['pi.live'] ?? {}) as LiveState;
		this.#slots = new Map((live.tools ?? []).map((slot) => [slot.callId, slot]));
		for (const entry of view.entries) this.#entry(entry);
		// A running call's data parts, from its slot; a done call's came with its result.
		for (const slot of live.tools ?? []) this.#toolData(slot.callId, slot.details);
		const partial = live.generation?.message as AssistantMessage | undefined;
		if (partial !== undefined) {
			// Named after the generation that streams it, as its committed entry will be.
			const named = live.run === undefined ? undefined : `generation:${live.run.taskId}`;
			const id = named !== undefined && !this.#ids.has(named) ? named : 'pending';
			this.messages.push({
				type: 'assistant',
				id,
				message: partial,
				tools: partial.content
					.filter((block): block is ToolCall => block.type === 'toolCall')
					.map((call) => ({
						callId: call.id,
						name: call.name,
						args: call.arguments,
						status: 'pending',
					})),
				streaming: true,
			});
		}
	}

	#entry(entry: EntryRecord): void {
		const id = `entry:${entry.id}`;
		const model = entry.model?.[0];
		if (entry.head !== undefined) {
			// A head marker: a compaction summary or reset, where it was written.
			const user = model?.role === 'user' ? model : undefined;
			if (entry.kind === 'pi.compaction' && user) {
				const { reason } = entry.data as { reason: CompactionReason };
				this.messages.push({ type: 'pi.compaction', id, entryId: entry.id, message: user, reason });
			} else if (entry.kind === 'pi.reset') {
				this.messages.push({
					type: 'pi.reset',
					id,
					entryId: entry.id,
					...(user ? { message: user } : {}),
				});
			}
			return;
		}
		if (entry.kind === 'flue.message') {
			const data = entry.data as {
				message: DeliveredMessage;
				requestId: string;
				dataParts?: Record<string, unknown>;
			};
			this.#input(entry);
			this.messages.push({
				type: 'user',
				id,
				entryId: entry.id,
				message: withAttachmentData(data.message, model),
				requestId: data.requestId,
			});
			// The parts its admission hooks wrote, in the run it starts or joins.
			for (const [name, value] of Object.entries(data.dataParts ?? {})) {
				this.#placeData({
					type: 'data',
					id: `${id}:data:${name}`,
					entryId: entry.id,
					name,
					data: value,
				});
			}
			return;
		}
		if (entry.kind === 'flue.response') {
			const data = entry.data as {
				metadata?: Record<string, unknown>;
				data?: Record<string, unknown>;
			};
			// The parts its yield's finish hooks wrote; its metadata goes on the answer after it.
			for (const [name, value] of Object.entries(data.data ?? {})) {
				this.#placeData({
					type: 'data',
					id: `${id}:data:${name}`,
					entryId: entry.id,
					name,
					data: value,
				});
			}
			this.#metadata = data.metadata;
			return;
		}
		if (entry.kind === 'pi.user' && model?.role === 'user') {
			this.#input(entry);
			this.messages.push({ type: 'pi.user', id, entryId: entry.id, message: model });
			return;
		}
		if (model?.role === 'assistant') {
			this.#assistant(entry, model);
			return;
		}
		if (model?.role === 'toolResult') {
			const tool = this.#tools.get(model.toolCallId);
			if (tool === undefined) return;
			tool.state.status = 'done';
			tool.state.result = model;
			this.#toolData(model.toolCallId, model.details);
		}
	}

	/**
	 * Track the Pi run an input entry belongs to. Entries carry no run, so
	 * this follows Pi's boundaries: the generation in a tool round places
	 * steered inputs at its `postTools` boundary, joining its run, and the
	 * generation that answered places its `onYield` continuation as a
	 * `pi.user` entry, keeping the run open. Any other input starts a run:
	 * placed at admission while idle, or at an answer's final boundary, which
	 * also places the run's further inputs. Every delivered message is a
	 * `flue.message` entry, so a `pi.user` entry its answering generation
	 * placed is that generation's continuation.
	 */
	#input(entry: EntryRecord): void {
		const by = entry.byTaskId;
		const joins =
			by !== undefined &&
			(by === this.#steerBy || (entry.kind === 'pi.user' && by === this.#continueBy));
		if (joins) return;
		this.#runStart = this.messages.length;
		this.#steerBy = by;
		this.#continueBy = undefined;
	}

	#assistant(entry: EntryRecord, message: AssistantMessage): void {
		const final = isFinalAnswer(message);
		const toolRound = message.stopReason === 'toolUse' && !final;
		this.#steerBy = toolRound ? entry.byTaskId : undefined;
		this.#continueBy = final ? entry.byTaskId : undefined;
		// The answer committed right after the response's `flue.response` entry carries
		// it. Any other assistant entry clears it: after a crash between the two
		// commits, the rerun request can end in a tool round or an error instead.
		const metadata = final ? this.#metadata : undefined;
		this.#metadata = undefined;
		// Named after the generation that wrote it, which is also the streamed partial's id.
		const named = entry.byTaskId === undefined ? undefined : `generation:${entry.byTaskId}`;
		const id = named !== undefined && !this.#ids.has(named) ? named : `entry:${entry.id}`;
		this.#ids.add(id);
		const tools = message.content
			.filter((block): block is ToolCall => block.type === 'toolCall')
			.map((call): ToolCallState => {
				const slot = this.#slots.get(call.id);
				const state: ToolCallState = {
					callId: call.id,
					name: call.name,
					args: call.arguments,
					// A call with no slot left its round; its result entry follows, unless it faulted.
					status: slot?.status ?? 'done',
					...(slot?.output === undefined ? {} : { output: slot.output }),
					...(slot?.details === undefined ? {} : { details: slot.details }),
				};
				this.#tools.set(call.id, { state, issuer: entry.id });
				return state;
			});
		this.messages.push({
			type: 'assistant',
			id,
			entryId: entry.id,
			message,
			tools,
			streaming: false,
			...(metadata === undefined ? {} : { metadata }),
		});
	}

	/**
	 * Place the parts a tool call wrote, its `details.data`, in its response,
	 * each placed by the assistant message that issued the call. A part keeps
	 * one id from the call's running slot through its result.
	 */
	#toolData(callId: string, details: unknown): void {
		const data = (details as { data?: unknown } | undefined)?.data;
		if (typeof data !== 'object' || data === null || Array.isArray(data)) return;
		const tool = this.#tools.get(callId);
		if (tool === undefined) return;
		for (const [name, value] of Object.entries(data)) {
			this.#placeData({
				type: 'data',
				id: `tool:${callId}:data:${name}`,
				entryId: tool.issuer,
				name,
				data: value,
			});
		}
	}

	/**
	 * Place one data write in its Pi run: the messages since the input that
	 * started it. The first write to a name places the part; a later one
	 * replaces its value in place, keeping its identity.
	 */
	#placeData(part: DataConversationMessage): void {
		const index = this.messages.findIndex(
			(message, at) => at > this.#runStart && message.type === 'data' && message.name === part.name,
		);
		const placed = this.messages[index];
		if (placed?.type === 'data') this.messages[index] = { ...placed, data: part.data };
		else this.messages.push(part);
	}
}

/** Whether Pi answers with this assistant message rather than running tools or retrying: its final-answer rule. */
function isFinalAnswer(message: AssistantMessage): boolean {
	if (message.stopReason === 'stop' || message.stopReason === 'length') return true;
	return (
		message.stopReason === 'toolUse' && !message.content.some((block) => block.type === 'toolCall')
	);
}

/**
 * A `flue.message` entry's delivered message with its attachments' bytes: the
 * entry stores each attachment without `data`, which lives once in the user
 * message's image blocks, in attachment order.
 */
function withAttachmentData(
	message: DeliveredMessage,
	model: Message | undefined,
): DeliveredMessage {
	if (message.kind !== 'user' || message.attachments === undefined) return message;
	const content = model?.role === 'user' ? model.content : undefined;
	const images = Array.isArray(content) ? content.filter((block) => block.type === 'image') : [];
	return {
		...message,
		attachments: message.attachments.map((attachment, index) => ({
			...attachment,
			data: images[index]?.data ?? '',
		})),
	};
}
