---
{
  "kind": "channel",
  "version": 1,
  "website": "https://resend.com"
}
---

# Add a Resend Channel to Flue

You are an AI coding agent adding verified Resend webhook ingress and
application-owned email behavior to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, receiving-domain setup, and which
Resend email, contact, or domain events the application needs.

Install the official `resend@^6.12.4` SDK with the project's package manager,
plus `hono` as a direct dependency if the project does not already have it. Add compatible `@types/node` and `@types/react` development
dependencies because the SDK's public declarations reference `Buffer` and
React email types. Both are declaration-only requirements; they do not add
Node or React runtime code to a Worker bundle.

The channel is a plain Hono sub-app in the project's source. It verifies
Resend's Svix signature over the exact body with Web Crypto and calls
`dispatch()`. The project also owns receiving domains and MX records, webhook
registration, credentials, persistence, retrieving complete email content and
attachments, outbound email, replies, and every model tool.

## Create the channel

Create `<source-dir>/channels/resend.ts`. Adapt the imported agent, dispatched
message, local message identity, and retrieval tool to the application, but
keep the verification code intact:

```ts
// flue-blueprint: channel/resend@1
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { Resend, type WebhookEventPayload } from 'resend';
import { Assistant } from '../agents/assistant.ts';

const EMAIL_INSTANCE_PREFIX = 'resend-email:';
const MAX_BODY_BYTES = 1024 * 1024;
const TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;
const encoder = new TextEncoder();

export const client = new Resend(process.env.RESEND_API_KEY!);

export const resend = new Hono();

// Path: /channels/resend/webhook
resend.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const id = c.req.header('svix-id');
  const timestamp = c.req.header('svix-timestamp');
  const signature = c.req.header('svix-signature');
  if (!id || !timestamp || !/^\d+$/.test(timestamp) || Number(timestamp) <= 0 || !signature) {
    return c.body(null, 400);
  }
  const payload = decodeUtf8(new Uint8Array(await c.req.arrayBuffer()));
  // Svix convention: answer a failed verification with 400.
  if (payload === undefined || !(await verifySvixSignature(id, timestamp, signature, payload))) {
    return c.body(null, 400);
  }
  const raw = parseJson(payload);
  if (!isRecord(raw) || typeof raw.type !== 'string' || raw.type.length === 0) {
    return c.body(null, 400);
  }
  const event = raw as WebhookEventPayload;

  switch (event.type) {
    case 'email.received': {
      await dispatch(Assistant, {
        id: emailInstanceId(event.data.email_id),
        // Resend retries with the same svix-id.
        requestId: id,
        // Recorded once when this event creates the instance; ignored after.
        initialData: {
          emailId: event.data.email_id,
          from: event.data.from,
          subject: event.data.subject,
          receivedAt: new Date(event.data.created_at).toISOString(),
        },
        message: {
          kind: 'signal',
          type: 'resend.email.received',
          // The webhook carries envelope data only; the agent retrieves the
          // full email text through the retrieve_resend_email tool.
          body: event.data.subject,
          attributes: {
            deliveryId: id,
            messageId: event.data.message_id,
            to: event.data.to.join(', '),
            ...(event.data.cc.length === 0 ? {} : { cc: event.data.cc.join(', ') }),
            ...(event.data.attachments.length === 0
              ? {}
              : { attachmentCount: String(event.data.attachments.length) }),
          },
        },
      });
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

export function retrieveReceivedEmail(emailId: string) {
  return defineTool({
    name: 'retrieve_resend_email',
    description: 'Retrieve the complete inbound email already bound to this agent.',
    async run() {
      const result = await client.emails.receiving.get(emailId);
      if (result.error) throw new Error(result.error.message);
      return JSON.stringify(result.data);
    },
  });
}

export function emailInstanceId(emailId: string): string {
  if (!emailId) throw new TypeError('Resend email id must be non-empty.');
  return `${EMAIL_INSTANCE_PREFIX}${encodeURIComponent(emailId)}`;
}

// Resend signs webhooks with Svix: HMAC-SHA256 over
// `{svix-id}.{svix-timestamp}.{body}`, keyed by the base64 part of the
// `whsec_` secret. svix-signature lists space-separated `v1,<base64>` entries;
// any one matching entry verifies the delivery.
async function verifySvixSignature(
  id: string,
  timestamp: string,
  header: string,
  payload: string,
): Promise<boolean> {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) throw new Error('RESEND_WEBHOOK_SECRET is not set.');
  const seconds = Number(timestamp);
  if (Math.abs(Math.floor(Date.now() / 1000) - seconds) > TIMESTAMP_TOLERANCE_SECONDS) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    'raw',
    base64ToBytes(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const signed = encoder.encode(`${id}.${seconds}.${payload}`);
  for (const entry of header.split(' ')) {
    const [version, candidate] = entry.split(',');
    if (version !== 'v1' || !candidate) continue;
    try {
      // HMAC verify compares the digests in constant time.
      if (await crypto.subtle.verify('HMAC', key, base64ToBytes(candidate), signed)) return true;
    } catch {
      // Malformed base64 never matches.
    }
  }
  return false;
}

function base64ToBytes(value: string) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function mediaType(header: string | undefined): string | undefined {
  return header?.split(';', 1)[0]?.trim().toLowerCase();
}

function decodeUtf8(body: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return undefined;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
```

