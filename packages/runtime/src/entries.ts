/**
 * Flue's durable vocabulary on Pi Durable: the documents and entry kinds one
 * instance's storage holds next to Pi's own, the readers of a run's entries,
 * and the validation of delivered messages.
 */

import type { Context } from '@earendil-works/chord/context';
import type { JsonRepresentation, JsonValue } from '@earendil-works/chord/json';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import {
	type Conversation,
	type ConversationId,
	defineDoc,
	defineEntry,
	type EntryId,
	type EntryRecord,
	type Harness,
	type JsonObject,
	LiveDoc,
	type Storage,
	type SubmissionId,
	type TypedEntry,
} from '@earendil-works/pi-durable';
import { DEFAULT_IMAGE_LIMITS } from '@earendil-works/pi-durable/tools';
import * as v from 'valibot';
import { formatIssues, InvalidRequestError } from './errors.ts';
import type {
	AgentAppendMessage,
	DeliveredAttachment,
	DeliveredMessage,
	DispatchRequest,
} from './types.ts';
import { decodeBase64, isRecord, normalizeIssue } from './util.ts';

/**
 * The instance's own state: its `usePersistentState` values, and the
 * creation data `useInitialData()` returns, recorded with its first admitted
 * message. One storage is one instance, so the document is session-scoped.
 * Every instance's storage holds it, and Pi refuses a stored version the
 * definition cannot read: a higher `version` ships with a `migrate` from the
 * previous one, or no existing instance opens.
 */
export type FlueInstanceState = {
	values: JsonObject;
	initialData?: JsonValue;
};

export const FlueInstanceDoc = defineDoc<FlueInstanceState>({
	kind: 'flue.instance',
	version: 1,
	scope: 'session',
	initial: () => ({ values: {} }),
	// Every change writes a full base, so opening an instance reads one
	// record, not a delta log that grows with each state write.
	checkpointWhen: () => true,
});

/**
 * The UTF-8 length of `value` as JSON: what a store with a limit on one
 * stored value (Durable Object SQLite) counts against it.
 */
export function jsonByteLength(value: unknown): number {
	const text = JSON.stringify(value) ?? '';
	let bytes = text.length;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code < 0x80) continue;
		if (code < 0x800) bytes += 1;
		else if (code >= 0xd800 && code <= 0xdbff) {
			// A surrogate pair, two UTF-16 units, is four bytes; JSON escapes lone surrogates.
			bytes += 2;
			index++;
		} else bytes += 2;
	}
	return bytes;
}

/**
 * A delivered message: the entry its input is placed as, whose model message
 * is what the model reads. `message` is the delivered message without its
 * attachments' `data`: the bytes are stored once, as the model message's image
 * blocks, and {@link deliveredMessage} reads them back from there.
 * `requestId` is the input submission's request id;
 * `startMetadata` holds the `useResponseStart` result, merged into the
 * metadata of each answer the run that answers it yields. `dataParts`
 * holds the `useDataWriter` parts its admission hooks wrote, parts of the
 * run it starts or joins.
 */
export type FlueMessageData = {
	message: JsonRepresentation<StoredDeliveredMessage>;
	// Also on Pi's submission record, but snapshots carry no submission records and inbox
	// items no request id; the SDK matches its optimistic sends to placed messages by this one.
	requestId: string;
	startMetadata?: JsonObject;
	dataParts?: Record<string, JsonValue>;
};

/** A {@link DeliveredMessage} as a `flue.message` entry stores it: attachments without `data`. */
export type StoredDeliveredMessage =
	| Exclude<DeliveredMessage, { kind: 'user' }>
	| (Omit<Extract<DeliveredMessage, { kind: 'user' }>, 'attachments'> & {
			attachments?: Omit<DeliveredAttachment, 'data'>[];
	  });

export const FlueMessageEntry = defineEntry<FlueMessageData>('flue.message');

/** The form of `message` a `flue.message` entry stores: its attachments without their `data`. */
export function storedDeliveredMessage(message: DeliveredMessage): StoredDeliveredMessage {
	if (message.kind !== 'user' || message.attachments === undefined) return message;
	return {
		...message,
		attachments: message.attachments.map(({ data: _, ...attachment }) => attachment),
	};
}

/**
 * The delivered message a `flue.message` entry holds: its stored message with
 * each attachment's `data` read from the model message's image blocks, which
 * {@link deliveredMessageContent} wrote in attachment order.
 */
