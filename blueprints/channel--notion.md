---
{
  "kind": "channel",
  "version": 1,
  "website": "https://developers.notion.com"
}
---

# Add a Notion Channel to Flue

You are an AI coding agent adding verified Notion webhook ingress and
application-owned Notion API behavior to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and which Notion page or comment events
the application needs.

Install the official `@notionhq/client@^5.22.0`, plus `hono` as a direct
dependency if the project does not already have it. In a strict
TypeScript project, keep the compatible `@types/node` peer available because
the official client's declarations import `node:http`, even when the runtime
uses Fetch. Add it as a development dependency when the package manager does
not install required peers automatically. If the project's `tsconfig.json`
limits `compilerOptions.types`, include `"node"` there.

The channel is a plain Hono sub-app in the project's source. It verifies
Notion's exact-body signature with Web Crypto and calls `dispatch()`. The
project also owns the official client, OAuth and installation lifecycle,
webhook subscription creation, token storage, event selection, ordering,
resource-fetching policy, and every outbound tool.

## Create the channel

Create `<source-dir>/channels/notion.ts`. Adapt the imported agent, dispatched
message, page identity, and tool to the application, but keep the
verification code intact:

```ts
// flue-blueprint: channel/notion@1
import { Client } from '@notionhq/client';
import type {
  PageContentUpdatedWebhookPayload,
  PageCreatedWebhookPayload,
  PageLockedWebhookPayload,
  PageMovedWebhookPayload,
  PagePropertiesUpdatedWebhookPayload,
  PageUndeletedWebhookPayload,
  PageUnlockedWebhookPayload,
} from '@notionhq/client';
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { Assistant } from '../agents/assistant.ts';

const PAGE_INSTANCE_PREFIX = 'notion-page:';
const MAX_BODY_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

const notionFetch: NonNullable<
  NonNullable<ConstructorParameters<typeof Client>[0]>['fetch']
> = (url, init) =>
  globalThis.fetch(url, {
    method: init?.method,
    headers: init?.headers,
    body: init?.body,
  });

export const client = new Client({
  auth: process.env.NOTION_TOKEN!,
  fetch: notionFetch,
});

export const notion = new Hono();

// Path: /channels/notion/webhook
notion.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  const verificationToken = process.env.NOTION_WEBHOOK_VERIFICATION_TOKEN || undefined;
  const signature = c.req.header('x-notion-signature');

  // Notion's one-time setup request is unsigned and carries the token itself.
  if (!signature) {
    const raw = parseJson(body);
    const received = isRecord(raw) ? raw.verification_token : undefined;
    if (typeof received !== 'string' || received.length === 0) return c.body(null, 401);
    if (verificationToken && (await secretsEqual(received, verificationToken))) {
      return c.body(null, 200);
    }
    // Initial setup only: persist the received token through the project's
    // secure secret workflow, then set NOTION_WEBHOOK_VERIFICATION_TOKEN and
    // remove these lines.
    // await saveNotionWebhookVerificationToken(received);
    // return c.body(null, 200);
    return c.body(null, verificationToken ? 403 : 401);
  }

  // Without the stored token there is no key to verify signed events with.
  if (!verificationToken) return c.body(null, 503);
  if (!(await verifyNotionSignature(signature, body, verificationToken))) {
    return c.body(null, 401);
  }
  const raw = parseJson(body);
  if (!isRecord(raw) || typeof raw.type !== 'string' || raw.type.length === 0) {
    return c.body(null, 400);
  }
  const event = raw as NotionPageEvent;

  switch (event.type) {
    case 'page.created':
    case 'page.content_updated':
    case 'page.properties_updated':
    case 'page.moved':
    case 'page.undeleted':
    case 'page.locked':
    case 'page.unlocked': {
      await dispatch(Assistant, {
        id: pageInstanceId(event.entity.id),
        // Notion retries failed deliveries with the same event id.
        requestId: event.id,
        // Recorded once when this event creates the instance; ignored after.
        initialData: {
          pageId: event.entity.id,
        },
        message: {
          kind: 'signal',
          type: `notion.${event.type}`,
          // `data` is Notion's event-specific detail object; page events
          // carry no natural message text.
          body: JSON.stringify(event.data ?? {}),
          attributes: {
            eventId: event.id,
            pageId: event.entity.id,
            attemptNumber: String(event.attempt_number),
            authorIds: event.authors.map((author) => author.id).join(','),
          },
        },
      });
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

export function retrievePage(pageId: string) {
  return defineTool({
    name: 'retrieve_notion_page',
    description: 'Retrieve the Notion page bound to this agent.',
    async run() {
      const page = await client.pages.retrieve({ page_id: pageId });
      return JSON.stringify({
        id: page.id,
        object: page.object,
        archived: 'archived' in page ? page.archived : undefined,
        inTrash: 'in_trash' in page ? page.in_trash : undefined,
      });
    },
  });
}

// The SDK payload types for the events this route handles. Add the types of
// any further events the application selects.
type NotionPageEvent =
  | PageCreatedWebhookPayload
  | PageContentUpdatedWebhookPayload
  | PagePropertiesUpdatedWebhookPayload
  | PageMovedWebhookPayload
  | PageUndeletedWebhookPayload
  | PageLockedWebhookPayload
  | PageUnlockedWebhookPayload;

export function pageInstanceId(pageId: string): string {
  if (!pageId) throw new TypeError('Notion page id must be non-empty.');
  return `${PAGE_INSTANCE_PREFIX}${encodeURIComponent(pageId)}`;
}

// Notion signs the raw body with HMAC-SHA256 keyed by the subscription's
// verification token and sends `sha256=<hex digest>` in X-Notion-Signature.
async function verifyNotionSignature(
  header: string,
  body: Uint8Array<ArrayBuffer>,
  verificationToken: string,
): Promise<boolean> {
  const signature = /^sha256=([0-9a-fA-F]{64})$/.exec(header)?.[1];
  if (!signature) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(verificationToken),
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
// the token's length or prefix.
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

The route verifies the exact request bytes before parsing signed events. Keep
the order: read the raw body, verify, then parse. Notion supplies no signed
timestamp, so there is no replay window to enforce. `bodyLimit` answers `413`
for bodies over 1 MiB, and other content types get `415`.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { notion } from './channels/notion.ts';

const app = new Hono();
app.route('/channels/notion', notion);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/notion` mount; a
different mount path shifts the provider URL accordingly.