The route verifies the exact request bytes before parsing them. Keep the
order: read the raw body, verify, then parse. A `svix-timestamp` more than five
minutes from the server clock fails verification, which bounds replays.
`bodyLimit` answers `413` for bodies over 1 MiB, and other content types get
`415`. Missing delivery headers and failed verification get `400`, the Svix
convention.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { resend } from './channels/resend.ts';

const app = new Hono();
app.route('/channels/resend', resend);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/resend` mount; a
different mount path shifts the provider URL accordingly.

The webhook contains message metadata and attachment descriptors, not all body
content. Retrieve the full message later with
`client.emails.receiving.get(emailId)`. When attachment content is needed, use
the project-owned `client.emails.receiving.attachments` API to obtain signed
download URLs, then apply the application's authorization, storage, and
model-context policy.

Do not fetch every inbound body or attachment during webhook handling by
default. Do not add a generic Resend tool collection. Any send, forward, or
reply tool must bind credentials, sender, recipient policy, and the relevant
message in trusted application code rather than accepting arbitrary values from
the model.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the structured envelope facts, which the agent reads with
`useInitialData()` instead of parsing the instance id, plus small
instance-constant context like who the email is from and its subject.
Per-message facts stay on the signal's `attributes`.

## Wire the agent

Bind the trusted inbound email fields inside the agent component:

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { retrieveReceivedEmail } from '../channels/resend.ts';

const initialDataSchema = v.object({
  emailId: v.string(),
  from: v.string(),
  subject: v.string(),
  receivedAt: v.pipe(v.string(), v.isoTimestamp()),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Resend channel dispatch.');
	useTool(retrieveReceivedEmail(data.emailId));
	return `Review the inbound support email, handling an email from ${data.from} about ${data.subject} received at ${data.receivedAt}. Retrieve the complete email when its body or headers are needed.`;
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

This is an application-defined message-scoped agent instance: Resend's
`message_id` identifies one email message, not a stable thread root. If the application groups replies or
related mail, define and persist that thread policy itself.

The channel-agent import cycle is supported because imported bindings are read
inside route handlers and agent function bodies, never at module scope.

## Credentials and endpoint

Configure the webhook URL as the channel's mount path in `app.ts` plus the
route suffix, with the conventional mount:

```txt
https://example.com/channels/resend/webhook
```

A different mount path changes the URL accordingly. Subscribe only to
events the application handles.

`RESEND_WEBHOOK_SECRET` verifies inbound deliveries.
`RESEND_API_KEY` authenticates project-owned API calls. They are separate
credentials. Follow the project's secret conventions and never invent values.
Receiving-domain ownership, MX records, webhook creation, signing-secret
rotation, API-key storage, and reply routing remain application concerns.

The verified payload is typed as the SDK's `WebhookEventPayload` union with
its original `snake_case` fields. Switch on `event.type` to narrow to a
specific variant. A verified delivery whose `type` is outside the SDK union
keeps its native `type`, `created_at`, and `data` fields and reaches the
`default` arm, so applications can handle newly introduced provider events.

Resend provides at-least-once delivery and does not guarantee ordering. The
`svix-id` is the `requestId`, so a redelivery converges on the original
submission instead of starting a second turn. The route does not reorder
events or infer a thread.

Resend retries every status other than `200`, so answer with a non-`200`
status only when the application intentionally wants redelivery.

## Test without Resend

Run the project's focused typecheck and `vite build` for the configured
target. The SDK and verifier run in Node and workerd with Flue's required
`nodejs_compat` configuration. Use the project's existing credential
convention; both `process.env` and typed Worker bindings are supported.

Use only original synthetic webhook bodies. Generate local signatures over the
exact unchanged body:

1. Choose local `svix-id` and Unix `svix-timestamp` values.
2. Decode the base64 portion of a synthetic `whsec_<base64>` secret.
3. HMAC-SHA256 the UTF-8 string
   `<svix-id>.<svix-timestamp>.<exact-body>`.
4. Set `svix-signature` to `v1,<base64-signature>`.
5. Exercise `POST /channels/resend/webhook`, then prove that changing one body
   byte, signature, id, or timestamp is rejected. The SDK's
   `client.webhooks.verify()` accepts the same signatures, which makes it a
   useful cross-check in tests.

Cover current known events, a future unknown event, missing and stale
signatures, malformed JSON, content type, body limits, and a redelivered
`svix-id` that does not start a second turn.

Test outbound retrieval through the real `Resend` client with a fake transport.
Construct a test-only client using a local `baseUrl`, replace `globalThis.fetch`
with a stub that rejects every unexpected URL, and assert the expected
`GET /emails/receiving/<email-id>` request and authorization header. Exercise
that fake transport in Node and workerd.

Never create a receiving domain, change MX records, register a webhook, send an
email, retrieve live content, or otherwise contact Resend during implementation
or testing.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
