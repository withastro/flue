---
{
  "kind": "channel",
  "version": 1,
  "website": "https://developer.zendesk.com"
}
---

# Add a Zendesk Channel to Flue

You are an AI coding agent adding verified Zendesk event-subscription ingress
and application-owned Ticketing API behavior to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and deployment target, and
select the first existing source root: `<root>/.flue/`, then `<root>/src/`,
then `<root>/`. Inspect existing agents, `app.ts` (the application's route
map), environment types, secret conventions, Zendesk account configuration,
and the event families the application needs.

Install `hono`, `valibot`, and `lossless-json@^4.3.0` as direct dependencies
if the project does not already have them. Do not install
`node-zendesk` for this blueprint: Zendesk lists it as community maintained rather
than officially supported, and a narrow native Fetch client is portable across
Node and Cloudflare Workers. Add a compatible `@types/node` development
dependency only when the project needs types for `process` or `Buffer`.

The channel is a plain Hono sub-app in the project's source. It verifies the
signature over the timestamp and exact request bytes with Web Crypto, requires
the delivery metadata headers, checks account consistency, parses the
provider-native common event envelope losslessly, and calls `dispatch()`. The
project also owns webhook creation and subscription selection, API tokens and
OAuth, tenant credential lookup, persistence, ticket policy, and every
outbound tool.

## Create the client

Create a small project-owned client such as
`<source-dir>/zendesk-client.ts`. Bind a bare Zendesk subdomain and API
credentials from trusted configuration:

```ts
import { isLosslessNumber, isSafeNumber, parse } from 'lossless-json';

export interface ZendeskClientOptions {
  subdomain: string;
  email: string;
  apiToken: string;
  fetcher?: typeof globalThis.fetch;
}

export interface ZendeskTicket {
  id: string | number;
  subject: string | null;
  status: string;
  requester_id: string | number;
  assignee_id: string | number | null;
  organization_id: string | number | null;
}

type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export function createZendeskClient({
  subdomain,
  email,
  apiToken,
  fetcher = globalThis.fetch,
}: ZendeskClientOptions) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(subdomain)) {
    throw new TypeError('Zendesk subdomain must be a bare DNS label.');
  }
  if (!email || !apiToken) {
    throw new TypeError('Zendesk email and API token must be non-empty.');
  }
  const authorization = `Basic ${Buffer.from(
    `${email}/token:${apiToken}`,
  ).toString('base64')}`;

  return {
    async getTicket(ticketId: string): Promise<ZendeskTicket> {
      if (!/^[1-9]\d*$/.test(ticketId)) {
        throw new TypeError('Zendesk ticket id must be a positive integer.');
      }
      const response = await fetcher(
        `https://${subdomain}.zendesk.com/api/v2/tickets/${ticketId}.json`,
        {
          headers: {
            accept: 'application/json',
            authorization,
          },
        },
      );
      if (!response.ok) {
        throw new Error(`Zendesk API request failed with ${response.status}.`);
      }
      const payload = normalizeJsonValue(parse(await response.text()));
      if (!isRecord(payload) || !isTicket(payload.ticket)) {
        throw new TypeError('Zendesk returned an invalid ticket response.');
      }
      return payload.ticket;
    },
  };
}

function isTicket(value: unknown): value is ZendeskTicket {
  if (!isRecord(value)) return false;
  if (!isZendeskId(value.id)) return false;
  if (!(typeof value.subject === 'string' || value.subject === null)) {
    return false;
  }
  if (typeof value.status !== 'string') return false;
  if (!isZendeskId(value.requester_id)) return false;
  if (!(value.assignee_id === null || isZendeskId(value.assignee_id))) {
    return false;
  }
  return value.organization_id === null || isZendeskId(value.organization_id);
}

