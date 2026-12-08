---
{
  "kind": "channel",
  "version": 1,
  "website": "https://developers.facebook.com/docs/whatsapp/cloud-api"
}
---

# Add a WhatsApp Channel to Flue

You are an AI coding agent adding verified WhatsApp Business Cloud webhook
ingress with project-owned outbound WhatsApp access to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and which WhatsApp message families the
application handles.

The channel is a plain Hono sub-app in the project's source. It answers Meta's
GET verification handshake, verifies the exact POST bytes against
`X-Hub-Signature-256` with Web Crypto, filters deliveries to the configured
phone number, and calls `dispatch()`. The project also owns the access token,
the outbound client, tools, and dispatch policy.

Install `@kapso/whatsapp-cloud-api@^0.2.1` for outbound access, and
`@whatsapp-cloudapi/types` as a development dependency for Meta's webhook
payload types. The types package is third-party and community-maintained; its
field names, nesting, and discriminants match Meta's documented wire shape.

The SDK root export is Fetch-based and executes in Node and workerd with
Flue's required `nodejs_compat` configuration. Do not import its `/server`
subpath for ordinary messaging. Keep a workerd fake-transport test for every
client operation the project relies on.

Install `hono` and `valibot` as direct dependencies if the project does not
already have them.

## Create the channel

Create `<source-dir>/channels/whatsapp.ts`. Adapt the imported agent,
dispatched message, handled events, and tool, but keep the verification code
intact:

```ts
// flue-blueprint: channel/whatsapp@1
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { WhatsAppClient, type SendMessageResponse } from '@kapso/whatsapp-cloud-api';
import type {
  WebhookMessage,
  WebhookPayload,
  WebhookValue,
} from '@whatsapp-cloudapi/types/webhook';
import { Assistant } from '../agents/assistant.ts';

export const client = new WhatsAppClient({
  accessToken: process.env.WHATSAPP_ACCESS_TOKEN!,
  graphVersion: 'v25.0',
});

export const whatsapp = new Hono();

const MAX_BODY_BYTES = 3 * 1024 * 1024;
const encoder = new TextEncoder();

// Path: /channels/whatsapp/webhook
// Meta's subscription check: echo hub.challenge when the verify token matches.
whatsapp.get('/webhook', async (c) => {
  const mode = singleQuery(c.req.queries('hub.mode'));
  const challenge = singleQuery(c.req.queries('hub.challenge'));
  const token = singleQuery(c.req.queries('hub.verify_token'));
  if (mode !== 'subscribe' || !challenge || token === undefined) return c.body(null, 400);
  if (!(await secretsEqual(token, requiredEnv('WHATSAPP_VERIFY_TOKEN')))) {
    return c.body(null, 403);
  }
  return c.text(challenge);
});

// Path: /channels/whatsapp/webhook
whatsapp.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyMetaSignature(c.req.header('x-hub-signature-256'), body))) {
    return c.body(null, 401);
  }
  const raw = parseJson(body);
  if (!isRecord(raw) || raw.object !== 'whatsapp_business_account' || !Array.isArray(raw.entry)) {
    return c.body(null, 400);
  }
  const payload = raw as WebhookPayload;

  // One signed POST may batch entries, changes, and messages. Meta retries the
  // whole batch on any non-2xx, so skip items for other phone numbers instead
  // of rejecting the batch.
  const expectedPhoneNumberId = requiredEnv('WHATSAPP_PHONE_NUMBER_ID');
  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      if (change.field !== 'messages') continue;
      if (change.value.metadata.phone_number_id !== expectedPhoneNumberId) continue;
      for (const message of change.value.messages ?? []) {
        if (message.type !== 'text' && message.type !== 'interactive') continue;
        const text =
          message.type === 'text'
            ? message.text.body
            : (message.interactive.button_reply?.title ??
              message.interactive.list_reply?.title ??
              message.interactive.nfm_reply?.body ??
              '');
        const ref = conversationRef(entry.id, change.value, message);
        await dispatch(Assistant, {
          id: conversationInstanceId(ref),
          // Meta redelivers the whole batch on failure; message ids stay stable.
          requestId: message.id,
          // Recorded once when this event creates the instance; ignored after.
          initialData: {
            phoneNumberId: ref.phoneNumberId,
            destination: ref.type === 'individual' ? ref.destination : undefined,
            groupId: ref.type === 'group' ? ref.groupId : undefined,
            contactName: change.value.contacts?.[0]?.profile?.name,
          },
          message: {
            kind: 'signal',
            type: `whatsapp.${message.type}`,
            body: text,
            attributes: { messageId: message.id },
          },
        });
      }
    }
  }
  return c.body(null, 200);
});

export type WhatsAppConversationRef =
  | {
      type: 'individual';
      businessAccountId: string;
      phoneNumberId: string;
      destination:
        | { type: 'phone-number'; phoneNumber: string }
        | { type: 'user-id'; userId: string };
    }
  | { type: 'group'; businessAccountId: string; phoneNumberId: string; groupId: string };

// Derive stable inbound identity from Meta's business-scoped user id. Phone-number
// destinations remain supported for explicitly constructed outbound references.
function conversationRef(
  businessAccountId: string,
  value: WebhookValue,
  message: WebhookMessage,
): WhatsAppConversationRef {
  const phoneNumberId = value.metadata.phone_number_id;
  if (message.group_id) {
    return { type: 'group', businessAccountId, phoneNumberId, groupId: message.group_id };
  }
  return {
    type: 'individual',
    businessAccountId,
    phoneNumberId,
    destination: { type: 'user-id', userId: message.from_user_id },
  };
}

function conversationInstanceId(ref: WhatsAppConversationRef): string {
  const base = [
    'whatsapp:v1:business-account',
    encodeURIComponent(ref.businessAccountId),
    'phone-number',
    encodeURIComponent(ref.phoneNumberId),
  ];
  if (ref.type === 'group') return [...base, 'group', encodeURIComponent(ref.groupId)].join(':');
  const value =
    ref.destination.type === 'phone-number' ? ref.destination.phoneNumber : ref.destination.userId;
  return [...base, 'individual', ref.destination.type, encodeURIComponent(value)].join(':');
}

// The conversation fields `sendTextMessage()` actually sends on.
export type WhatsAppSendRef =
  | {
      type: 'individual';
      phoneNumberId: string;
      destination:
        | { type: 'phone-number'; phoneNumber: string }
        | { type: 'user-id'; userId: string };
    }
  | { type: 'group'; phoneNumberId: string; groupId: string };

function sendTextMessage(ref: WhatsAppSendRef, body: string): Promise<SendMessageResponse> {
  if (ref.type === 'group') {
    return client.messages.sendText({
      phoneNumberId: ref.phoneNumberId,
      recipientType: 'group',
      to: ref.groupId,
      body,
    });
  }
  if (ref.destination.type === 'phone-number') {
    return client.messages.sendText({
      phoneNumberId: ref.phoneNumberId,
      recipientType: 'individual',
      to: ref.destination.phoneNumber,
      body,
    });
  }
  return client.request<SendMessageResponse>('POST', `${ref.phoneNumberId}/messages`, {
    body: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      recipient: ref.destination.userId,
      type: 'text',
      text: { body },
    },
    responseType: 'json',
  });
}

export function postMessage(ref: WhatsAppSendRef) {
  return defineTool({
    name: 'post_whatsapp_message',
    description: 'Post to the WhatsApp conversation bound to this agent.',
    input: v.object({
      text: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
    }),
    async run({ data }) {
      const result = await sendTextMessage(ref, data.text);
      const messageId = result.messages[0]?.id;
      return JSON.stringify({ ...(messageId === undefined ? {} : { messageId }) });
    },
  });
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
    encoder.encode(requiredEnv('WHATSAPP_APP_SECRET')),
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

The route verifies the exact POST bytes before parsing them. Meta supplies no
signed timestamp, so there is no replay window to enforce. `bodyLimit` answers
`413` for bodies over 3 MiB, and other content types get `415`.

Use the current Graph API version supported by the project. `v25.0` is current
when this blueprint was authored; keep version upgrades explicit and tested.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { whatsapp } from './channels/whatsapp.ts';

const app = new Hono();
app.route('/channels/whatsapp', whatsapp);

export default app;
```

The `// Path:` comments assume the conventional `/channels/whatsapp` mount; a
different mount path shifts the provider URL accordingly.

`initialData` is the instance's creation data: recorded once when the event creates
the instance and ignored afterward, so the route passes it on every
dispatch. It carries the conversation's destination facts, which the agent
reads with `useInitialData()` instead of parsing the instance id, plus small
instance-constant context like the contact's display name. Per-message facts
stay on the signal's `attributes`.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { postMessage, type WhatsAppSendRef } from '../channels/whatsapp.ts';

