---
{
  "kind": "channel",
  "version": 1,
  "website": "https://shopify.dev"
}
---

# Add a Shopify Channel to Flue

You are an AI coding agent adding verified Shopify webhook ingress and
application-owned Admin GraphQL behavior to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, Shopify installation storage, and which
webhook topics the application needs.

Install the official `@shopify/admin-api-client@^1.1.2` and `lossless-json`,
plus `hono` as a direct dependency if the project does not already have it. Add a compatible `@types/node` development
dependency when the project does not already provide one because
`@shopify/graphql-client` exposes a declaration-only `Buffer` reference. This
does not add Node runtime code to a Worker bundle.

Do not install the full `@shopify/shopify-api` SDK for this blueprint. The
lightweight Admin client supplies the required outbound GraphQL path, and the
channel verifies ingress directly with Web Crypto.

The channel is a plain Hono sub-app in the project's source. It verifies the
exact-body HMAC, enforces a body limit, parses Shopify's JSON losslessly, and
calls `dispatch()`. The project also owns app installation and OAuth, token
lookup and rotation, webhook registration, subscription filters, API-version
upgrades, persistence, compliance workflows, and every model tool.

## Create the channel

Create `<source-dir>/channels/shopify.ts`. Adapt the imported agent and selected
order fields to the application, but keep the verification code intact. Keep
the Admin client bound to one trusted shop domain, API version, and access
token:

```ts
// flue-blueprint: channel/shopify@1
import {
  type ClientResponse,
  createAdminApiClient,
} from '@shopify/admin-api-client';
import { defineTool, dispatch, type JsonValue } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { isSafeNumber, parse } from 'lossless-json';
import { Orders } from '../agents/orders.ts';

const SHOP_DOMAIN = process.env.SHOPIFY_SHOP_DOMAIN!;
const ADMIN_API_VERSION = '2026-04';
const ORDER_INSTANCE_PREFIX = 'shopify-order:';
const MAX_BODY_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

export function createShopifyClient(customFetchApi: typeof fetch = globalThis.fetch) {
  return createAdminApiClient({
    storeDomain: SHOP_DOMAIN,
    apiVersion: ADMIN_API_VERSION,
    accessToken: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN!,
    customFetchApi,
  });
}

export const client = createShopifyClient();

export const shopify = new Hono();

// Path: /channels/shopify/webhook
shopify.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  // Configure JSON delivery; XML subscriptions get 415.
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyShopifyHmac(c.req.header('x-shopify-hmac-sha256'), body))) {
    return c.body(null, 401);
  }
  const payload = parseLosslessJson(body);
  if (payload === undefined) return c.body(null, 400);

  // Shopify's HMAC authenticates the body, not these headers. This comparison
  // is a tenancy consistency check, not authorization by itself.
  const shopDomain = c.req.header('x-shopify-shop-domain');
  if (shopDomain !== SHOP_DOMAIN) {
    return c.json({ error: 'Unexpected Shopify shop.' }, 403);
  }

  switch (c.req.header('x-shopify-topic')) {
    case 'orders/create': {
      const order = parseOrderCreatedPayload(payload);
      if (!order) {
        return c.json({ error: 'Unsupported orders/create payload.' }, 400);
      }

      const webhookId = c.req.header('x-shopify-webhook-id');
      const eventId = c.req.header('x-shopify-event-id');
      await dispatch(Orders, {
        id: orderInstanceId(shopDomain, order.id),
        // Retried deliveries keep their X-Shopify-Webhook-Id.
        ...(webhookId === undefined ? {} : { requestId: webhookId }),
        // Recorded once when this event creates the instance; ignored after.
        initialData: {
          shopDomain,
          orderId: order.id,
          orderName: order.name,
        },
        message: {
          kind: 'signal',
          type: 'shopify.orders/create',
          body: `Shopify order ${order.name} created.`,
          attributes: {
            shopDomain,
            orderId: order.id,
            ...(webhookId === undefined ? {} : { webhookId }),
            ...(eventId === undefined ? {} : { eventId }),
          },
        },
      });
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

const ORDER_QUERY = `#graphql
  query BoundOrder($id: ID!) {
    order(id: $id) {
      id
      name
      displayFinancialStatus
      displayFulfillmentStatus
      totalPriceSet {
        shopMoney {
          amount
          currencyCode
        }
      }
    }
  }
`;

interface ShopifyOrderQuery {
  order: {
    id: string;
    name: string;
    displayFinancialStatus: string | null;
    displayFulfillmentStatus: string;
    totalPriceSet: {
      shopMoney: {
        amount: string;
        currencyCode: string;
      };
    };
  } | null;
}

export function retrieveOrder(orderId: string) {
  return defineTool({
    name: 'retrieve_shopify_order',
    description: 'Retrieve the Shopify order already bound to this agent.',
    async run() {
      const result: ClientResponse<ShopifyOrderQuery> = await client.request(
        ORDER_QUERY,
        {
          variables: { id: `gid://shopify/Order/${orderId}` },
        },
      );
      if (result.errors) throw new Error('Shopify Admin API request failed.');
      if (!result.data?.order) throw new Error('Shopify order was not found.');
      return JSON.stringify(result.data.order);
    },
  });
}

