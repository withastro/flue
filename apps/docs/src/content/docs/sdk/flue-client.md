---
title: FlueClient
description: The Flue Agent SDK client for one agent instance. dispatch(), read(), abortSubmission(), abort(), view(), watch(), entries(), and their types.
lastReviewedAt: 2026-10-17
---

## `FlueClient`

```ts
interface FlueClient {
  readonly url: string;
  readonly id: string;
  dispatch(
    request: DeliveredMessageInput | DispatchRequest,
    options?: RequestOptions,
  ): Promise<DispatchReceipt>;
  read(target: DispatchReceipt | number, options?: RequestOptions): Promise<AgentReply>;
  abortSubmission(
    target: DispatchReceipt | number,
    options?: RequestOptions,
  ): Promise<'aborted' | 'already_placed' | 'settled'>;
  abort(options?: RequestOptions): Promise<{ aborted: boolean }>;
  view(options?: RequestOptions): Promise<ConversationView>;
  watch(options?: RequestOptions): AsyncIterable<ConversationView>;
  entries(request?: EntriesRequest, options?: RequestOptions): Promise<Page<EntryRecord, Cursor>>;
}
```

Returned by [`createFlueClient()`](/docs/sdk/create-flue-client/), and by [`init()`](/docs/reference/agent-api/#init) inside a Flue application. On a `createFlueClient()` client, `url` is the resolved instance URL without a trailing slash. On an `init()` client, `url` is an opaque `flue-internal://<Agent>/<id>` identifier, not a URL anyone can fetch: its requests run in process. `id` is the instance id, the URL's last path segment. Every method rejects with [`FlueApiError`](/docs/sdk/errors/#flueapierror) on a non-2xx response, with [`FlueProtocolError`](/docs/sdk/errors/#flueprotocolerror) on a response from a server speaking a different protocol version, and with the `signal`'s abort reason when the signal aborts, except `watch()`, whose iteration ends. `ConversationView`, `EntryRecord`, `Page`, `Cursor`, and `SubmissionId` are Pi types from `@earendil-works/pi-durable`, re-exported as types from `@flue/sdk`.

## `dispatch()`

```ts
dispatch(
  request: DeliveredMessageInput | DispatchRequest,
  options?: RequestOptions,
): Promise<DispatchReceipt>;
```

`POST <url>` with the [`DispatchRequest`](#dispatchrequest) as the body. Takes the message alone, or a [`DispatchRequest`](#dispatchrequest) carrying it. Resolves with the [`DispatchReceipt`](#dispatchreceipt) once the instance admits the message (HTTP 202), without waiting for the reply. A dispatch to an id with no instance creates it. Aborting `options.signal` cancels the request.

```ts
const receipt = await instance.dispatch('Summarize the open issues.');
const keyed = await instance.dispatch({
  message: { kind: 'signal', type: 'stripe.invoice', body: JSON.stringify(event) },
  requestId: event.id,
});
```

`dispatch()` makes one request and never retries. A caller that retries after a network failure cannot tell whether the first request was admitted, so it should pass the same `requestId` on every attempt: whichever attempt the instance admitted first owns the submission, and the rest return its receipt.

Rejections from admission, by `FlueApiError.type`:

- `invalid_request` (400): the message, `requestId`, `whenBusy`, or `initialData` is invalid.
- 500: the agent failed while admitting the message, for example a `useAgentStart()` callback threw, the agent function threw while rendering (`agent_render_failed`), or a required MCP connection failed. `type` is the thrown error's type when it is a `FlueError`, otherwise `internal_error`. A delivery that would have created the instance does not create it.

## `DispatchRequest`

```ts
interface DispatchRequest {
  message: DeliveredMessageInput;
  initialData?: unknown;
  requestId?: string;
  whenBusy?: 'steer' | 'followUp';
}
```

| Field         | Description                                                                                                                                                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message`     | The message delivered to the instance.                                                                                                                                                                                                   |
| `initialData` | Creation data, read in the agent with `useInitialData()`. Applied only when this dispatch creates the instance and validated against the agent's `initialData` schema. Ignored when the dispatch continues an instance.                  |
| `requestId`   | A deduplication key: dispatching twice with the same `requestId` admits once, and the repeat returns the original submission's receipt. At most 256 characters, scoped to the instance.                                                  |
| `whenBusy`    | Pi's busy behavior for a message delivered while the agent is answering. `'followUp'` (the default) waits for the running response to finish, then starts its own. `'steer'` joins the running response at its next tool-round boundary. |

## `DeliveredMessageInput`

```ts
type DeliveredMessageInput = string | DeliveredMessage;
```

A bare string is shorthand for `{ kind: 'user', body }`.

## `DeliveredMessage`

```ts
type DeliveredMessage =
  | {
      kind: 'user';
      body: string;
      attachments?: DeliveredAttachment[];
      metadata?: Record<string, JsonValue>;
    }
  | {
      kind: 'signal';
      type: string;
      body: string;
      attributes?: Record<string, string>;
      tagName?: string;
    };
```

- `kind: 'user'` is a direct user message. `attachments` are images. `metadata` is the host's own JSON data about the message (which transport admitted it, who wrote it): stored with the message, returned in its [`UserConversationMessage`](/docs/sdk/conversation-messages/#userconversationmessage), and never shown to the model.
- `kind: 'signal'` is any other event, such as a webhook or a channel message. The model sees it as an XML element named by `tagName` (default `signal`) with `type` and `attributes` as attributes and `body` as content. `type` must be non-empty. `tagName` must match `/^[A-Za-z_][A-Za-z0-9_.-]*$/`.

## `DeliveredAttachment`

```ts
type DeliveredAttachment = ImageContent & { filename?: string };
// ImageContent (pi-ai): { type: 'image'; data: string; mimeType: string }
```

`data` is base64, at most 4,718,592 characters (4.5 MiB, about 3.4 MiB decoded), Pi's own image size limit. `mimeType` is one of `image/jpeg`, `image/png`, `image/gif`, or `image/webp`, and the decoded bytes must start with that type's file signature; the server rejects any other attachment with a 400.

## `DispatchReceipt`

```ts
interface DispatchReceipt {
  submissionId: SubmissionId;
}
```

- `submissionId`: Pi's `SubmissionId` for the admitted submission, a positive integer (a JSON number on the wire). [`read()`](#read) takes it, or the whole receipt. A dispatch that repeats a `requestId` gets the original submission's receipt.

## `read()`

```ts
read(target: DispatchReceipt | number, options?: RequestOptions): Promise<AgentReply>;
```

Waits for the submission to settle and resolves with its [`AgentReply`](#agentreply). Takes a [`DispatchReceipt`](#dispatchreceipt) or the bare numeric submission id. Each request is `GET <url>/submissions/<submissionId>?wait=30`, which the server holds for up to 30 seconds; a still-pending submission is requested again. Settlement is durable, so a submission that settled long ago resolves at once, and a process that restarts between `dispatch()` and `read()` can read the same id later.

An unanswered submission resolves with its reply; check `status`. Aborting `signal` stops only this read; the submission keeps running. Rejects with `agent_instance_not_found` when the instance does not exist, `submission_not_found` when the id names no submission, and throws before any request when the id is not a positive integer.

## `AgentReply`

```ts
type AgentReply = {
  submissionId: SubmissionId;
  requestId?: string;
  text: string;
  data: Record<string, unknown>;
  metadata?: Record<string, unknown>;
} & ({ status: 'done' } | { status: 'unanswered'; reason: string; detail?: JsonValue });
```

`status`, `reason`, and `detail` are Pi's settled submission record, a union on `status`: narrowing to `unanswered` types `reason` as a string. The rest is derived from the run that answered it.

- `requestId` — Pi's request id of the submission: the deduplication key its dispatch gave, or the one the instance minted for a dispatch that gave none.
- `status` — Pi's settled status: `done` when the submission was answered, `unanswered` when it can no longer be.
- `reason` — on `unanswered`: Pi's reason, such as `aborted` (an abort or a withdrawn queued input), `faulted`, `model_error`, `reset`, or `turn_limit` (the run reached `useModel()`'s `maxTurns`).
- `detail` — Pi's detail for the reason, when recorded, such as a fault's error message.
- `text` — the answering assistant message's text, `''` when there is none or the submission was not answered.
- `data` — the latest value of each `useDataWriter()` part of the run that answered the message, by part name; every message a run answers gets the same `data`.
- `metadata` — the answering response's metadata: the `useResponseStart()` metadata of its inputs deep-merged with its `useResponseFinish()` metadata.

## `abortSubmission()`

```ts
abortSubmission(
  target: DispatchReceipt | number,
  options?: RequestOptions,
): Promise<'aborted' | 'already_placed' | 'settled'>;
```

`POST <url>/submissions/<submissionId>/abort`. Pi's `abortSubmission`: withdraws one submission that is still queued behind the running response. Takes a [`DispatchReceipt`](#dispatchreceipt) or the bare numeric submission id. Resolves with Pi's result:

- `'aborted'` — the queued submission was withdrawn. It settles `unanswered` with reason `aborted`, and the agent never sees it.
- `'already_placed'` — a run already holds the submission. Nothing changes and the run keeps going; [`abort()`](#abort) stops it.
- `'settled'` — the submission had already settled.

```ts
const receipt = await instance.dispatch('And also check the staging logs.');
if ((await instance.abortSubmission(receipt)) === 'already_placed') await instance.abort();
```

Rejects with `agent_instance_not_found` when the instance does not exist and `submission_not_found` when the id names no submission of this instance, and throws before any request when the id is not a positive integer.

## `abort()`

```ts
abort(options?: RequestOptions): Promise<{ aborted: boolean }>;
```

`POST <url>/abort`. Aborts the instance's running work and queued deliveries, including a delivery still being admitted, whose `dispatch()` resolves with a submission that settles `unanswered` with reason `aborted`. `aborted` is `true` when there was running, queued, or admitting work, and `false` when the instance was idle or does not exist.

## `view()`

```ts
view(options?: RequestOptions): Promise<ConversationView>;
```

`GET <url>` with `accept: application/json`. Resolves with the conversation's current Pi `ConversationView`: a window over its newest entries and its `pi.live`, `pi.inbox`, `pi.agent`, and `pi.usage` documents (see [`GET /:id`](/docs/reference/http-protocol/#get-id)). Project it into display messages with [`conversationMessages()`](/docs/sdk/conversation-messages/). Rejects with `agent_instance_not_found` when the instance does not exist.

## `watch()`

```ts
watch(options?: RequestOptions): AsyncIterable<ConversationView>;
```

`GET <url>` with `accept: text/event-stream`. Pi's `Conversation.watch()` over HTTP: yields the conversation's view at attachment, then the view after each commit. The client applies each commit's Chord operations to the view it holds, so every yielded view is immutable and shares the parts a commit did not change with the view before it.

```ts
for await (const view of instance.watch({ signal })) {
  render(conversationMessages(view));
}
```

- A network failure (a `TypeError` from `fetch` or from the body read), the end of the stream, or a 502, 503, or 504 response from a restarting server re-attaches after a backoff that starts at 1 second and doubles to at most 15 seconds. The backoff resets on each full view.
- Every attachment, first or re-attached, yields the current view. A server-side overflow also yields a full view.
- Any other non-2xx response throws `FlueApiError`, for example `agent_instance_not_found` before the instance exists.
- A response from a server speaking a different protocol version throws `FlueProtocolError` instead of re-attaching.
- Iteration ends without error when `signal` aborts: before or while connecting, while the stream is open, or during a backoff.

## `entries()`

```ts
entries(request?: EntriesRequest, options?: RequestOptions): Promise<Page<EntryRecord, Cursor>>;
```

`GET <url>/entries`. Pi's `Conversation.entries()` over HTTP: resolves with one page of the conversation's entries, the same `EntryRecord`s a view's window holds (see [`GET /:id/entries`](/docs/reference/http-protocol/#get-identries)). Rejects with `agent_instance_not_found` when the instance does not exist.

```ts
const view = await instance.view();
// The 50 entries before the window, newest first.
const page = await instance.entries({ maxEntryId: view.before, limit: 50 });
// `next` continues the scan; a page without it reached the start.
const older = page.next ? await instance.entries({ cursor: page.next }) : undefined;
```

A [conversation store](/docs/sdk/create-conversation/#conversationstore) pages its history with `loadEarlier()`, which calls `entries()`.

## `EntriesRequest`

```ts
interface EntriesRequest {
  minEntryId?: number;
  maxEntryId?: number;
  order?: 'ascending' | 'descending';
  limit?: number;
  cursor?: Cursor;
}
```

| Field        | Description                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------- |
| `minEntryId` | The oldest entry id the page may hold.                                                             |
| `maxEntryId` | The newest entry id the page may hold.                                                             |
| `order`      | `'descending'` (the default), newest first, or `'ascending'`. With a `cursor`, the cursor's order. |
| `limit`      | The most entries the page holds, from 1 to 200. Default 50.                                        |
| `cursor`     | A previous page's `next`, to continue its scan.                                                    |

## `RequestOptions`

```ts
interface RequestOptions {
  signal?: AbortSignal;
}
```

`signal` cancels the request. For [`read()`](#read) it cancels the wait loop, and for [`watch()`](#watch) it ends iteration.
