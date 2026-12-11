---
title: HTTP Protocol
description: The HTTP wire protocol for one agent instance. The protocol version, delivery, the Pi conversation view and its watch stream, entry pages, submission replies, submission and instance abort, info, and the error envelope.
lastReviewedAt: 2026-10-17
---

This page documents the HTTP surface that `createAgentRouter(agent)` serves for each agent instance. Mounting, authentication, and CORS are application decisions made in `app.ts`. The [Flue Agent SDK](/docs/sdk/flue-client/) wraps this protocol, and the client [`init()`](/docs/reference/agent-api/#init) returns inside the application speaks it in process, without the network or the application's middleware.

The protocol is identical on the Node.js and Cloudflare targets. On Cloudflare the Worker forwards each request to the instance's Durable Object, which serves the same handlers.

Routes are relative to the router's mount path plus the instance id:

- `POST /:id` — deliver one message.
- `GET /:id` — the conversation's Pi view, watched over `text/event-stream` or read as JSON.
- `GET /:id/entries` — one page of the conversation's entries.
- `GET /:id/submissions/:submissionId` — one submission's reply.
- `POST /:id/submissions/:submissionId/abort` — withdraw one queued submission.
- `POST /:id/abort` — abort running and queued work.

`:id` must be a non-empty path segment; an empty or whitespace-only id is rejected with `invalid_request` (400). A method not listed for a route is rejected with `method_not_allowed` (405) and an `Allow` header. Any other path below `/:id` is `route_not_found` (404). Every read route returns `agent_instance_not_found` (404) for an id with no instance; `POST /:id` creates the instance, which exists once its first message is admitted.

## Protocol version

Every response the instance routes serve carries a `flue-protocol` header holding the protocol version, an integer. The current version is `1`, which `@flue/sdk` exports as `FLUE_PROTOCOL_VERSION`. The version changes only with a breaking change to the wire (a removed or reshaped route, request, or response, including a breaking change to Pi's view kinds or Chord's operations), never with an additive one.

```text
flue-protocol: 1
```

The version changes only on a breaking change to the wire: a removed or reshaped route, request, or response, or a breaking change to Pi's conversation view kinds or Chord's operation format, such as a Pi upgrade that removes or reshapes a view field. Additive changes, such as a new route, a new optional field, or a new entry kind, keep the version, so a client should ignore fields, routes, and entry kinds it does not recognize. Versions count from the first release that carries the header.

The [Flue Agent SDK](/docs/sdk/flue-client/) sends `flue-protocol` with every request and rejects a response whose `flue-protocol` differs from its own with a [`FlueProtocolError`](/docs/sdk/errors/#flueprotocolerror). A response without the header, such as one from authentication middleware in front of the router, is not checked. The server ignores the request header, so clients that do not send it are served the same way.

A browser on another origin reads the response header only when CORS exposes it: add `flue-protocol` to the CORS middleware's exposed headers. The request header makes cross-origin requests preflighted, and the preflight response must allow `flue-protocol`, which Hono's `cors()` does by default.

## `POST /:id`

Delivers one message. The body is JSON (`Content-Type: application/json`): the SDK's [`DispatchRequest`](/docs/sdk/flue-client/#dispatchrequest), the message under `message` with three optional fields beside it.

```ts
type DeliveryBody = {
  message: DeliveredMessage | string;
  initialData?: unknown;
  requestId?: string;
  whenBusy?: 'steer' | 'followUp';
};

type DeliveredMessage =
  | {
      kind: 'user';
      body: string;
      attachments?: { type: 'image'; data: string; mimeType: string; filename?: string }[];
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

- `message` — the delivered message. A bare string is shorthand for `{ kind: 'user', body }`.
- `initialData` — creation data, applied only when this delivery creates the instance and validated against the agent's `initialData` schema.
- `requestId` — a deduplication key: dispatching twice with the same `requestId` admits once. Non-empty, at most 256 characters. A repeat delivery with the same key on the same instance returns the original submission's receipt and admits nothing; the original's message, `metadata` included, is the one stored.
- `whenBusy` — Pi's `whenBusy`, `'followUp'` (default) or `'steer'`. A message delivered while the agent is answering waits for the running response to finish and starts its own (`followUp`), or joins the running response at its next tool-round boundary (`steer`).
- `attachments[].data` — base64; a message's attachments together at most 4,718,592 characters.
- `metadata` — a JSON object, stored in the `flue.message` entry's `message` and never shown to the model.
- `signal.type` — non-empty. `signal.tagName` — matches `/^[A-Za-z_][A-Za-z0-9_.-]*$/`.

A body over 10 MiB (10,485,760 bytes) is `payload_too_large` (413), rejected by its `Content-Length` or once that many bytes arrive. On Cloudflare, a delivery whose stored record would be over 8,323,072 bytes is `payload_too_large` too: the message counts with its text about twice, and `initialData` on its own (see [Limits](/docs/reference/agent-behavior/#limits)). A body with a `Content-Type` other than JSON is `unsupported_media_type` (415). A body that does not parse is `invalid_json` (400). A body that does not match the shape, including one with a field the body or its message's `kind` does not define, is `invalid_request` (400).

The response is `202 Accepted` once the instance has admitted the message:

```ts
interface DispatchReceipt {
  submissionId: number;
}
```

`submissionId` is Pi's submission id, a positive integer.

Admission runs the agent's admission hooks before it responds. A failure in them (a throwing `useAgentStart()` callback) is a 500 with the error's envelope. A failed render (the agent function throws, or declares a missing or unresolvable model) is a 500 `agent_render_failed`. A required MCP connection that fails to connect is a 502 `mcp_connection_failed`. A delivery that would create the instance creates it only once admission succeeds, so a failed creating delivery leaves no instance.

## `GET /:id`

Serves the root conversation's Pi `ConversationView`, the stable view Pi's `Conversation.watch()` exposes:

```ts
type ConversationView = {
  conversation: ConversationRecord;
  entries: EntryRecord[];
  before?: EntryId;
  docs: Record<string, JsonObject>;
};
```

- `conversation`: Pi's record of the conversation.
- `entries`: a window over the conversation's transcript, in entry order: the newest 50 entries when the view is read, then every entry committed after it. Once the window holds more than 100 entries, its oldest leave in one splice, down to 50. The transcript includes the entries before a compaction or reset; the compaction summary or reset entry (a head marker) sits where it was written. [`GET /:id/entries`](#get-identries) reads the entries before the window.
- `before`: the id of the entry just before the window, absent when the window starts the transcript.
- `docs`: Pi's built-in conversation documents, keyed by kind: `pi.live` (the run in progress, the current generation attempt with its streamed partial message and retry backoff, tool slots, compactions), `pi.inbox` (submissions waiting for a boundary), `pi.agent`, and `pi.usage`. An absent document is absent. `pi.provider`, the provider's session state, stays on the server.

The shapes are defined by `@earendil-works/pi-durable` (its `ConversationView`, `EntryRecord`, `LiveState`, `InboxState`, `AgentState`, and `UsageState` types); see the [Pi Durable README](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md).

With `Accept: text/event-stream`, the response is a server-sent event stream (`Content-Type: text/event-stream`, `Cache-Control: no-cache`) of the view as it changes:

```text
event: view
data: {"conversation":{…},"entries":[…],"docs":{"pi.live":{},"pi.inbox":{"items":[]},…}}

event: ops
data: [["a",["docs","pi.live","generation","message","content",0,"text"],"Hel"]]

: keepalive
```

- The first event is always `view`, whose data is the current `ConversationView`.
- Each later `ops` event carries the JSON array of [Chord](https://github.com/earendil-works/pi/tree/main/packages/chord) operations one commit made to the view. A client applies them in order to the view it holds, for example with `applyImmutable` from `@earendil-works/chord/delta`. An operation is a tuple: `["r", value]` replaces the value, `["s", path, value]` sets, `["d", path]` deletes, `["a", path, text]` appends to a string, `["t", path, length]` truncates a string, `["p", path, index, deleteCount, items]` splices an array, and `["m", path, permutation]` reorders one.
- A client that reads too slowly falls behind: once more than 100 commits wait to be sent, the server replaces them with one fresh `view` event. A client replaces the view it holds on every `view`.
- A `: keepalive` comment is sent every 15 seconds.
- There are no event ids and no resume offsets. A client that reconnects receives the current `view`.

Without `Accept: text/event-stream`, the response is the current `ConversationView` as JSON.

Flue adds two entry kinds to the transcript:

- `flue.message` — a delivered message: the entry its input submission is placed as, at once when idle or at the next boundary when busy (until then it is an item in `pi.inbox`, whose `entry` holds the same `data`). Its `model` is the user message the model answers. `data` is `{ message: DeliveredMessage, requestId: string, startMetadata?: Record<string, unknown>, dataParts?: Record<string, unknown> }`: `message` is the delivered message with each attachment's `data` left out, since the image bytes are stored once, as the `model` user message's image blocks in attachment order ([`conversationMessages()`](/docs/sdk/conversation-messages/) puts them back), `requestId` is the input submission's request id, `startMetadata` the delivery's [`useResponseStart()`](/docs/reference/agent-hooks-api/#useresponsestart) result, which clients read from the response's `flue.response` entry instead, and `dataParts` the latest value of each data part its [`useAgentStart()`](/docs/reference/agent-hooks-api/#useagentstart) callbacks wrote, parts of the run it starts or joins.
- `flue.response` — what a yield adds to its answer, display-only. Each time the agent yields an answer with metadata or [`useAgentFinish()`](/docs/reference/agent-hooks-api/#useagentfinish) data parts, one entry with `data` `{ metadata?: Record<string, unknown>, data?: Record<string, unknown> }` holds them: `metadata` is that answer's metadata, the `useResponseStart()` metadata of the run's inputs deep-merged with the `useResponseFinish()` metadata, and `data` the latest value of each data part the yield's `useAgentFinish()` callbacks wrote. Pi records the answer directly after it, and [`conversationMessages()`](/docs/sdk/conversation-messages/#assistantconversationmessage) attaches the metadata to that answer. A later part with the same name in the same run updates the part.

A tool's `useDataWriter()` writes are not entries: they arrive as the tool call's Pi `details`, `{ data: { [name]: unknown } }`, holding the latest value of each name the call wrote. They sit on the call's slot in `pi.live.tools` while it runs and land on its `pi.tool-result` entry.

## `GET /:id/entries`

Pi's `Conversation.entries()` on the root conversation: one page of its transcript, the same fork-aware history the view's window covers, as the same `EntryRecord`s the view holds. A client reads the entries before the view's window with `maxEntryId` set to the window's `before`.

```text
GET /agents/support/ticket-8472/entries?maxEntryId=118&limit=50
```

Query parameters, all optional:

- `minEntryId` — the oldest entry id the page may hold, a non-negative integer.
- `maxEntryId` — the newest entry id the page may hold, a non-negative integer.
- `order` — `descending` (the default), newest first, or `ascending`, oldest first.
- `limit` — the most entries the page holds, an integer from 1 to 200. Default 50.
- `cursor` — a previous page's `next`, as JSON, to continue its scan. A scan continues in its cursor's order, and an `order` that differs is `invalid_request`.

The response is `200` with Pi's `Page`:

```ts
type EntryPage = {
  items: EntryRecord[];
  next?: Cursor;
};
```

- `items` — the entries in the requested order, at most `limit`.
- `next` — an opaque JSON object that continues the scan past the page's last entry. Absent when no entry is left within the bounds.

Entry ids are ordered but not contiguous, so page by `next` and by the bounds, never by counting ids. A parameter outside these shapes, or a cursor that does not continue this scan, is `invalid_request` (400).

## `GET /:id/submissions/:submissionId`

Reads one submission's reply. `:submissionId` must be a positive integer (`invalid_request` otherwise) that names a submission of this instance (`submission_not_found`, 404, otherwise).

- `?wait=<seconds>` holds the request until the submission settles, for at most 30 seconds. Without `wait`, or with `wait=0`, the request returns immediately.
- A settled submission returns `200` with the reply.
- A pending submission returns `202` with `{ "submissionId": <id>, "status": "queued" | "placed" }`, Pi's live record status, also when `wait` expired first: `queued` while it waits in the inbox, `placed` once a run holds it.

```ts
type AgentReply = {
  submissionId: number;
  requestId?: string;
  text: string;
  data: Record<string, unknown>;
  metadata?: Record<string, unknown>;
} & ({ status: 'done' } | { status: 'unanswered'; reason: string; detail?: JsonValue });
```

- `requestId` — Pi's request id of the submission: the dispatch's deduplication key, or the one the instance minted for a dispatch that gave none.
- `status`, `reason`, `detail` — Pi's settled submission record: `done` when the submission was answered; `unanswered` when it can no longer be, with Pi's `reason` (`aborted`, `faulted`, `model_error`, `reset`, `turn_limit`, ...) and its optional `detail`.
- `text` — the answering assistant message's text blocks, joined. `''` when there is none.
- `data` — the latest value of each data part of the run that answered the input, by name: the `dataParts` of the run's `flue.message` entries, the `data` of its `flue.response` entries, and the `details.data` of its `pi.tool-result` entries, in transcript order, from the run's first input through the answer and the tool results that follow it (a run a tool ended with `control: { terminate: true }` answers with the message that made the calls). Every input a run answers gets the same `data`.
- `metadata` — the metadata of the response that answered the input: the `useResponseStart()` metadata of the run's inputs deep-merged with the `useResponseFinish()` metadata. Absent when the response recorded none.

## `POST /:id/submissions/:submissionId/abort`

Pi's `abortSubmission` on the instance's conversation: withdraws one submission that is still queued. `:submissionId` is validated as for [`GET /:id/submissions/:submissionId`](#get-idsubmissionssubmissionid), and an id that names no submission of this instance is `submission_not_found` (404). No body. The response is `200` with `{ "result": "aborted" | "already_placed" | "settled" }`, Pi's result:

- `aborted` — the queued submission was withdrawn and settles with `status: 'unanswered'` and `reason: 'aborted'`.
- `already_placed` — a run already holds the submission; nothing changes. [`POST /:id/abort`](#post-idabort) stops the run.
- `settled` — the submission had already settled.

## `POST /:id/abort`

Aborts the root conversation's running work and queued submissions. A delivery still being admitted when the abort arrives is admitted first, then aborted with the rest. No body. The response is `200` with `{ "aborted": boolean }`: `true` when there was running, queued, or admitting work, `false` when the instance was idle or does not exist. Aborted submissions settle with `status: 'unanswered'` and `reason: 'aborted'`.

## Error envelope

Every error the runtime renders is JSON with `Content-Type: application/json`, `X-Content-Type-Options: nosniff`, and `Cross-Origin-Resource-Policy: cross-origin`:

```ts
interface ErrorEnvelope {
  error: {
    type: string;
    message: string;
    details: string;
    dev?: string;
    meta?: Record<string, unknown>;
    ref?: string;
  };
}
```

- `type` — stable machine-readable identifier. Branch on it; `message` and `details` wording is not API.
- `message` — one-sentence, caller-safe summary.
- `details` — longer caller-safe explanation, possibly empty.
- `dev` — developer guidance, present only in local development and only for errors that carry it.
- `meta` — structured data for errors that carry it, such as `submissionId` on `submission_not_found`.
- `ref` — a correlation id (`err_…`) for failures the server logged, also sent as the `flue-error-ref` response header. The server log line carries the same ref.

A thrown `FlueError` without an HTTP status renders with its own `type` and status 500 and is logged. Any other thrown value renders as `internal_error` (500) with a generic message and is logged.

The types this surface returns:

- `invalid_request` (400) — malformed instance id (on Cloudflare, also one over 1,024 bytes), a WebSocket upgrade request, or a malformed delivery body, creation data, submission id, or entry page query.
- `invalid_json` (400) — the body is not valid JSON.
- `agent_instance_not_found` (404) — no instance at this id.
- `submission_not_found` (404) — the submission id names no submission of this instance.
- `route_not_found` (404) — no route below the instance URL matches.
- `method_not_allowed` (405) — with an `Allow` header.
- `payload_too_large` (413) — a delivery body over 10 MiB, or on Cloudflare a message or `initialData` over the stored record limit, with `meta.limit`, the limit in bytes.
- `unsupported_media_type` (415) — a body that is not `application/json`.
- `agent_render_failed` (500) — the agent's render failed (it threw, or declared a missing or unresolvable model), either while admitting a delivery or on every request to an instance whose interrupted work cannot resume until the agent renders again.
- `internal_error` (500) — an unexpected failure.
- `mcp_connection_failed` (502) — a required MCP server could not be reached while admitting a delivery.
- `runtime_unavailable` (503) — the `vite dev` runtime is reloading or failed to load, the instance shut down while a read waited, or on Cloudflare the instance's Durable Object is overloaded or was reset, with `Retry-After: 1`.