function parseOrderCreatedPayload(
  payload: JsonValue,
): { id: string; name: string } | undefined {
  if (!isRecord(payload) || !isOrderId(payload.id)) return undefined;
  if (typeof payload.name !== 'string' || payload.name.length === 0) {
    return undefined;
  }
  return { id: String(payload.id), name: payload.name };
}

function isOrderId(value: unknown): value is string | number {
  if (typeof value === 'string') return /^[1-9]\d*$/.test(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function orderInstanceId(shopDomain: string, orderId: string): string {
  if (!shopDomain || !orderId) {
    throw new TypeError('Shopify shop domain and order id must be non-empty.');
  }
  return `${ORDER_INSTANCE_PREFIX}${encodeURIComponent(shopDomain)}:${encodeURIComponent(orderId)}`;
}

// Shopify signs the raw body with HMAC-SHA256 keyed by the app's client secret
// and sends the base64 digest in X-Shopify-Hmac-Sha256. During a secret
// rotation, either the current or the previous secret verifies.
async function verifyShopifyHmac(
  header: string | undefined,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const current = process.env.SHOPIFY_CLIENT_SECRET;
  if (!current) throw new Error('SHOPIFY_CLIENT_SECRET is not set.');
  // A base64-encoded 32-byte digest is always 43 characters plus one `=`.
  if (!header || !/^[A-Za-z0-9+/]{43}=$/.test(header)) return false;
  const signature = Uint8Array.from(atob(header), (char) => char.charCodeAt(0));
  const secrets = [current, process.env.SHOPIFY_PREVIOUS_CLIENT_SECRET].filter(
    (secret): secret is string => !!secret,
  );
  const results = await Promise.all(
    secrets.map(async (secret) => {
      const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      // HMAC verify compares the digests in constant time.
      return crypto.subtle.verify('HMAC', key, signature, body).catch(() => false);
    }),
  );
  return results.some(Boolean);
}

// Shopify ids can exceed Number.MAX_SAFE_INTEGER. Safe numbers stay numbers;
// unsafe numeric literals keep their exact decimal spelling as strings.
function parseLosslessJson(body: Uint8Array): JsonValue | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    return parse(text, null, {
      parseNumber: (value) => (isSafeNumber(value) ? Number(value) : value),
    }) as JsonValue;
  } catch {
    return undefined;
  }
}

function mediaType(header: string | undefined): string | undefined {
  return header?.split(';', 1)[0]?.trim().toLowerCase();
}
```

The route verifies the exact request bytes before decoding or parsing them.
Keep the order: read the raw body, verify, then parse. `bodyLimit` answers
`413` for bodies over 1 MiB.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { shopify } from './channels/shopify.ts';

const app = new Hono();
app.route('/channels/shopify', shopify);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/shopify` mount; a
different mount path shifts the provider URL accordingly.

Shopify order ids can exceed JavaScript's safe integer range. The route parses
with `lossless-json`: safe numeric literals remain numbers, while unsafe
numeric literals retain their exact decimal spelling as strings. The example
accepts a positive decimal `string | number`, rejects unsafe JavaScript
numbers, and normalizes the validated id with `String(id)` before constructing
the GraphQL GID. Never run a lossless id string through `Number`.

The example requires `id` and `name` in the `orders/create` payload. When
configuring `includeFields`, preserve those fields or replace the local
identity policy with another stable value the application validates.

`c.req.header('x-shopify-shop-domain')` comes from a Shopify delivery header.
The body HMAC does not sign delivery headers, so never use that value alone to
select an installation token or authorize an outbound request. This
single-shop example binds the client from trusted configuration and uses the
header only to reject an unexpected route context. A multi-shop application
must resolve installations through its own authenticated state and
authorization policy.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the shop and order identity, which the agent reads with
`useInitialData()` instead of parsing the instance id, plus the order name
already parsed from the payload. Per-message facts stay on the signal's
`attributes`.

## Wire the agent

Bind the trusted shop and order selected by application code:

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { retrieveOrder } from '../channels/shopify.ts';

const initialDataSchema = v.object({
  shopDomain: v.string(),
  orderId: v.string(),
  orderName: v.string(),
});

export function Orders() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Shopify channel dispatch.');
	if (data.shopDomain !== process.env.SHOPIFY_SHOP_DOMAIN) {
		throw new TypeError('Unexpected Shopify shop.');
	}
	useTool(retrieveOrder(data.orderId));
	return `Review the newly created Shopify order ${data.orderName} and summarize any fulfillment or payment follow-up.`;
}