const initialDataSchema = v.object({
	phoneNumberId: v.string(),
	destination: v.optional(
		v.union([
			v.object({ type: v.literal('phone-number'), phoneNumber: v.string() }),
			v.object({ type: v.literal('user-id'), userId: v.string() }),
		]),
	),
	groupId: v.optional(v.string()),
	contactName: v.optional(v.string()),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the WhatsApp channel dispatch.');
	let ref: WhatsAppSendRef;
	if (data.groupId !== undefined) {
		ref = { type: 'group', phoneNumberId: data.phoneNumberId, groupId: data.groupId };
	} else if (data.destination !== undefined) {
		ref = { type: 'individual', phoneNumberId: data.phoneNumberId, destination: data.destination };
	} else {
		throw new Error('WhatsApp instance data is missing a destination.');
	}
	useTool(postMessage(ref));
	const contactName = data.contactName ? ` with ${data.contactName}` : '';
	return `Reply concisely in the bound WhatsApp conversation${contactName}.`;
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
WHATSAPP_APP_SECRET=...
WHATSAPP_VERIFY_TOKEN=...
WHATSAPP_BUSINESS_ACCOUNT_ID=...
WHATSAPP_PHONE_NUMBER_ID=...
WHATSAPP_ACCESS_TOKEN=...
```

Generate `WHATSAPP_VERIFY_TOKEN` independently. In the Meta app dashboard,
configure this callback URL and token. It is the channel's mount path in
`app.ts` plus the route suffix, shown with the conventional mount:

```txt
https://example.com/channels/whatsapp/webhook
```

Subscribe the WhatsApp Business Account to the `messages` webhook field. Meta
uses GET on the route for `hub.challenge` verification and POST for JSON
deliveries signed through `X-Hub-Signature-256`.

A valid signature proves the delivery came from the Meta app, not which phone
number it targets. The route skips changes for any phone number other than
`WHATSAPP_PHONE_NUMBER_ID`; add an `entry[].id` business account check when
the app serves several accounts. Do not expose the app secret, verify token,
or access token to the model.

## Handle deliveries

One POST may contain multiple entries, changes, messages, and statuses.
`payload` is Meta's provider-native webhook object. Walk
`payload.entry[].changes[]`, narrow on `change.field` and `message.type`, and
process every applicable item before returning success.

Meta expects a prompt `200` (within a few seconds) or it may mark the webhook
inactive, and it retries non-`200` deliveries with decreasing frequency for up
to seven days, so duplicates are expected. `dispatch()` returns once the
message is durably admitted, before the agent runs, so the route answers
promptly. The message `id` is the `requestId`, so a redelivered message
converges on the original submission instead of starting a second turn.

The `message.type` discriminant covers text, image, audio, video, document,
sticker, location, contacts, interactive button/list/flow replies, legacy
buttons, reactions, order, system, and unsupported messages. Authenticated future
shapes still arrive at runtime, but may require an application cast or type
guard until the type package models them. The `status` discriminant preserves
sent, delivered, read, played, and failed states.

## Respect identity boundaries

Meta supplies a Business-Scoped User ID (`from_user_id`) on every incoming
message and may omit the sender phone number (`from`) once the user adopts a
username. The `conversationRef` helper always uses the BSUID for stable inbound
individual identity, so the outbound request uses the matching `recipient`
field. Phone-number destinations remain supported for explicitly constructed
outbound references. Group identity uses the provider's `group_id`.

The SDK's current high-level text helper models `to` but not the documented
BSUID `recipient` field. Keep the full exported SDK client and use its
authenticated low-level `request()` method for that one application-owned
operation.

Native media payloads carry a bearer-authenticated media `id` (and, on newer
API versions, a transient `url`). Treat those as transport credentials: use the
verified media id with the project-owned client to download media, and do not
forward the raw `payload` or media URLs into model context wholesale.

## Test without Meta

Create original synthetic payloads from the current official schemas and cover:

- GET challenge success, changed tokens, and duplicate query parameters;
- exact-body HMAC verification with changed bytes and Unicode;
- application-side phone-number filtering of authenticated deliveries;
- multiple entries, changes, messages, statuses, and non-`messages` fields;
- phone-only, BSUID-only, and combined identity payloads, including parent
  BSUIDs and omitted phone fields;
- text, media, location, contacts, interactive replies, reactions,
  unsupported messages, and unknown future message types;
- malformed JSON, content type, body limits, and response behavior;
- phone, BSUID, and group instance ids without namespace collisions;
- real SDK helper and low-level BSUID requests against an injected fake Fetch
  transport in workerd;
- the project typecheck and `vite build` for the configured target.

Do not contact Meta or copy third-party fixtures.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
