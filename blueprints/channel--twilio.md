---
{
  "kind": "channel",
  "version": 1,
  "website": "https://www.twilio.com/docs/messaging"
}
---

# Add a Twilio Messaging Channel to Flue

You are an AI coding agent adding verified Twilio SMS and MMS webhook ingress
with project-owned outbound Twilio access to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and whether the project uses one Twilio
address or a Messaging Service.

The channel is a plain Hono sub-app in the project's source. It validates the
`X-Twilio-Signature` over the exact public URL and form fields with Web
Crypto, enforces the fixed account and destination identity, answers with
TwiML, and calls `dispatch()`. The project also owns credentials, outbound
REST access, tools, and dispatch policy. Install `hono` and `valibot` as
direct dependencies if the project does not already have them.

Do not install the official `twilio` Node helper as a runtime dependency in a
Cloudflare project. Its current package declares Node 20, has no edge export,
and imports Node-oriented HTTP, proxy, JWT, query-string, and XML
dependencies. Install `twilio@^6.0.2` only as a development dependency, as an
independent signature oracle in Node tests. Use a small standards-based Fetch
client in project code. Keep Node and workerd tests for every operation the
application relies on.

## Create a Fetch client

Create `<source-dir>/twilio-client.ts`. Implement a project-owned
`TwilioClient` with:

- `accountSid`, `authToken`, optional `fetch`, and optional `apiBaseUrl`
  constructor options;
- `client.messages.create(...)`;
- `POST
  /2010-04-01/Accounts/{AccountSid}/Messages.json`;
- HTTP Basic authentication using the account SID and auth token;
- `application/x-www-form-urlencoded` fields including `To`, exactly one of
  `From` or `MessagingServiceSid`, optional `Body`, repeated `MediaUrl`, and
  optional `StatusCallback`;
- non-2xx error handling and a typed result exposing at least `sid` and
  optional `status`.

Use global `fetch`, `URLSearchParams`, and `btoa`. Do not add Node-only
polyfills. Implement only the operations the application uses.

## Create the channel

Create `<source-dir>/channels/twilio.ts`. Adapt the imported agent, dispatched
message, destination mode, and tool, but keep the verification code intact:

