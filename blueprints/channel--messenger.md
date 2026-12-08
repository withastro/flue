---
{
  "kind": "channel",
  "version": 1,
  "website": "https://developers.facebook.com/docs/messenger-platform"
}
---

# Add a Facebook Messenger Channel to Flue

You are an AI coding agent adding verified Facebook Messenger Page webhook
ingress and project-owned outbound Graph API access to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and the Facebook Page the application
owns.

The channel is a plain Hono sub-app in the project's source. It answers Meta's
GET verification, checks the exact-body `X-Hub-Signature-256` with Web Crypto,
derives the conversation for the fixed Page, and calls `dispatch()`. The
project also owns Page access tokens, outbound Graph API behavior, tools, and
dispatch policy.

Do not install a Node-only Facebook or Messenger SDK in a Cloudflare project.
The official JavaScript Business SDK targets the Marketing API and uses
Node-oriented Axios behavior. Current Messenger-specific community clients do
not establish a browser or Workers support contract. Use a small
standards-based Graph API Fetch client in project code and test every operation
the application relies on in Node and workerd.

Install `hono` and `valibot` as direct dependencies if the project does not
already have them.

## Create a Graph client

Create `<source-dir>/messenger-client.ts`. Implement a project-owned
`MessengerClient` with:

- `pageId`, `pageAccessToken`, optional `graphVersion`, optional `fetch`, and
  optional `apiBaseUrl` constructor options;
- a generic `request<T>(path, options)` method for application-owned Graph
  operations;
- `client.messages.send(...)` for arbitrary supported Messenger message
  objects;
- `client.messages.sendText(...)` for ordinary replies;
- `client.senderActions.send(...)` for `mark_seen`, typing, and reaction
  actions;
- `POST /v25.0/{PAGE_ID}/messages`;
- the Page access token sent through Meta's documented `access_token`
  parameter;
- JSON request and response handling with provider error propagation.

Use global `fetch`, `URL`, and `Response`. Do not add Node-only polyfills. Keep
the access token out of logs and model-visible data. Implement only the
operations the application uses.

## Create the channel

Create `<source-dir>/channels/messenger.ts`. Adapt the imported agent,
dispatched message, and tool, but keep the verification code intact:

```ts
// flue-blueprint: channel/messenger@1
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';
import { MessengerClient } from '../messenger-client.ts';

export const client = new MessengerClient({
  pageId: process.env.MESSENGER_PAGE_ID!,
  pageAccessToken: process.env.MESSENGER_PAGE_ACCESS_TOKEN!,
  graphVersion: 'v25.0',
});

export const messenger = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

// Path: /channels/messenger/webhook
// Meta's subscription check: echo hub.challenge when the verify token matches.
messenger.get('/webhook', async (c) => {
  const mode = singleQuery(c.req.queries('hub.mode'));
  const challenge = singleQuery(c.req.queries('hub.challenge'));
  const token = singleQuery(c.req.queries('hub.verify_token'));
  if (mode !== 'subscribe' || !challenge || token === undefined) return c.body(null, 400);
  if (!(await secretsEqual(token, requiredEnv('MESSENGER_VERIFY_TOKEN')))) {
    return c.body(null, 403);
  }
  return c.text(challenge);
});

// Path: /channels/messenger/webhook
messenger.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyMetaSignature(c.req.header('x-hub-signature-256'), body))) {
    return c.body(null, 401);
  }
  const payload = parseJson(body);
  if (!isRecord(payload) || payload.object !== 'page' || !Array.isArray(payload.entry)) {
    return c.body(null, 400);
  }

  // One signed POST may batch entries for every Page the app is subscribed to.
  // Meta retries the whole batch on any non-2xx, so skip events that belong to
  // other Pages instead of rejecting the batch.
  const pageId = requiredEnv('MESSENGER_PAGE_ID');
  for (const entry of payload.entry as MessengerEntry[]) {
    for (const event of entry.messaging ?? []) {
      if (event.message === undefined || event.message.is_echo) continue;
      const conversation = conversationRef(event, pageId);
      if (conversation === undefined || event.message.text === undefined) continue;
      const attachmentTypes = (event.message.attachments ?? []).map(
        (attachment) => attachment.type,
      );
      await dispatch(Assistant, {
        id: [
          'messenger:v1:page',
          encodeURIComponent(conversation.pageId),
          conversation.participant.type,
          encodeURIComponent(conversation.participant.id),
        ].join(':'),
        // Meta redelivers the whole batch on failure; message ids stay stable.
        requestId: event.message.mid,
        // Recorded once when this event creates the instance; ignored after.
        initialData: conversation,
        message: {
          kind: 'signal',
          type: 'messenger.message',
          body: event.message.text,
          attributes: {
            messageId: event.message.mid,
            ...(event.message.quick_reply?.payload === undefined
              ? {}
              : { quickReplyPayload: event.message.quick_reply.payload }),
            ...(attachmentTypes.length === 0
              ? {}
              : { attachmentTypes: attachmentTypes.join(',') }),
          },
        },
      });
    }
  }
  return c.text('EVENT_RECEIVED');
});

export function postMessage(ref: MessengerConversationRef) {
  return defineTool({
    name: 'post_messenger_message',
    description: 'Post to the Messenger conversation bound to this agent.',
    input: v.object({ text: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const result = await client.messages.sendText({
        to: ref.participant,
        text: data.text,
      });
      return JSON.stringify({
        ...(result.messageId === undefined ? {} : { messageId: result.messageId }),
      });
    },
  });
}

export type MessengerParticipantRef =
  | { type: 'page-scoped-id'; id: string }
  | { type: 'user-ref'; id: string };

export interface MessengerConversationRef {
  pageId: string;
  participant: MessengerParticipantRef;
}

/** The fields this route reads. Meta's payload carries many more. */
interface MessengerActor {
  id?: string;
  user_ref?: string;
}

interface MessengerMessagingEvent {
  sender?: MessengerActor;
  recipient?: MessengerActor;
  timestamp?: number;
  message?: {
    mid: string;
    text?: string;
    is_echo?: boolean;
    quick_reply?: { payload?: string };
    attachments?: Array<{ type: string }>;
  };
  [key: string]: unknown;
}

interface MessengerEntry {
  id: string;
  time: number;
  messaging?: MessengerMessagingEvent[];
  standby?: MessengerMessagingEvent[];
  changes?: Array<{ field: string; value: unknown }>;
}

// The counterpart of the configured Page: the event's recipient when the Page
// sent it, its sender when the Page received it, and nothing otherwise.
function conversationRef(
  event: MessengerMessagingEvent,
  pageId: string,
): MessengerConversationRef | undefined {
  const sender = actorRef(event.sender, pageId);
  const recipient = actorRef(event.recipient, pageId);
  if (sender === 'page' && recipient && recipient !== 'page') {
    return { pageId, participant: recipient };
  }
  if (recipient === 'page' && sender && sender !== 'page') {
    return { pageId, participant: sender };
  }
  return undefined;
}

function actorRef(
  actor: MessengerActor | undefined,
  pageId: string,
): 'page' | MessengerParticipantRef | undefined {
  if (!isRecord(actor)) return undefined;
  const id = typeof actor.id === 'string' && actor.id.length > 0 ? actor.id : undefined;
  const userRef =
    typeof actor.user_ref === 'string' && actor.user_ref.length > 0 ? actor.user_ref : undefined;
  if (id !== undefined && userRef !== undefined) return undefined;
  if (id !== undefined) return id === pageId ? 'page' : { type: 'page-scoped-id', id };
  if (userRef !== undefined) return { type: 'user-ref', id: userRef };
  return undefined;
}

// Meta signs the raw body with HMAC-SHA256 using the app secret and sends
// `sha256=<hex digest>` in X-Hub-Signature-256.
async function verifyMetaSignature(
  header: string | undefined,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const signature = /^sha256=([0-9a-fA-F]{64})$/.exec(header ?? '')?.[1];
  if (!signature) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(requiredEnv('MESSENGER_APP_SECRET')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  // HMAC verify compares the digests in constant time.
  try {
    return await crypto.subtle.verify('HMAC', key, hexToBytes(signature), body);
  } catch {
    return false;
  }
}

// Compares SHA-256 digests in constant time so the comparison does not leak
// the verify token's length or prefix.
async function secretsEqual(received: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(received)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < left.length; i += 1) difference |= left[i]! ^ right[i]!;
  return difference === 0;
}

function singleQuery(values: string[] | undefined): string | undefined {
  return values?.length === 1 ? values[0] : undefined;
}

function hexToBytes(hex: string) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function mediaType(header: string | undefined): string | undefined {
  return header?.split(';', 1)[0]?.trim().toLowerCase();
}

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}
```

The route verifies the exact request bytes before parsing them. Keep the
order: read the raw body, verify, then parse. Meta supplies no signed
timestamp, so there is no replay window to enforce. `bodyLimit` answers `413`
for bodies over 1 MiB, and other content types get `415`. Repeated `hub.*`
query parameters are rejected rather than resolved.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { messenger } from './channels/messenger.ts';

const app = new Hono();
app.route('/channels/messenger', messenger);

export default app;
```

The `// Path:` comments assume the conventional `/channels/messenger` mount; a
different mount path shifts the provider URL accordingly.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { postMessage } from '../channels/messenger.ts';

