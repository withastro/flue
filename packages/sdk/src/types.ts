/**
 * Wire types of one agent instance's HTTP surface. Pi's own types (events,
 * entries, messages) come from `@earendil-works/pi-durable` and
 * `@earendil-works/pi-ai`; these are the Flue-specific shapes around them.
 */

import type { JsonValue } from '@earendil-works/chord/json';
import type { ImageContent } from '@earendil-works/pi-ai';
import type {
	Cursor,
	InputSubmissionDraft,
	ScanOrder,
	SubmissionId,
} from '@earendil-works/pi-durable';

/**
 * One attachment on a `kind: 'user'` {@link DeliveredMessage}: pi-ai's
 * `ImageContent` (base64 `data` plus its `mimeType`) with an optional
 * uploader-provided `filename`, carried on the wire but not shown to the
 * model.
 */
export type DeliveredAttachment = ImageContent & { filename?: string };

/**
 * A message delivered into an agent instance: a `user` message the model sees
 * as user text and images, or a `signal` it sees as
 * `<signal type="...">body</signal>` XML.
 */
export type DeliveredMessage =
	| {
			kind: 'user';
			body: string;
			attachments?: DeliveredAttachment[];
			/** The host's own JSON data about the message; the model never sees it. */
			metadata?: Record<string, JsonValue>;
	  }
	| {
			kind: 'signal';
			/** Caller-defined signal type, e.g. `'slack.message'`. */
			type: string;
			body: string;
			attributes?: Record<string, string>;
			tagName?: string;
	  };

/** A {@link DeliveredMessage}, or a bare string as shorthand for `{ kind: 'user', body }`. */
export type DeliveredMessageInput = string | DeliveredMessage;

/** What `dispatch()` delivers: the message, plus how the instance admits it. The body of `POST <instance>` is this shape verbatim. */
export interface DispatchRequest {
	/** The message delivered to the instance. */
	message: DeliveredMessageInput;
	/** Instance-creation data, applied only when this dispatch creates the instance. */
	initialData?: unknown;
	/** Pi's `requestId`, a deduplication key: dispatching twice with the same key admits once. */
	requestId?: string;
	/**
	 * Pi's `whenBusy`: `'followUp'` (the default) waits for the running
	 * response to finish; `'steer'` joins it at its next tool-round boundary.
	 */
	whenBusy?: Exclude<InputSubmissionDraft['whenBusy'], 'reject'>;
}

/**
 * Which entries `entries()` reads: Pi's `EntryQuery` for the instance's
 * conversation, with the page size and the cursor that continues a scan.
 */
export interface EntriesRequest {
	/** Oldest entry id that may be returned. */
	minEntryId?: number;
	/** Newest entry id that may be returned. */
	maxEntryId?: number;
	/** Default `'descending'`, newest first; with a cursor, the cursor's order. */
	order?: ScanOrder;
	/** Entries per page: an integer from 1 to 200, default 50. */
	limit?: number;
	/** The `next` cursor of the page before, to continue its scan. */
	cursor?: Cursor;
}

export interface RequestOptions {
	signal?: AbortSignal;
}

/** What `dispatch()` returns once the instance admitted the message. */
export interface DispatchReceipt {
	/**
	 * Pi's id of the admitted submission, a JSON number; `read()` takes it.
	 * A dispatch repeating a `requestId` gets the original's receipt.
	 */
	submissionId: SubmissionId;
}

/**
 * A settled submission's reply: Pi's settled submission record (its
 * `status`, and for an unanswered submission its `reason` and `detail`)
 * plus what Flue derives from the run that answered it. Narrow on `status`
 * to reach `reason`.
 */
export type AgentReply = {
	submissionId: SubmissionId;
	/**
	 * Pi's request id of the submission: the deduplication key its dispatch
	 * gave, or the one the instance minted for a dispatch that gave none.
	 */
	requestId?: string;
	/** The answering assistant message's text; empty when there is none. */
	text: string;
	/** The latest value of each `useDataWriter` part of the run that answered the input, by name. */
	data: Record<string, unknown>;
	/** The answering response's metadata: `useResponseStart` metadata of its inputs merged with `useResponseFinish` metadata. */
	metadata?: Record<string, unknown>;
} & (
	| {
			/** Pi's settled status: `'done'` when answered. */
			status: 'done';
			reason?: never;
			detail?: never;
	  }
	| {
			/** Pi's settled status: `'unanswered'` when the submission can no longer be answered. */
			status: 'unanswered';
			/** Pi's reason the submission was not answered: `'aborted'`, `'faulted'`, `'reset'`, `'turn_limit'`, ... */
			reason: string;
			/** Pi's detail for the reason, when recorded (a fault's error message). */
			detail?: JsonValue;
	  }
);