```ts
// flue-blueprint: channel/twilio@1
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';
import { TwilioClient } from '../twilio-client.ts';

export const client = new TwilioClient({
  accountSid: process.env.TWILIO_ACCOUNT_SID!,
  authToken: process.env.TWILIO_AUTH_TOKEN!,
});

// The one Twilio address this channel serves.
const destination: TwilioDestination = {
  type: 'address',
  address: process.env.TWILIO_PHONE_NUMBER!,
};

export const twilio = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';
const encoder = new TextEncoder();

// Path: /channels/twilio/webhook
twilio.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  const accepted = await acceptSignedForm(c.req.raw, requiredEnv('TWILIO_WEBHOOK_URL'));
  if (accepted instanceof Response) return accepted;
  const payload = accepted.payload;
  const { MessageSid, AccountSid, From, To } = payload;
  if (!isRequired(MessageSid) || !isRequired(AccountSid) || !isRequired(From) || !isRequired(To)) {
    return c.body(null, 400);
  }
  if (AccountSid !== requiredEnv('TWILIO_ACCOUNT_SID')) return c.body(null, 403);
  const conversation = incomingConversation(payload, AccountSid, From, To);
  if (!conversation) return c.body(null, 403);

  // Opt-out keywords are control input; Twilio sends the configured reply.
  if (payload.OptOutType === 'STOP') return twiml(c);

  const attributes: Record<string, string> = { messageSid: MessageSid, from: From };
  const numMedia = Number(payload.NumMedia ?? '0');
  if (numMedia > 0) {
    attributes.numMedia = String(numMedia);
    for (let index = 0; index < numMedia; index += 1) {
      const contentType = payload[`MediaContentType${index}`];
      if (typeof contentType === 'string') {
        attributes[`mediaContentType${index}`] = contentType;
      }
    }
  }
  await dispatch(Assistant, {
    id: conversationInstanceId(conversation),
    // Twilio retries a failed webhook with the same MessageSid.
    requestId: MessageSid,
    // Recorded once when this event creates the instance; ignored after.
    initialData:
      conversation.type === 'messaging-service'
        ? {
            type: conversation.type,
            messagingServiceSid: conversation.messagingServiceSid,
            participant: conversation.participant,
          }
        : {
            type: conversation.type,
            address: conversation.address,
            participant: conversation.participant,
          },
    message: {
      kind: 'signal',
      type: 'twilio.message',
      body: typeof payload.Body === 'string' ? payload.Body : '',
      attributes,
    },
  });
  return twiml(c);
});

export function postMessage(
  ref:
    | { type: 'address'; address: string; participant: string }
    | { type: 'messaging-service'; messagingServiceSid: string; participant: string },
) {
  return defineTool({
    name: 'post_twilio_message',
    description: 'Post to the Twilio conversation bound to this agent.',
    input: v.object({ text: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const result = await client.messages.create({
        to: ref.participant,
        body: data.text,
        ...(ref.type === 'messaging-service'
          ? { messagingServiceSid: ref.messagingServiceSid }
          : { from: ref.address }),
      });
      return JSON.stringify({ messageSid: result.sid });
    },
  });
}

type TwilioDestination =
  | { type: 'address'; address: string }
  | { type: 'messaging-service'; messagingServiceSid: string };

type TwilioConversationRef =
  | { type: 'address'; accountSid: string; address: string; participant: string }
  | {
      type: 'messaging-service';
      accountSid: string;
      messagingServiceSid: string;
      address: string;
      participant: string;
    };

/** Twilio's PascalCase form fields. A repeated field becomes a string array. */
type TwilioPayload = Record<string, string | string[] | undefined>;

// The conversation for the configured destination, or undefined when the
// signed message targets another address or Messaging Service.
function incomingConversation(
  payload: TwilioPayload,
  accountSid: string,
  from: string,
  to: string,
): TwilioConversationRef | undefined {
  if (destination.type === 'address') {
    if (to !== destination.address) return undefined;
    return { type: 'address', accountSid, address: to, participant: from };
  }
  if (payload.MessagingServiceSid !== destination.messagingServiceSid) return undefined;
  return {
    type: 'messaging-service',
    accountSid,
    messagingServiceSid: destination.messagingServiceSid,
    address: to,
    participant: from,
  };
}

function conversationInstanceId(ref: TwilioConversationRef): string {
  const base = ['twilio:v1:account', encodeURIComponent(ref.accountSid)];
  const tail = [
    'address',
    encodeURIComponent(ref.address),
    'participant',
    encodeURIComponent(ref.participant),
  ];
  return ref.type === 'address'
    ? [...base, ...tail].join(':')
    : [...base, 'messaging-service', encodeURIComponent(ref.messagingServiceSid), ...tail].join(':');
}

// Reads the form body and verifies X-Twilio-Signature against the configured
// public URL. Answers 415, 400, or 401 as a Response when it fails.
async function acceptSignedForm(
  request: Request,
  publicUrl: string,
): Promise<{ payload: TwilioPayload } | Response> {
  if (mediaType(request.headers.get('content-type')) !== 'application/x-www-form-urlencoded') {
    return new Response(null, { status: 415 });
  }
  let fields: Map<string, string[]>;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await request.arrayBuffer());
    fields = new Map();
    for (const [name, value] of new URLSearchParams(text)) {
      fields.set(name, [...(fields.get(name) ?? []), value]);
    }
  } catch {
    return new Response(null, { status: 400 });
  }
  const signature = request.headers.get('x-twilio-signature');
  // Twilio signs the URL without its connection-override fragment.
  const signedUrl = publicUrl.split('#', 1)[0]!;
  if (!signature || !(await verifyTwilioSignature(signature, signedUrl, fields))) {
    return new Response(null, { status: 401 });
  }
  return {
    payload: Object.fromEntries(
      [...fields].map(([name, values]) => [name, values.length === 1 ? values[0] : values]),
    ),
  };
}

// Twilio signs the full public URL followed by each form field's name and
// value, sorted by name, with HMAC-SHA1 keyed by the auth token, and sends
// the base64 digest. Repeated fields contribute every value in delivery
// order, so `Body=x&Body=x` cannot verify against Twilio's signature for
// `Body=x`.
async function verifyTwilioSignature(
  signature: string,
  url: string,
  fields: Map<string, string[]>,
): Promise<boolean> {
  let data = url;
  for (const name of [...fields.keys()].sort()) {
    for (const value of fields.get(name) ?? []) data += `${name}${value}`;
  }
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(requiredEnv('TWILIO_AUTH_TOKEN')),
      { name: 'HMAC', hash: 'SHA-1' },
      false,
      ['verify'],
    );
    const expected = Uint8Array.from(atob(signature), (char) => char.charCodeAt(0));
    // HMAC verify compares the digests in constant time.
    return await crypto.subtle.verify('HMAC', key, expected, encoder.encode(data));
  } catch {
    return false;
  }
}

function twiml(c: { body(data: string, status: 200, headers: Record<string, string>): Response }) {
  return c.body(EMPTY_TWIML, 200, { 'content-type': 'text/xml; charset=UTF-8' });
}

function isRequired(value: string | string[] | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}

function mediaType(header: string | null): string | undefined {
  return header?.split(';', 1)[0]?.trim().toLowerCase();
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}
```