export function deliveredMessage(entry: TypedEntry<FlueMessageData>): DeliveredMessage {
	const message = entry.data.message as StoredDeliveredMessage;
	if (message.kind !== 'user') return message;
	const { attachments, ...rest } = message;
	if (attachments === undefined) return rest;
	const content = entry.model?.[0]?.content;
	const images = Array.isArray(content) ? content.filter((block) => block.type === 'image') : [];
	return {
		...rest,
		attachments: attachments.map((attachment, index) => ({
			...attachment,
			data: images[index]?.data ?? '',
		})),
	};
}

/**
 * What a yield adds to its answer, display-only: `metadata` is the answer's
 * metadata (the start metadata of the run's inputs merged with
 * `useResponseFinish` output), and `data` the latest value of each
 * `useDataWriter` part the yield's `useAgentFinish` callbacks wrote. Written
 * at each yield that has either, directly before Pi appends the answer.
 */
export const FlueResponseEntry = defineEntry<{
	metadata?: JsonObject;
	data?: Record<string, JsonValue>;
}>('flue.response');

/** What the model sees for a delivered message: its text, signals as `<signal>` XML, plus images; never a user message's `metadata`. */
export function deliveredMessageContent(message: DeliveredMessage): (TextContent | ImageContent)[] {
	if (message.kind === 'signal') {
		return [{ type: 'text', text: renderSignal(message) }];
	}
	const blocks: (TextContent | ImageContent)[] = [{ type: 'text', text: message.body }];
	for (const attachment of message.attachments ?? []) {
		if (attachment.type === 'image') {
			blocks.push({ type: 'image', data: attachment.data, mimeType: attachment.mimeType });
		}
	}
	return blocks;
}

/**
 * A signal as the `<signal>` XML the model reads: a signal delivered message
 * or a `ctx.append` signal, rendered as `<tagName type="...">body</tagName>`.
 */
export function renderSignal(signal: Omit<AgentAppendMessage, 'kind'>): string {
	const tagName = signal.tagName ?? 'signal';
	const pairs: [string, string][] = [
		['type', signal.type],
		...Object.entries(signal.attributes ?? {}),
	];
	const attributes = pairs
		.map(([name, value]) => ` ${escapeXmlAttribute(name)}="${escapeXmlAttribute(value)}"`)
		.join('');
	return `<${tagName}${attributes}>\n${escapeXmlText(signal.body)}\n</${tagName}>`;
}

