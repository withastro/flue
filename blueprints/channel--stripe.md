---
{
  "kind": "channel",
  "version": 1,
  "website": "https://stripe.com"
}
---

# Add a Stripe Channel to Flue

You are an AI coding agent adding verified Stripe webhook ingress and
application-owned Stripe API behavior to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, the Stripe event destination's payload
style, and which event types the application needs.

Install Stripe's official `stripe@^22.2.1` SDK with the project's package
manager, plus `hono` as a direct dependency if the project does not already
have it. In a TypeScript project, keep the compatible
`@types/node` peer available because Stripe's declarations reference those
types even when the runtime selects its Worker implementation. Add it as a
development dependency when the package manager does not install required
peers automatically. Do not add a generic Stripe tool collection.

The channel is a plain Hono sub-app in the project's source. It verifies the
`Stripe-Signature` header with Web Crypto and calls `dispatch()`. Use snapshot
events by default. Use the thin-notification route only when the Stripe event
destination is explicitly configured to send thin event notifications.

## Create the channel

Create `<source-dir>/channels/stripe.ts`. Adapt the imported agent, dispatched
message, and customer policy to the application, but keep the verification
code intact:

```ts
// flue-blueprint: channel/stripe@1
import Stripe from 'stripe';
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { Billing } from '../agents/billing.ts';

export const client = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  httpClient: Stripe.createFetchHttpClient(),
});

export const stripe = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const SIGNATURE_TOLERANCE_SECONDS = 300;
const encoder = new TextEncoder();

// Path: /channels/stripe/webhook
stripe.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const header = c.req.header('stripe-signature');
  if (!header) return c.body(null, 400);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyStripeSignature(header, body))) return c.body(null, 400);

  const raw = parseJson(body);
  // Snapshot destinations send `event` objects; thin ones send `v2.core.event`.
  if (!isRecord(raw) || raw.object !== 'event') return c.body(null, 400);
  const event = raw as Stripe.Event;

  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object;
      const customerId =
        typeof session.customer === 'string' ? session.customer : session.customer?.id;
      if (!customerId) return c.body(null, 200);

      await dispatch(Billing, {
        id: customerId,
        // Stripe redelivers an event with the same id.
        requestId: event.id,
        // Recorded once when this event creates the instance; ignored after.
        initialData: { customerId },
        message: {
          kind: 'signal',
          type: `stripe.${event.type}`,
          body: `Checkout session ${session.id} reported payment status ${session.payment_status}.`,
          attributes: {
            eventId: event.id,
            customerId,
            sessionId: session.id,
            paymentStatus: session.payment_status,
            ...(session.amount_total === null ? {} : { amountTotal: String(session.amount_total) }),
            ...(session.currency === null ? {} : { currency: session.currency }),
          },
        },
      });
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

export function retrieveCustomer(customerId: string) {
  return defineTool({
    name: 'retrieve_stripe_customer',
    description: 'Retrieve the Stripe customer bound to this billing agent.',
    async run() {
      const customer = await client.customers.retrieve(customerId);
      return JSON.stringify(
        'deleted' in customer
          ? { id: customer.id, deleted: true }
          : { id: customer.id, name: customer.name, email: customer.email },
      );
    },
  });
}

// Stripe signs `{t}.{raw body}` with HMAC-SHA256 keyed by the endpoint's
// signing secret (the whole `whsec_...` string). Stripe-Signature carries
// `t=<unix seconds>` and one or more `v1=<hex digest>` entries; any matching
// entry verifies. Like Stripe's SDK, only timestamps older than the tolerance
// are rejected.
async function verifyStripeSignature(
  header: string,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is not set.');
  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const item of header.split(',')) {
    const [key, value] = item.split('=');
    if (key === 't') timestamp = value;
    if (key === 'v1' && value) signatures.push(value);
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || signatures.length === 0) return false;
  if (Math.floor(Date.now() / 1000) - Number(timestamp) > SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }
  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.byteLength + body.byteLength);
  signed.set(prefix);
  signed.set(body, prefix.byteLength);
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  for (const signature of signatures) {
    if (!/^[0-9a-f]{64}$/.test(signature)) continue;
    // HMAC verify compares the digests in constant time.
    if (await crypto.subtle.verify('HMAC', key, hexToBytes(signature), signed)) return true;
  }
  return false;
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
```

The route verifies the exact request bytes before parsing them. Keep the
order: read the raw body, verify, then parse. A signature timestamp more than
five minutes old fails verification, which bounds replays. `bodyLimit`
answers `413` for bodies over 1 MiB, and other content types get `415`. A
missing or failed signature gets `400`, as Stripe's SDK reports it.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { stripe } from './channels/stripe.ts';