The route verifies the signature over the exact decoded form before reading
any field. Twilio supplies no signed timestamp, so there is no replay window to
enforce. `bodyLimit` answers `413` for bodies over 1 MiB, and other content
types get `415`.

For a Messaging Service, replace `destination` with:

```ts
const destination: TwilioDestination = {
  type: 'messaging-service',
  messagingServiceSid: process.env.TWILIO_MESSAGING_SERVICE_SID!,
};
```

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { twilio } from './channels/twilio.ts';

const app = new Hono();
app.route('/channels/twilio', twilio);

export default app;
```

The `// Path:` comments assume the conventional `/channels/twilio` mount; a
different mount path shifts the provider URLs accordingly.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the conversation ref fields the reply tool needs, which
the agent reads with `useInitialData()` instead of parsing the instance id.
Per-message facts stay on the signal's `attributes`.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { postMessage } from '../channels/twilio.ts';

const initialDataSchema = v.variant('type', [
	v.object({ type: v.literal('address'), address: v.string(), participant: v.string() }),
	v.object({
		type: v.literal('messaging-service'),
		messagingServiceSid: v.string(),
		participant: v.string(),
	}),
]);

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Twilio channel dispatch.');
	useTool(postMessage(data));
	return 'Reply concisely in the bound Twilio conversation.';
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

## Configure Twilio

Set:

```txt
TWILIO_ACCOUNT_SID=...
TWILIO_AUTH_TOKEN=...
TWILIO_PHONE_NUMBER=...
TWILIO_WEBHOOK_URL=https://example.com/channels/twilio/webhook
```

Configure the phone number or Messaging Service inbound webhook to send `POST`
requests to the exact `TWILIO_WEBHOOK_URL` value. The URL is the channel's
mount path in `app.ts` plus the route suffix (shown with the conventional
mount) and must include any query string. Twilio signs the external
configured URL and form fields in `X-Twilio-Signature`, so do not derive this
value from the incoming request behind a proxy.

The external path may differ from the internal request path when a trusted
proxy strips a prefix. The route validates the signature over the configured
external URL, query string included, while the mounted route owns the internal
path. The incoming request's own query string is not re-checked: it is already
covered by the signed bytes, so any tampering fails the signature (`401`).