function isZendeskId(value: unknown): value is string | number {
  if (typeof value === 'string') return /^[1-9]\d*$/.test(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function normalizeJsonValue(value: unknown): JsonValue | undefined {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  if (isLosslessNumber(value)) {
    return isSafeNumber(value.value) ? Number(value.value) : value.value;
  }
  if (Array.isArray(value)) {
    const result: JsonValue[] = [];
    for (const item of value) {
      const normalized = normalizeJsonValue(item);
      if (normalized === undefined) return undefined;
      result.push(normalized);
    }
    return result;
  }
  if (!isRecord(value)) return undefined;
  const result: { [key: string]: JsonValue } = {};
  for (const [key, item] of Object.entries(value)) {
    const normalized = normalizeJsonValue(item);
    if (normalized === undefined) return undefined;
    result[key] = normalized;
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !isLosslessNumber(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}
```

Use the account's original `*.zendesk.com` subdomain. Do not accept an
arbitrary API base URL or a host-mapped Help Center domain, because that could
send credentials to an unintended destination. OAuth bearer tokens are also
supported by Zendesk, but token acquisition and refresh remain
application-owned. Parse responses losslessly because Zendesk identifiers can
exceed JavaScript's safe integer range.

## Create the channel

Create `<source-dir>/channels/zendesk.ts`. Adapt the imported agent, selected
event types, and payload validation to the application, but keep the
verification code intact:

```ts
// flue-blueprint: channel/zendesk@1
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { isLosslessNumber, isSafeNumber, parse } from 'lossless-json';
import { Assistant } from '../agents/assistant.ts';
import { createZendeskClient } from '../zendesk-client.ts';

export const client = createZendeskClient({
  subdomain: requiredEnv('ZENDESK_SUBDOMAIN'),
  email: requiredEnv('ZENDESK_EMAIL'),
  apiToken: requiredEnv('ZENDESK_API_TOKEN'),
});

export const zendesk = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

// Path: /channels/zendesk/webhook
zendesk.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const signature = parseSignature(c.req.header('x-zendesk-webhook-signature'));
  if (!signature) return c.body(null, 401);
  const delivery = {
    accountId: c.req.header('x-zendesk-account-id'),
    webhookId: c.req.header('x-zendesk-webhook-id'),
    invocationId: c.req.header('x-zendesk-webhook-invocation-id'),
    signatureTimestamp: c.req.header('x-zendesk-webhook-signature-timestamp'),
  };
  if (
    !delivery.accountId ||
    !/^[1-9]\d*$/.test(delivery.accountId) ||
    !delivery.webhookId ||
    !delivery.invocationId ||
    !delivery.signatureTimestamp
  ) {
    return c.body(null, 400);
  }
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyZendeskSignature(signature, delivery.signatureTimestamp, body))) {
    return c.body(null, 401);
  }
  const payload = parseEvent(body);
  if (!payload) return c.body(null, 400);
  // The account and webhook headers are unsigned; the signed account_id must
  // agree with them and with the configured account.
  if (payload.account_id !== delivery.accountId) return c.body(null, 403);
  if (payload.account_id !== requiredEnv('ZENDESK_ACCOUNT_ID')) return c.body(null, 403);
  const webhookId = process.env.ZENDESK_WEBHOOK_ID;
  if (webhookId && delivery.webhookId !== webhookId) return c.body(null, 403);

  switch (payload.type) {
    case 'zen:event-type:ticket.created':
    case 'zen:event-type:ticket.comment_added': {
      const ticketId = ticketIdFromEvent(payload.subject, payload.detail);
      if (!ticketId) return c.json({ error: 'Expected a Zendesk ticket event.' }, 400);
      const ticket: ZendeskTicketRef = { accountId: payload.account_id, ticketId };
      try {
        await dispatch(Assistant, {
          id: `zendesk:v1:account:${encodeURIComponent(ticket.accountId)}:ticket:${encodeURIComponent(ticket.ticketId)}`,
          // Zendesk redelivers with the same signed event id.
          requestId: payload.id,
          // Recorded once when this event creates the instance; ignored after.
          initialData: { accountId: ticket.accountId, ticketId: ticket.ticketId },
          message: {
            kind: 'signal',
            type: `zendesk.${payload.type}`,
            // `event` is Zendesk's provider-native change object; its
            // properties vary by event type.
            body: JSON.stringify(payload.event),
            attributes: {
              eventId: payload.id,
              ticketId,
              occurredAt: payload.time,
              invocationId: delivery.invocationId,
            },
          },
        });
      } catch (error) {
        // 409 is the status Zendesk documents as retryable.
        console.error('Zendesk webhook dispatch failed:', error);
        return c.body(null, 409);
      }
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

export interface ZendeskTicketRef {
  /** Positive decimal Zendesk account id. */
  accountId: string;
  /** Positive decimal ticket id within the account. */
  ticketId: string;
}

export function retrieveTicket(ref: ZendeskTicketRef) {
  if (ref.accountId !== requiredEnv('ZENDESK_ACCOUNT_ID')) {
    throw new TypeError('Expected the configured Zendesk account.');
  }
  return defineTool({
    name: 'retrieve_zendesk_ticket',
    description: 'Retrieve the Zendesk ticket already bound to this agent.',
    async run() {
      return JSON.stringify(await client.getTicket(ref.ticketId));
    },
  });
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };

/**
 * Zendesk's common event envelope. `account_id` is a positive decimal string;
 * other safe numbers stay numbers and unsafe integers keep their exact decimal
 * spelling as strings. `type`, `zendesk_event_version`, `detail`, and `event`
 * stay open; narrow them for the event families the application consumes.
 */
interface ZendeskEvent {
  account_id: string;
  id: string;
  type: string;
  subject: string;
  time: string;
  zendesk_event_version: string;
  event: JsonObject;
  detail: JsonObject;
  [key: string]: JsonValue;
}

function ticketIdFromEvent(subject: string, detail: JsonObject): string | undefined {
  const subjectMatch = /^zen:ticket:([1-9]\d*)$/.exec(subject);
  if (!subjectMatch?.[1]) return undefined;
  const detailId = detail.id;
  if (
    !(
      (typeof detailId === 'string' && /^[1-9]\d*$/.test(detailId)) ||
      (typeof detailId === 'number' && Number.isSafeInteger(detailId) && detailId > 0)
    )
  ) {
    return undefined;
  }
  return String(detailId) === subjectMatch[1] ? subjectMatch[1] : undefined;
}

// Zendesk signs `<signature timestamp><exact request body>` with no delimiter,
// using HMAC-SHA256 keyed by the webhook signing secret, and sends the base64
// digest. It documents no timestamp acceptance window.
async function verifyZendeskSignature(
  signature: Uint8Array<ArrayBuffer>,
  timestamp: string,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const prefix = encoder.encode(timestamp);
  const signed = new Uint8Array(prefix.byteLength + body.byteLength);
  signed.set(prefix);
  signed.set(body, prefix.byteLength);
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(requiredEnv('ZENDESK_WEBHOOK_SIGNING_SECRET')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  // HMAC verify compares the digests in constant time.
  try {
    return await crypto.subtle.verify('HMAC', key, signature, signed);
  } catch {
    return false;
  }
}

function parseSignature(value: string | undefined) {
  if (!value || !/^[A-Za-z0-9+/]{43}=$/.test(value)) return undefined;
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

// Parses the verified body losslessly so large Zendesk ids keep their exact
// value. The envelope's account_id must be a JSON integer literal.
function parseEvent(body: Uint8Array): ZendeskEvent | undefined {
  let raw: unknown;
  try {
    raw = parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  const accountId = raw.account_id;
  if (!isLosslessNumber(accountId) || !/^[1-9]\d*$/.test(accountId.value)) return undefined;
  const event = normalizeJson(raw) as JsonObject;
  event.account_id = accountId.value;
  for (const field of ['id', 'type', 'zendesk_event_version', 'subject', 'time']) {
    if (typeof event[field] !== 'string' || event[field] === '') return undefined;
  }
  if (!isRecord(event.detail) || !isRecord(event.event)) return undefined;
  return event as ZendeskEvent;
}

function normalizeJson(value: unknown): JsonValue {
  if (isLosslessNumber(value)) {
    return isSafeNumber(value.value) ? Number(value.value) : value.value;
  }
  if (Array.isArray(value)) return value.map(normalizeJson);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeJson(item)]));
  }
  return value as JsonValue;
}

function isRecord(value: unknown): value is Record<string, any> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function mediaType(header: string | undefined): string | undefined {
  return header?.split(';', 1)[0]?.trim().toLowerCase();
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}
```

`bodyLimit` answers `413` for bodies over 1 MiB, and other content types get
`415`. A missing or malformed signature gets `401`, missing or malformed
delivery headers get `400`, and an account or webhook mismatch gets `403`
before any application code runs.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { zendesk } from './channels/zendesk.ts';

const app = new Hono();
app.route('/channels/zendesk', zendesk);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/zendesk` mount; a
different mount path shifts the provider URL accordingly.

`payload` is the provider-native common event envelope with Zendesk's own
field names (`account_id`, `id`, `type`, `subject`, `time`,
`zendesk_event_version`, `event`, `detail`), and `delivery` holds the unsigned
request-header metadata (`webhookId`, `invocationId`, `signatureTimestamp`).
The route keeps `type` and `zendesk_event_version` open. Validate fields used
by each selected event family. The example requires matching ticket identity in
both `subject` and `detail.id`; customize that policy only from Zendesk's
documented payload for the event types you subscribe to.

Zendesk's current documentation is inconsistent about ticket delivery setup:
the event catalog and Support UI documentation list ticket subscriptions,
while the developer webhook guide still recommends triggers or automations for
ticket activity. Use the grouped ticket example only when the target account
exposes those event subscriptions. Otherwise, research and implement the
account's customizable trigger payload as a separate application-specific
channel instead of passing it through this fixed event-envelope contract.

Zendesk's HMAC covers the signature timestamp concatenated directly with the
exact request body. It does not cover the account, webhook, or invocation
headers. The route requires those headers and checks payload `account_id`
against the account header, but they remain provider routing metadata rather
than independent authorization capabilities.

`initialData` is the instance's creation data: recorded once when the event creates
the instance and ignored afterward, so the route passes it on every
dispatch. It carries the ticket identity, which the agent reads with
`useInitialData()` instead of parsing the instance id. Per-message facts stay
on the signal's `attributes`.

## Wire the agent

Bind the account and ticket selected by verified application code:

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { retrieveTicket } from '../channels/zendesk.ts';

const initialDataSchema = v.object({
	accountId: v.string(),
	ticketId: v.string(),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Zendesk channel dispatch.');
	useTool(retrieveTicket(data));
	return 'Review the inbound Zendesk ticket event. Retrieve the current ticket when more context is needed.';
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

The tool accepts no account, ticket id, subdomain, token, or API host from the
model. The instance id is an identifier, not an authorization capability;
apply the project's normal policy to direct agent routes.

The channel-agent import cycle is supported because imported bindings are read
inside route handlers and agent function bodies, never at module scope.

## Configure the endpoint

Create a Zendesk webhook event subscription with the channel's mount path in
`app.ts` plus the route suffix, shown with the conventional mount:

```txt
https://example.com/channels/zendesk/webhook
```

A different mount path changes the URL accordingly. Configure JSON delivery
and use the webhook's signing secret as `ZENDESK_WEBHOOK_SIGNING_SECRET`.

Zendesk sends:

```txt
X-Zendesk-Account-Id
X-Zendesk-Webhook-Id
X-Zendesk-Webhook-Invocation-Id
X-Zendesk-Webhook-Signature
X-Zendesk-Webhook-Signature-Timestamp
```

The signature is base64 HMAC-SHA256 over:

```txt
<signature timestamp><exact request body>
```

There is no delimiter. The route verifies the bytes before UTF-8 decoding
or JSON parsing. Zendesk does not document a timestamp acceptance window, so
the route does not invent a clock-skew or freshness rule. The signed event
`id` is the `requestId`; use the unsigned invocation header only to
correlate provider delivery attempts.

`ZENDESK_WEBHOOK_SIGNING_SECRET` verifies ingress.
`ZENDESK_API_TOKEN` authenticates the project-owned Ticketing API client. They
are separate credentials. `ZENDESK_WEBHOOK_ID` is an optional consistency
restriction for deployments dedicated to one webhook.

## Response and delivery behavior

The route answers an empty `200` once the event is admitted or ignored. When
`dispatch()` fails, it logs the error and answers `409`, which Zendesk retries
up to three times.

Zendesk allows 12 seconds for the complete request. `dispatch()` returns once
the message is durably admitted, before the agent runs, so the route answers
well within that window. Keep slow work out of the route.

Zendesk retries `409` responses up to three times. It retries `429` and `503`
when `Retry-After` is less than 60 seconds, and retries timeouts up to five
times. Delivery is best effort and may be duplicated or omitted. Zendesk can
also pause a failing endpoint through its circuit breaker.

Use the default exact `200` for ordinary acknowledgment. Use custom response
statuses only when their retry behavior is intentional.

## Scope boundaries

This blueprint targets provider-defined JSON event subscriptions. Do not broaden
the same route to customizable trigger or automation payloads: those can
use different HTTP methods, media types, and developer-authored schemas.

Sunshine Conversations uses a separate API-key protocol, explicit event
batches, and different retry behavior. Zendesk AI Agent webhooks currently
lack a documented trustworthy inbound authentication contract. Treat either
as separate future channel research rather than silently accepting them here.

The route does not create a webhook, choose subscriptions, configure
triggers, perform OAuth, store tokens, persist tickets, or define support
workflow policy.

## Test without Zendesk

Run the project's strict typecheck, `vite build` for the configured target,
and actual workerd tests. Flue projects already enable `nodejs_compat`.

Create an original synthetic common event envelope and local signing secret.
Serialize the body once, prepend the exact signature timestamp, HMAC-SHA256
those bytes, and base64-encode the digest. Cover:

- valid exact bytes and rejection after changing one byte;
- missing, malformed, and incorrect signature inputs;
- required account, webhook, invocation, and timestamp headers;
- payload/header account mismatch and configured account or webhook mismatch;
- selected ticket events plus a future event type and schema version;
- an unsafe numeric `account_id` preserved without rounding;
- malformed UTF-8 and JSON, media type, and declared and streamed body limits;
- the empty `200` acknowledgment and the event id as the `requestId`;
- a failed dispatch answering `409`, and the canonical instance id.

Test the exported client in Node and workerd with injected fail-closed Fetch.
Assert the exact `*.zendesk.com/api/v2/tickets/{id}.json` URL, `GET` method,
Basic authorization, and response parsing. Reject every unexpected
destination and confirm `process` and `Buffer` are provided by
`nodejs_compat`.

Never create or modify a live webhook, subscribe to live events, request a real
token, or contact Zendesk during implementation or testing.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