The page identity helper is application code, not a capability supplied by
Notion. The example uses Notion's page id because one project-owned client
selects the installation. Add verified workspace or installation identity to
the local id when the application serves multiple credential domains. Do not
treat workspace, subscription, integration, page, or delivery ids as
authorization for outbound API calls.

The tool accepts no page id from the model. Trusted code binds the page selected
by the verified event. Fetch only the current resource fields the application
needs; do not automatically retrieve every changed page during webhook
handling.

The example omits `page.deleted` because its bound retrieval tool may no longer
be able to read that page. Route deletion events to application persistence
when they matter. Comment events expose `event.data.page_id`; group the selected
comment cases into the same local page identity only when that matches the
application's agent policy.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the page id the agent's tool binds to, which the agent
reads with `useInitialData()` instead of parsing the instance id. Per-message
facts stay on the signal's `attributes`.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { retrievePage } from '../channels/notion.ts';

const initialDataSchema = v.object({
	pageId: v.string(),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Notion channel dispatch.');
	useTool(retrievePage(data.pageId));
	return 'Review the Notion page change. Retrieve the current page when its properties are needed.';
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

## Configure endpoint verification

Configure the exact webhook URL: the channel's mount path in `app.ts` plus the
route suffix, with the conventional mount:

```txt
https://example.com/channels/notion/webhook
```

A different mount path changes the URL accordingly.

Notion first sends one unsigned JSON object containing `verification_token`.
This request is setup traffic, not authenticated application ingress. To
capture it:

1. Temporarily enable the commented setup lines in the unsigned branch.
2. Persist the value through the project's secure secret-management workflow.
3. Set `NOTION_WEBHOOK_VERIFICATION_TOKEN` and redeploy.
4. Remove the temporary setup lines.

Do not log the token, dispatch it to an agent, or leave setup capture enabled as
ordinary event handling. Until `NOTION_WEBHOOK_VERIFICATION_TOKEN` is set,
signed events receive `503` because no HMAC key is available. Once it is set,
an unsigned request carrying the same token gets `200` and one carrying a
different token gets `403`. A different token means Notion rotated it; capture
it the same way.

Recurring events include `X-Notion-Signature: sha256=<hex-hmac>`. The route
verifies the exact request bytes with the stored verification token before
parsing. The per-subscription signing token already establishes identity
through signature verification, so the route needs no separate workspace,
subscription, or integration check.

`NOTION_TOKEN` authenticates outbound API calls and is distinct from
`NOTION_WEBHOOK_VERIFICATION_TOKEN`. OAuth authorization, token exchange,
installation storage, refresh or rotation policy, and workspace-specific
client selection remain application concerns.

## Runtime and delivery behavior

Ordinary `@notionhq/client` API calls use the injected Fetch implementation and
execute in workerd with Flue's required `nodejs_compat` configuration. OAuth is
outside this blueprint; validate any additional SDK operations the application
chooses to ship.

Events use the official SDK's per-event webhook payload types, such as
`PageCreatedWebhookPayload`. Switching on `type` narrows to the matching SDK
payload shape. Notion also documents an `agent`
author type that the current SDK type omits, so compare `author.type` as a
string. An authenticated event type the installed SDK does not yet model keeps
its native snake-case fields; handle it from the `default` arm after the
`type` values you care about.

Notion can retry failed deliveries up to eight times with exponential backoff
and does not guarantee ordering. The event `id` is the `requestId`, so a
retried delivery converges on the original submission instead of starting a
second turn. The route does not reorder events or fetch current resource
state. Unhandled events get an empty `200`.

## Test without Notion

Run the project typecheck and `vite build` for the configured target. Create
original synthetic payloads and test:

- the unsigned one-field verification request and secure capture path;
- valid and tampered exact-body HMAC-SHA256 signatures;
- missing or malformed signatures;
- grouped page cases, selected comment cases, retries, and forwarding of
  authenticated event types the installed SDK does not yet model;
- malformed JSON, content type, body limits, and the empty `200` default;
- the exact `/channels/notion/webhook` route;
- one real `Client.pages.retrieve()` call through an injected fake Fetch
  transport in Node and workerd.

The fake transport must fail if a request escapes its expected local URL.
Do not create a live subscription or contact Notion from tests.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