function escapeXmlText(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeXmlAttribute(value: string): string {
	return escapeXmlText(value).replaceAll('"', '&quot;');
}

/**
 * The newest `flue.message` in a conversation's whole history, compacted or
 * reset ranges included, with its entry. Entries are read newest first in
 * pages that start at one entry and double, so reopening an instance whose
 * newest delivery is recent does not load older entries' payloads (inline
 * images included).
 */
export async function newestDelivery(
	conversation: Conversation,
	context: Context,
): Promise<{ entry: EntryId; message: DeliveredMessage } | undefined> {
	let cursor: Parameters<Conversation['entries']>[2];
	let limit = 1;
	do {
		const page = await conversation.entries({ order: 'descending' }, limit, cursor, context);
		limit = Math.min(limit * 2, 64);
		for (const entry of page.items) {
			if (FlueMessageEntry.is(entry)) return { entry: entry.id, message: deliveredMessage(entry) };
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return undefined;
}

/** Text of an assistant entry's message. */
export function assistantText(entry: EntryRecord | undefined): string {
	const message = entry?.model?.[0];
	if (message?.role !== 'assistant') return '';
	return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
}

/** A conversation's entries from `from` on, up to `to` when given, inclusive and ascending. */
export async function entriesBetween(
	conversation: Conversation,
	range: { from: EntryId; to?: EntryId },
	context: Context,
): Promise<EntryRecord[]> {
	const entries: EntryRecord[] = [];
	let cursor: Parameters<Conversation['entries']>[2];
	do {
		const page = await conversation.entries(
			{
				minEntryId: range.from,
				...(range.to !== undefined ? { maxEntryId: range.to } : {}),
				order: 'ascending',
			},
			200,
			cursor,
			context,
		);
		entries.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return entries;
}

// ─── Run ranges ─────────────────────────────────────────────────────────────
//
// Which entries belong to a run rests on one invariant: a conversation places
// its inputs in submission order, and every input of a run settles with that
// run's answer. A run's range starts at its first input's entry. The readers
// below find that start from what each caller has: Pi's live run, a settled
// input record, or a prompt's settled input and answer.

/**
 * The first entry of the run the root is answering now: Pi's live
 * `run.first`, the first input the boundary that started the run placed (a
 * root places only inputs, so it is the run's first input's entry); a
 * continuation keeps it. `undefined` when the root is not running.
 */
export async function liveRunStart(
	harness: Pick<Harness, 'snapshot'>,
	root: Conversation,
	context: Context,
): Promise<EntryId | undefined> {
	return (await harness.snapshot(LiveDoc, root.id, context))?.run?.first;
}

/**
 * The entry of the first input of the settled run that answered `record`:
 * the earliest input before it that settled with the same answer.
 */
export async function settledRunStart(
	storage: Pick<Storage, 'scanSubmissions'>,
	conversationId: ConversationId,
	record: { id: SubmissionId; entry: EntryId; answer: EntryId },
	context: Context,
): Promise<EntryId> {
	let start = record.entry;
	let cursor: Parameters<Storage['scanSubmissions']>[2];
	do {
		const page = await storage.scanSubmissions(
			{ conversationId, status: 'done', order: 'descending' },
			50,
			cursor,
			context,
		);
		for (const settled of page.items) {
			if (settled.id >= record.id || settled.type !== 'input') continue;
			if (settled.answer !== record.answer) return start;
			start = settled.entry;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return start;
}

/**
 * A settled prompt's run in a conversation that runs one prompt at a time:
 * its input's entry up to the entry before the next prompt's input, the
 * first user message after the run's answer, or to the end when there is
 * none. The run's tool results land after its answer, so the range runs
 * past it.
 */
export async function promptRunEntries(
	conversation: Conversation,
	record: { entry: EntryId; answer: EntryId },
	context: Context,
): Promise<EntryRecord[]> {
	const entries = await entriesBetween(conversation, { from: record.entry }, context);
	const next = entries.findIndex(
		(entry) => entry.id > record.answer && entry.model?.[0]?.role === 'user',
	);
	return next === -1 ? entries : entries.slice(0, next);
}

/**
 * A settled run's entries, from its first input's entry through its answer
 * and the tool results that follow it: a run a tool ended with
 * `control: { terminate: true }` answers with the message that made the
 * calls, and their results land after it. The range stops at the first later
 * message that is not a tool result, so a later run's entries stay out.
 */
export async function settledRunEntries(
	conversation: Conversation,
	range: { from: EntryId; answer: EntryId },
	context: Context,
): Promise<EntryRecord[]> {
	const entries: EntryRecord[] = [];
	let cursor: Parameters<Conversation['entries']>[2];
	do {
		const page = await conversation.entries(
			{ minEntryId: range.from, order: 'ascending' },
			200,
			cursor,
			context,
		);
		for (const entry of page.items) {
			if (entry.id > range.answer) {
				const role = entry.model?.[0]?.role;
				if (role !== undefined && role !== 'toolResult') return entries;
				if (FlueMessageEntry.is(entry) || FlueResponseEntry.is(entry)) return entries;
			}
			entries.push(entry);
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return entries;
}

/** The data parts a tool result entry carries: its call's `details.data`. */
export function toolData(entry: EntryRecord): Record<string, JsonValue> | undefined {
	const message = entry.model?.[0];
	if (message?.role !== 'toolResult') return undefined;
	const data = (message.details as { data?: unknown } | undefined)?.data;
	return isRecord(data) ? (data as Record<string, JsonValue>) : undefined;
}

// ─── Delivered-message validation ───────────────────────────────────────────

/**
 * Base64 length cap on the images one message, tool result, or prompt carries
 * together: Pi's own image limit, which its `read` tool applies to an image's
 * base64 length (4.5 MiB).
 */
export const MAX_IMAGE_DATA_LENGTH = DEFAULT_IMAGE_LIMITS.maxBytes;

/** The summed base64 length of the image blocks in `content`. */
export function imageDataLength(content: readonly (TextContent | ImageContent)[]): number {
	return content.reduce(
		(total, block) => total + (block.type === 'image' ? block.data.length : 0),
		0,
	);
}

/**
 * Image types every vision provider pi-ai drives accepts (Anthropic and
 * Bedrock reject anything else). A delivered attachment is persisted into the
 * conversation, so a type one provider rejects would fail every later turn.
 */
const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;

/**
 * Whether `data` is canonical padded base64 (no whitespace, no `data:` URL
 * prefix), checked in one pass: a backtracking regex overflows V8's stack on
 * image data within {@link MAX_IMAGE_DATA_LENGTH}.
 */
function isBase64(data: string): boolean {
	if (data.length % 4 !== 0) return false;
	const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
	for (let index = 0; index < data.length - padding; index++) {
		const code = data.charCodeAt(index);
		const valid =
			(code >= 65 && code <= 90) || // A-Z
			(code >= 97 && code <= 122) || // a-z
			(code >= 48 && code <= 57) || // 0-9
			code === 43 || // +
			code === 47; // /
		if (!valid) return false;
	}
	return true;
}

/** Whether the leading bytes of base64 `data` are the signature of an image of `mimeType`. */
function hasImageSignature(data: string, mimeType: (typeof IMAGE_MIME_TYPES)[number]): boolean {
	let bytes: Uint8Array;
	try {
		// 16 base64 characters decode to the 12 bytes the longest signature (WebP) spans.
		bytes = decodeBase64(data.slice(0, 16));
	} catch {
		return false;
	}
	const ascii = (offset: number, text: string) =>
		[...text].every((character, index) => bytes[offset + index] === character.charCodeAt(0));
	switch (mimeType) {
		case 'image/jpeg':
			return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
		case 'image/png':
			return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, i) => bytes[i] === byte);
		case 'image/gif':
			return ascii(0, 'GIF87a') || ascii(0, 'GIF89a');
		case 'image/webp':
			return ascii(0, 'RIFF') && ascii(8, 'WEBP');
	}
}

/** Attachment shape for a `DeliveredMessage`'s `attachments`. */
const DeliveredAttachmentSchema = v.pipe(
	v.object({
		type: v.literal('image'),
		data: v.pipe(
			v.string(),
			v.nonEmpty('Image data must not be empty.'),
			v.check(isBase64, 'Image data must be base64-encoded.'),
		),
		mimeType: v.picklist(
			IMAGE_MIME_TYPES,
			`Image "mimeType" must be one of ${IMAGE_MIME_TYPES.join(', ')}.`,
		),
		filename: v.optional(v.string()),
	}),
	v.check(
		(attachment) => hasImageSignature(attachment.data, attachment.mimeType),
		'Image data does not match its "mimeType".',
	),
);

/** The message for a delivered-message object that is not an object or carries a field the shape lacks. */
const rejectUnknownField = (issue: v.ObjectIssue | v.StrictObjectIssue) =>
	issue.expected === 'never' ? `unknown field ${issue.received}` : issue.message;

const DeliveredUserMessageSchema = v.strictObject(
	{
		kind: v.literal('user'),
		body: v.string(),
		attachments: v.optional(
			v.pipe(
				v.array(DeliveredAttachmentSchema),
				v.check(
					(attachments) => imageDataLength(attachments) <= MAX_IMAGE_DATA_LENGTH,
					`Attachments exceed the ${MAX_IMAGE_DATA_LENGTH} character limit on a message's image data.`,
				),
			),
		),
		metadata: v.optional(
			v.pipe(
				v.record(v.string(), v.unknown()),
				v.check(
					(metadata) => !Array.isArray(metadata),
					'Message "metadata" must be a JSON object.',
				),
			),
		),
	},
	rejectUnknownField,
);

/** A `kind: 'signal'` delivered message; `ctx.append` validates the same fields. */
export const DeliveredSignalMessageSchema = v.strictObject(
	{
		kind: v.literal('signal'),
		type: v.pipe(v.string(), v.nonEmpty('Signal message "type" must not be empty.')),
		body: v.string(),
		attributes: v.optional(v.record(v.string(), v.string())),
		// The tag name is rendered unescaped as the signal's XML envelope in model
		// context, so it must be a valid XML name — anything looser would let a
		// caller-controlled value inject markup that the body/attribute escaping
		// exists to prevent.
		tagName: v.optional(
			v.pipe(
				v.string(),
				v.regex(
					/^[A-Za-z_][A-Za-z0-9_.-]*$/,
					'Signal message "tagName" must be a valid XML tag name ' +
						'(letters, digits, "_", "-", "."; must not start with a digit, "-", or ".").',
				),
			),
		),
	},
	rejectUnknownField,
);

/**
 * The single validated shape for a message delivered into an agent instance
 * over HTTP, carried as the body's `message`.
 */
const DeliveredMessageSchema = v.variant('kind', [
	DeliveredUserMessageSchema,
	DeliveredSignalMessageSchema,
]);

/** Validate a raw value as a {@link DeliveredMessage}; bad input is a structured {@link InvalidRequestError}. */
function parseDeliveredMessage(value: unknown): DeliveredMessage {
	const parsed = v.safeParse(DeliveredMessageSchema, value);
	// The value is a parsed JSON body, so `metadata` holds JSON values.
	if (parsed.success) return parsed.output as DeliveredMessage;
	// An unreadable value or an unknown `kind` fails the variant check itself; every other issue names its field.
	const [issue] = parsed.issues;
	throw new InvalidRequestError({
		reason:
			issue.type === 'variant'
				? 'Delivered messages must be { kind: "user", body: string, attachments?: attachment[], metadata?: object } ' +
					'or { kind: "signal", type: string, body: string, attributes?: Record<string, string>, tagName?: string }.'
				: formatIssues([normalizeIssue(issue)]),
	});
}

/** Length cap for a caller-supplied `requestId` — no format restriction
 *  otherwise, so Slack event ids, Stripe event ids, and UUIDs all pass. */
const MAX_REQUEST_ID_LENGTH = 256;

/**
 * Validate a caller-supplied `requestId`, Pi's deduplication key: a non-empty string of at most
 * {@link MAX_REQUEST_ID_LENGTH} characters.
 */
function parseRequestId(value: unknown): string {
	if (typeof value !== 'string' || value === '') {
		throw new InvalidRequestError({
			reason: '`requestId` must be a non-empty string naming this delivery.',
		});
	}
	if (value.length > MAX_REQUEST_ID_LENGTH) {
		throw new InvalidRequestError({
			reason: `\`requestId\` must be at most ${MAX_REQUEST_ID_LENGTH} characters.`,
		});
	}
	return value;
}

/** Validate a caller-supplied `whenBusy`: Pi's `'steer'` or `'followUp'`. */
function parseWhenBusy(value: unknown): NonNullable<DispatchRequest['whenBusy']> {
	if (value !== 'steer' && value !== 'followUp') {
		throw new InvalidRequestError({
			reason: '`whenBusy` must be "steer" or "followUp".',
		});
	}
	return value;
}

const DISPATCH_REQUEST_FIELDS = new Set(['message', 'requestId', 'whenBusy', 'initialData']);

/**
 * Validate a raw direct-HTTP body as the SDK's {@link DispatchRequest}:
 * `{ message, requestId?, whenBusy?, initialData? }`, where `message` is a
 * {@link DeliveredMessage} or a bare string, shorthand for
 * `{ kind: 'user', body }`.
 * - `initialData`: instance-creation data (the seed, used only when the send
 *   creates the instance);
 * - `requestId`: Pi's deduplication key for this delivery — a redelivery
 *   carrying the same key converges on the original submission;
 * - `whenBusy`: Pi's busy behavior, `'followUp'` (default) or `'steer'`.
 */
export function parseDeliveredInput(
	value: unknown,
): { message: DeliveredMessage } & Omit<DispatchRequest, 'message'> {
	if (!isRecord(value) || !('message' in value)) {
		throw new InvalidRequestError({
			reason:
				'The request body must be { message, requestId?, whenBusy?, initialData? }, where message is a delivered message or a string.',
		});
	}
	const extra = Object.keys(value).find((key) => !DISPATCH_REQUEST_FIELDS.has(key));
	if (extra !== undefined) {
		throw new InvalidRequestError({
			reason: `The request body has an unknown field ${JSON.stringify(extra)}; it accepts message, requestId, whenBusy, and initialData.`,
		});
	}
	const { message, initialData, requestId, whenBusy } = value;
	return {
		message: parseDeliveredMessage(
			typeof message === 'string' ? { kind: 'user', body: message } : message,
		),
		...(initialData !== undefined ? { initialData } : {}),
		...(requestId !== undefined ? { requestId: parseRequestId(requestId) } : {}),
		...(whenBusy !== undefined ? { whenBusy: parseWhenBusy(whenBusy) } : {}),
	};
}