Orders.initialData = initialDataSchema;
```

The `initialData` static validates the dispatched `initialData` when the
instance is created; `useInitialData()` returns the parsed value on every
render.

The `'use agent'` directive (the module's first statement) registers the agent
with the application, so `dispatch(...)` from the channel route needs no
`app.ts` mounting. Add
`app.route('/agents/<name>', createAgentRouter(Orders))` (from
`@flue/runtime/routing`) in `app.ts` only when the agent
should also be reachable over HTTP directly.

The model cannot choose another shop, token, URL, API version, or order id
through tool arguments. The agent instance id remains an identifier rather
than an authorization capability; apply the project's normal access policy to
direct agent routes.

The channel-agent import cycle is supported because imported bindings are read
inside route handlers and agent function bodies, never at module scope.

## Credentials and endpoint

Configure a JSON webhook subscription with this URL: the channel's mount path
in `app.ts` plus the route suffix, with the conventional mount:

```txt
https://example.com/channels/shopify/webhook
```

A different mount path changes the URL accordingly. Use JSON delivery; the
route rejects XML.

`SHOPIFY_CLIENT_SECRET` verifies inbound webhook bodies.
`SHOPIFY_ADMIN_ACCESS_TOKEN` authenticates outbound Admin GraphQL requests.
They are separate credentials. `SHOPIFY_PREVIOUS_CLIENT_SECRET` is optional
and supports an overlap while a rotated app secret propagates. Remove the old
secret after the application's rotation window.

`payload` is Shopify's parsed JSON body with its native field names and
nesting. Delivery metadata comes from the provider's native headers:
`x-shopify-topic`, `x-shopify-shop-domain`, `x-shopify-api-version`, and
`x-shopify-webhook-id`, with optional `x-shopify-event-id`,
`x-shopify-triggered-at`, and `x-shopify-sub-topic`. The signature covers the
body only, so read and validate each header the application consumes. A
verified future topic reaches the `default` arm and gets an empty `200`.

Payload fields depend on topic, API version, and subscription field selection.
The route parses them losslessly: JSON numbers within JavaScript's safe
integer range are numbers, while unsafe numeric literals are exact decimal
strings. Validate every field the application consumes and accept both forms
where Shopify can send a 64-bit identifier.

Shopify signs the exact body bytes with base64 HMAC-SHA256. It does not include
the delivery headers in that digest and documents no signed timestamp or
replay window. Treat header metadata as provider routing context, not an
independent cryptographic or authorization claim.

## Response and delivery behavior

Non-2xx responses request retry. Shopify allows five seconds for the complete
request and retries failed deliveries eight times over four hours.
`dispatch()` returns once the message is durably admitted, before the agent
runs, so the route answers well inside that window. Do not block it on slow
operations.

Delivery can be duplicated or arrive out of order. The
`x-shopify-webhook-id` is the `requestId`, so a retried delivery
converges on the original submission instead of starting a second turn.
`x-shopify-event-id`, when present, correlates deliveries caused by the same
merchant action; it is not a replacement for delivery deduplication.

App Store apps must also handle `customers/data_request`, `customers/redact`,
and `shop/redact`. These compliance topics use the same route and verifier.
Implement their business workflows in application code. In particular,
`shop/redact` can arrive after uninstall, so ingress must not require a live
installation token.

## Test without Shopify

Run the project's focused typecheck and `vite build` for the configured
target. Use original synthetic JSON bodies and local secrets:

1. Serialize one body once and preserve its exact bytes.
2. HMAC-SHA256 those bytes with a local client secret and base64-encode the
   digest.
3. Set `X-Shopify-Hmac-Sha256`, `X-Shopify-Topic`,
   `X-Shopify-Shop-Domain`, `X-Shopify-API-Version`, and
   `X-Shopify-Webhook-Id`.
4. Exercise `POST /channels/shopify/webhook`, then prove that changing one
   body byte or the signature is rejected.

Cover the current and previous secret, deliveries that omit optional metadata
headers, malformed JSON, JSON content type, declared and streamed body limits,
`orders/create`, a
safe numeric order id, an unsafe numeric order id preserved as a string, a
future topic, the empty `200` default, a duplicate webhook id that does not
start a second turn, and the three mandatory compliance topics.

Test the real exported client with `createShopifyClient(fakeFetch)`. The fake
transport must reject every unexpected host or path and assert the GraphQL
method, access-token header, API version, variables, and response handling.
Execute ingress and this client request in Node and workerd.

The verified Fetch client path runs in workerd with Flue's required
`nodejs_compat` configuration. This is not a blanket guarantee for the full
Shopify SDK or every Admin client operation. Cloudflare projects may use
`process.env` or typed bindings according to their credential convention and
must validate the exact operations they ship.

Never register a live webhook, mutate a Shopify app, request a real token, or
contact the Admin API during implementation or testing.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