const app = new Hono();
app.route('/channels/stripe', stripe);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/stripe` mount; a
different mount path shifts the provider URL accordingly.

The example assumes one Stripe account and uses its customer id as the agent
instance id. For Connect or organization destinations, derive a stable
application-specific id that also includes the verified `event.account` or
`event.context`, and bind the matching request context in trusted code.

If the application does not need customer retrieval, replace or omit the
example tool. Never let the model choose arbitrary Stripe accounts,
credentials, customer ids, API paths, or request options unless the
application has explicitly authorized that access.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the customer identity the bound tool needs, which the
agent reads with `useInitialData()` instead of parsing the instance id.
Per-message facts stay on the signal's `attributes`. The instance id
identifies the customer; it is not an authorization capability.

## Wire the agent

Bind the trusted customer id inside the agent component:

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { retrieveCustomer } from '../channels/stripe.ts';

const initialDataSchema = v.object({
	customerId: v.string(),
});

export function Billing() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Stripe channel dispatch.');
	useTool(retrieveCustomer(data.customerId));
	return 'Review the completed Checkout event and summarize any billing follow-up that is needed.';
}

Billing.initialData = initialDataSchema;
```

The `initialData` static validates the dispatched `initialData` when the
instance is created; `useInitialData()` returns the parsed value on every
render.

The `'use agent'` directive (the module's first statement) registers the agent
with the application, so `dispatch(...)` from the channel route needs no
`app.ts` mounting. Add
`app.route('/agents/<name>', createAgentRouter(Billing))` (from
`@flue/runtime/routing`) in `app.ts` only when the agent
should also be reachable over HTTP directly.

The channel-agent import cycle is supported because imported bindings are read
inside route handlers and agent function bodies, never at module scope.

## Thin event notifications

For a destination configured with thin payloads, the signature scheme is the
same, but the payload is a `v2.core.event` notification. Replace the snapshot
route's parsing and dispatch with this check and switch:

```ts
// Thin destinations: replaces everything after verification in the route.
const raw = parseJson(body);
if (!isRecord(raw) || raw.object !== 'v2.core.event') return c.body(null, 400);
const notification = raw as { id: string; type: string; context?: string };

switch (notification.type) {
  default:
    return c.body(null, 200);
}
```

A thin notification carries ids, not resource data. When the application
needs current data, fetch the full event through the project-owned client
with `client.v2.core.events.retrieve(notification.id)`, passing the
notification's `context` as `stripeContext` for organization or Connect
destinations. Keep those API calls, credentials, and authorization policy in
application code.

Do not normalize snapshot events and thin notifications into one schema. They
have different provider semantics and SDK APIs.

Stripe's generated event unions describe the installed SDK version. A verified
event type that is newer than those declarations still reaches the route. Until the
project upgrades Stripe, use `switch (event.type as string)` to observe that
future type and validate its resource fields in application code rather than
weakening every known event's native narrowing.

## Credentials and verification

`STRIPE_WEBHOOK_SECRET` verifies the exact request bytes and timestamp from the
`Stripe-Signature` header. `STRIPE_SECRET_KEY` authenticates outbound Stripe API
calls and initializes the project-owned SDK client. They are separate
credentials. Follow the project's secret conventions and never invent values.

Configure the Stripe event destination as the channel's mount path in `app.ts`
plus the route suffix, with the conventional mount:

```txt
https://example.com/channels/stripe/webhook
```

A different mount path changes the configured URL accordingly.
Subscribe only to event types the application handles.

The official Stripe SDK exposes a `workerd` implementation backed by Fetch, and
the route's verification uses only Web Crypto. For Cloudflare projects, use the existing credential convention;
Flue's required `nodejs_compat` configuration supports `process.env`, and
typed Worker bindings remain an option. The completed project must execute
webhook verification and one fake-transport client request in workerd under
that configuration and pass its actual Cloudflare build.

`dispatch()` returns once the message is durably admitted, before the agent
runs, so the route acknowledges promptly.

Run the project typecheck and `vite build` for the configured target. Generate
original local snapshot and thin payloads with `Stripe-Signature` HMACs; the
SDK's `client.webhooks.generateTestHeaderStringAsync()` produces them. Test
valid and tampered exact bytes, missing and stale signatures, payload-mode
mismatches, malformed and oversized bodies, `/channels/stripe/webhook`, and the
empty `200` default. Exercise one official SDK request through fake Fetch in
Node and workerd. Do not contact Stripe.

Stripe can deliver duplicates and does not guarantee ordering. The `event.id`
is the `requestId`, so a redelivered event converges on the original
submission instead of starting a second turn. Separate Stripe Event objects
can still describe the same resource change, so business operations must also
be idempotent.

Do not use this ordinary webhook blueprint for synchronous real-time Issuing
authorization decisions. Event-destination registration, signing-secret
rotation, OAuth, API-key storage, ordering, replay recovery, and business
persistence remain application concerns.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