Twilio connection-override fragments such as `#rc=2&rp=all` may remain in the
configured value; Twilio does not include the fragment in the signature or
request URL.

Do not expose the account SID, auth token, or authenticated media fetches to
the model.

## Add status callbacks when needed

Status ingress is optional. Add this route only when the application tracks
delivery state, and set `TWILIO_STATUS_CALLBACK_URL` to its exact public URL:

```ts
// channels/twilio.ts
// Path: /channels/twilio/status
twilio.post('/status', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  const accepted = await acceptSignedForm(c.req.raw, requiredEnv('TWILIO_STATUS_CALLBACK_URL'));
  if (accepted instanceof Response) return accepted;
  const { MessageSid, AccountSid, MessageStatus } = accepted.payload;
  if (!isRequired(MessageSid) || !isRequired(AccountSid) || !isRequired(MessageStatus)) {
    return c.body(null, 400);
  }
  if (AccountSid !== requiredEnv('TWILIO_ACCOUNT_SID')) return c.body(null, 403);
  // Persist delivery state (MessageStatus) outside model context.
  return c.body(null, 200);
});
```

Set `StatusCallback` on outbound messages to the same exact public URL.
Status callbacks can be duplicated or arrive out of order; persist transitions
idempotently by message SID.

Twilio does not guarantee `MessagingServiceSid` in every status callback. For
a Messaging Service channel, the signed account SID and the exact signed
callback URL scope the route, so it does not require a matching
`MessagingServiceSid`. Read `MessagingServiceSid` in application code when a
present value matters.

## Handle inbound messages

`payload` is the verified form using Twilio's PascalCase wire names
(`MessageSid`, `From`, `To`, `Body`, `NumMedia`, `NumSegments`, `MediaUrl0`,
`OptOutType`, `Latitude`, geographic, and rich-message fields). Every value is
a string; a repeated parameter becomes a `string[]`. New Twilio parameters
appear under their own names, so read fields directly. Parse numbers, media
counts, and opt-out values in application code.

Treat `OptOutType=STOP` as control input and do not dispatch it to an agent or
attempt an application reply. Twilio handles the configured opt-out response
and blocks subsequent sends according to the Messaging Service policy.

The route answers an empty TwiML `<Response/>` with status `200`. Answer with
explicit TwiML only when the application replies inline. Do not return JSON to
Twilio Messaging webhooks.

Inbound media URLs require Twilio authentication. Fetch them in trusted
application code with the project credentials, and do not dispatch URLs or
downloaded bytes wholesale into model context.

## Respect identity and retries

The route rejects valid signatures for another account, phone/channel
address, or Messaging Service with `403`. Instance ids identify the fixed
Twilio destination plus the external participant; they are not authorization
capabilities.

Twilio can retry failed webhook requests. `dispatch()` returns once the
message is durably admitted, before the agent runs, so the route answers
promptly, and the `MessageSid` is the `requestId`, so a retried webhook
converges on the original submission instead of starting a second turn.

## Test without Twilio

Create original synthetic form posts from current official schemas and cover:

- signatures generated by the current official helper as an independent Node
  oracle;
- Web Crypto HMAC-SHA1 verification in workerd;
- exact configured public URLs, query strings, and connection fragments;
- changed, missing, and malformed signatures;
- fixed account, address, and Messaging Service identity;
- SMS text, MMS media, Advanced Opt-Out, location, rich metadata, and Unicode;
- duplicate and future form fields;
- optional status callbacks, unknown states, errors, duplicates, and ordering
  policy;
- body limits, content types, malformed fields, and the TwiML default;
- address and Messaging Service instance ids;
- real outbound Fetch requests against local fake transports in Node and
  workerd;
- the project typecheck and `vite build` for the configured target.

Do not contact Twilio or copy third-party fixtures.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