const initialDataSchema = v.object({
	pageId: v.string(),
	participant: v.variant('type', [
		v.object({ type: v.literal('page-scoped-id'), id: v.string() }),
		v.object({ type: v.literal('user-ref'), id: v.string() }),
	]),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Messenger channel dispatch.');
	useTool(postMessage(data));
	return 'Reply concisely in the bound Facebook Messenger conversation.';
}

Assistant.initialData = initialDataSchema;
```

The `initialData` static validates the dispatched `initialData` when the
instance is created; `useInitialData()` returns the parsed value on every
render.

The `'use agent'` directive (the module's first statement) registers the agent
with the application, so `dispatch(...)` from the channel route needs no
`app.ts` mounting. Add
`app.route('/agents/<name>', createAgentRouter(Assistant))` (from
`@flue/runtime/routing`) in `app.ts` only when the agent
should also be reachable over HTTP directly.

The channel-agent import cycle is supported because imported bindings are read
inside route handlers and agent function bodies, never at module scope.

## Configure Meta

Set:

```txt
MESSENGER_APP_SECRET=...
MESSENGER_VERIFY_TOKEN=...
MESSENGER_PAGE_ID=...
MESSENGER_PAGE_ACCESS_TOKEN=...
```

In the Meta app dashboard, configure this callback URL: the channel's mount
path in `app.ts` plus the route suffix, with the conventional mount:

```txt
https://example.com/channels/messenger/webhook
```

Use the exact `MESSENGER_VERIFY_TOKEN` value and subscribe the Page to the
fields the application handles. A useful starting set is `messages`,
`message_echoes`, `message_edits`, `messaging_postbacks`,
`message_reactions`, `message_deliveries`, `message_reads`,
`messaging_optins`, and `messaging_referrals`.

The app secret validates POST bodies. The Page access token is a separate
outbound credential. Never expose either secret to the model.

## Handle verified deliveries

Meta may batch several Page entries and events in one signed POST. Iterate
`payload.entry[]` and the native `messaging`, `standby`, and `changes` arrays
in Meta's delivered order. The event family is discriminated by which property
is present (`event.message`, `event.postback`, `event.reaction`,
`event.delivery`, `event.read`, `event.optin`, `event.referral`,
`event.message_edit`), exactly as Meta documents. Field names stay snake_case
(`mid`, `quick_reply.payload`, `is_echo`). Extend the local event types with
the families the application handles.

`standby` events arrive while another app owns the conversation, and bot/echo
filtering (`message.is_echo`) is application policy.

`conversationRef(event, pageId)` derives the counterpart participant for a
native messaging event and returns `undefined` for events that do not involve
the configured Page. Page-scoped ids and `user_ref` values are distinct
participant types. Bind the derived conversation to a tool in trusted code; do
not let the model choose a recipient id.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the conversation's `pageId` and `participant`, which the
agent reads with `useInitialData()` instead of parsing the instance id. The
webhook carries no profile name, so there is no further context to fold in.
Per-message facts stay on the signal's `attributes`. The instance id
identifies the conversation; it is not an authorization capability.

Opt-in events may contain a `notification_messages_token`. Treat it as a
short-lived provider capability. Keep tokens and full native payloads out of
the dispatched message, model context, logs, and durable session history.

The route answers `EVENT_RECEIVED` with status `200`. Meta retries the whole
delivery if it is not acknowledged promptly or any part fails. `dispatch()`
returns once each message is durably admitted, before the agent runs, so the
route acknowledges quickly. Each message's `mid` is its `requestId`, so
a redelivered batch converges on the original submissions instead of starting
second turns. Move long-running behavior behind durable dispatch or
application queues, never into the route.

## Respect outbound policy

Messenger conversations are initiated by the person. Ordinary replies use the
24-hour standard messaging window. Message tags, marketing messages, one-time
notifications, private replies, rich templates, attachments, reactions,
typing, and read state have separate Meta policy and permission requirements.
Implement only the operations the application needs through the project-owned
client.

Messenger does not expose historical webhook notifications. Do not build a
process-local cache and describe it as provider history.

## Test without Meta

Create original synthetic JSON deliveries from current official schemas and
cover:

- GET verification, wrong tokens, and duplicate query parameters;
- exact-body HMAC-SHA256 verification in Node and workerd;
- changed Unicode bytes, missing and malformed signatures;
- fixed Page identity at entry and event boundaries;
- text, attachments, quick replies, replies, edits, postbacks, reactions,
  echoes, delivery receipts, reads, opt-ins, referrals, unknown fields,
  `standby`, and batches;
- both `entry.messaging` and documented `entry.changes` forms;
- body limits, malformed events, route failures, `EVENT_RECEIVED`, and a
  redelivered batch that does not start second turns;
- Page-scoped-id and `user_ref` instance ids;
- real outbound Fetch requests against local fake transports in Node and
  workerd;
- the project typecheck and `vite build` for the configured target.

Do not contact Meta or copy third-party fixtures.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
