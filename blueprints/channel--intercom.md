---
{
  "kind": "channel",
  "version": 1,
  "website": "https://developers.intercom.com"
}
---

# Add an Intercom Channel to Flue

You are an AI coding agent adding verified Intercom webhook ingress and
application-owned Intercom API behavior to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and deployment target, and
select the first existing source root: `<root>/.flue/`, then `<root>/src/`,
then `<root>/`. Inspect existing agents, `app.ts` (the application's route
map), environment types, secret conventions, Intercom installation storage,
region selection, and the webhook topics the application needs.

Install the official `intercom-client@^7.0.3` with the project's package
manager. Install `hono` and `valibot` as direct dependencies if the project
does not already have them.

The channel is a plain Hono sub-app in the project's source. It answers
Intercom's endpoint check, verifies the exact request body with Web Crypto,
and calls `dispatch()`. The project also owns app installation, OAuth,
permissions, workspace token lookup, webhook subscriptions, persistence, inbox
policy, and every outbound tool.

## Create the client

Create a small project-owned client factory, for example
`<source-dir>/intercom-client.ts`. Adapt environment access to the target:

```ts
import { IntercomClient, IntercomEnvironment } from 'intercom-client';

export type IntercomRegion = 'us' | 'eu' | 'au';

export interface IntercomClientOptions {
  region?: IntercomRegion;
  fetch?: typeof globalThis.fetch;
  maxRetries?: number;
}

export function createIntercomClient(
  token: string,
  options: IntercomClientOptions = {},
): IntercomClient {
  if (!token) throw new TypeError('Intercom access token must be non-empty.');
  return new IntercomClient({
    token,
    version: '2.14',
    environment: environmentForRegion(options.region ?? 'us'),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.maxRetries === undefined
      ? {}
      : { maxRetries: options.maxRetries }),
  });
}

function environmentForRegion(
  region: IntercomRegion,
): (typeof IntercomEnvironment)[keyof typeof IntercomEnvironment] {
  switch (region) {
    case 'us':
      return IntercomEnvironment.UsProduction;
    case 'eu':
      return IntercomEnvironment.EuProduction;
    case 'au':
      return IntercomEnvironment.AuProduction;
  }
}
```

Pin the client to API version `2.14`. The official SDK's generated request and
response types currently target that version even though newer webhook topic
documentation exists. Do not force a newer raw version header onto this client.
Choose the US, EU, or AU environment in trusted application configuration.

## Create the channel

Create `<source-dir>/channels/intercom.ts`. Adapt the imported agent,
conversation parser, dispatched message, and tool to the application, but keep
the verification code intact:

```ts
// flue-blueprint: channel/intercom@1
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { Assistant } from '../agents/assistant.ts';
import { createIntercomClient, type IntercomRegion } from '../intercom-client.ts';

const workspaceId = requiredEnv('INTERCOM_WORKSPACE_ID');

export const client = createIntercomClient(
  requiredEnv('INTERCOM_ACCESS_TOKEN'),
  { region: intercomRegion() },
);

export const intercom = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

// Path: /channels/intercom/webhook
// Intercom checks the endpoint with an unsigned HEAD and expects 200. Hono
// answers HEAD requests with the matching GET handler.
intercom.get('/webhook', (c) => c.body(null, 200));

// Path: /channels/intercom/webhook
intercom.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyIntercomSignature(c.req.header('x-hub-signature'), body))) {
    return c.body(null, 401);
  }

  const notification = parseJson(body);
  if (!isNotification(notification)) return c.body(null, 400);

  switch (notification.topic) {
    case 'conversation.user.created':
    case 'conversation.user.replied': {
      const item = notification.data.item;
      const conversationId = isRecord(item) && typeof item.id === 'string' ? item.id : '';
      if (!conversationId) return c.body(null, 200);
      const conversation = { workspaceId: notification.app_id, conversationId };
      await dispatch(Assistant, {
        id: `intercom:v1:workspace:${encodeURIComponent(conversation.workspaceId)}:conversation:${encodeURIComponent(conversation.conversationId)}`,
        // Retried notifications keep their id; pings may carry a null id.
        ...(notification.id === null ? {} : { requestId: notification.id }),
        // Recorded once when this event creates the instance; ignored after.
        initialData: conversation,
        message: {
          kind: 'signal',
          type: `intercom.${notification.topic}`,
          // The conversation item is Intercom's own message payload; it has no
          // single flat text field, so it travels as the body verbatim.
          body: JSON.stringify(item),
          attributes: {
            ...(notification.id === null ? {} : { notificationId: notification.id }),
            createdAt: String(notification.created_at),
            deliveryAttempts: String(notification.delivery_attempts),
          },
        },
      });
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

export function retrieveConversation(ref: { workspaceId: string; conversationId: string }) {
  if (ref.workspaceId !== workspaceId) {
    throw new TypeError('Expected the configured Intercom workspace.');
  }
  return defineTool({
    name: 'retrieve_intercom_conversation',
    description: 'Retrieve the current Intercom conversation bound to this agent.',
    async run() {
      const conversation = await client.conversations.find({
        conversation_id: ref.conversationId,
        display_as: 'plaintext',
      });
      return JSON.stringify(conversation);
    },
  });
}

interface IntercomNotification {
  type: 'notification_event';
  /** Provider topic string, e.g. `conversation.user.replied`. Not a closed union. */
  topic: string;
  /** Workspace identity. */
  app_id: string;
  /** Notification id. Pings may use null. */
  id: string | null;
  created_at: number;
  delivery_attempts: number;
  first_sent_at: number;
  /** The affected resource; its shape varies by topic and API version. */
  data: { item: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

// Checks only the common envelope; the topic's item stays provider-native.
function isNotification(value: unknown): value is IntercomNotification {
  if (!isRecord(value) || value.type !== 'notification_event') return false;
  const isCount = (field: unknown, min: number) =>
    Number.isSafeInteger(field) && (field as number) >= min;
  return (
    isNonEmptyString(value.topic) &&
    isNonEmptyString(value.app_id) &&
    (value.id === null || isNonEmptyString(value.id)) &&
    isCount(value.created_at, 0) &&
    isCount(value.delivery_attempts, 1) &&
    isCount(value.first_sent_at, 0) &&
    isRecord(value.data) &&
    Object.hasOwn(value.data, 'item') &&
    (value.self === undefined || value.self === null || isNonEmptyString(value.self))
  );
}

// Intercom signs the raw body with HMAC-SHA1 using the developer app's client
// secret and sends `sha1=<hex digest>` in X-Hub-Signature.
async function verifyIntercomSignature(
  header: string | undefined,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const signature = /^sha1=([a-fA-F0-9]{40})$/.exec(header ?? '')?.[1];
  if (!signature) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(requiredEnv('INTERCOM_CLIENT_SECRET')),
    { name: 'HMAC', hash: 'SHA-1' },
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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function intercomRegion(): IntercomRegion {
  const value = process.env.INTERCOM_REGION || 'us';
  if (value === 'us' || value === 'eu' || value === 'au') return value;
  throw new Error('INTERCOM_REGION must be us, eu, or au.');
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}
```

The route verifies the exact request bytes before UTF-8 decoding or JSON
parsing. Keep the order: read the raw body, verify, then parse. Intercom
supplies no signed timestamp, so there is no replay window to enforce.
`bodyLimit` answers `413` for bodies over 1 MiB, and other content types get
`415`.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the workspace and conversation identifiers the tool
needs, which the agent reads with `useInitialData()` instead of parsing the
instance id. Per-message facts stay on the signal's `attributes`. The instance
id identifies the conversation; it is not an authorization capability.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { intercom } from './channels/intercom.ts';

const app = new Hono();
app.route('/channels/intercom', intercom);

export default app;
```

The `// Path:` comments assume the conventional `/channels/intercom` mount; a
different mount path shifts the provider URL accordingly.

`INTERCOM_CLIENT_SECRET` verifies the exact inbound body.
`INTERCOM_ACCESS_TOKEN` authenticates project-owned REST API calls. They are
separate credentials. The HMAC-verified body already carries `app_id`, so the
route does not re-check workspace identity; an app that serves multiple
workspaces filters on `notification.app_id` itself or routes on
application-owned installation state.

The route reads Intercom's own notification object, with its native field
names and nesting: `topic`, `app_id`, `id`, `created_at`, `delivery_attempts`,
`first_sent_at`, and the affected resource under `data.item`. Topic item
schemas are broad and API-versioned, so validate the fields used by each
selected topic. Verified `ping`, currently known topics, and future topics all
pass the envelope check as open strings and fall through to the `default`
acknowledgement.

## Wire the agent

Bind the verified workspace and conversation selected by trusted code:

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { retrieveConversation } from '../channels/intercom.ts';

const initialDataSchema = v.object({
	workspaceId: v.string(),
	conversationId: v.string(),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Intercom channel dispatch.');
	useTool(retrieveConversation(data));
	return 'Help with the inbound Intercom conversation. Retrieve the current conversation when more context is needed.';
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

The tool accepts no workspace, token, host, or conversation id from the model.
The instance id is an identifier, not an authorization capability; apply the
project's normal access policy to direct agent routes. The channel-agent import
cycle is supported because imported bindings are read only inside route
handlers and agent function bodies.

## Configure the endpoint

Configure this complete HTTPS URL in Intercom's Developer Hub: the channel's
mount path in `app.ts` plus the route suffix, with the conventional mount:

```txt
https://example.com/channels/intercom/webhook
```

A different mount path changes the URL accordingly. Intercom first sends an
unsigned `HEAD` request and expects `200`. Signed notifications then arrive by
`POST` with:

```txt
X-Hub-Signature: sha1=<40 hexadecimal characters>
```

Intercom computes HMAC-SHA1 over the exact request body with the developer app
client secret.

The notification carries `id`, `created_at`, `delivery_attempts`, and
`first_sent_at`. Pings may have a null `id`. Deliveries can be duplicated or
arrive out of order. A non-null `id` is the `requestId`, so a duplicate
or retried notification converges on the original submission instead of
starting a second turn.

Intercom acknowledges on any `2xx`, but `410` disables the subscription and
`429` throttles it, so answer `200` unless redelivery, throttling, or
subscription disablement is intentional. A thrown error surfaces to the Hono
error handler as `500`.

Intercom expects a `2xx` within about five seconds and otherwise retries the
notification once after one minute. `dispatch()` returns once the message is
durably admitted, before the agent runs, so the route answers well inside
that window. Do not block the route on slow operations.

## Test without Intercom

Run the project typecheck, `vite build` for the configured target, and actual
workerd tests. Flue projects already enable `nodejs_compat`; execute both
ingress and the official client in that configuration rather than treating
bundling as
runtime proof.

Use an original synthetic notification and a local test secret. Serialize the
body once, then sign those unchanged bytes:

```ts
async function intercomSignature(secret: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(body)),
  );
  const hex = Array.from(digest, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `sha1=${hex}`;
}
```

Cover:

- `HEAD /channels/intercom/webhook` returning an empty `200`;
- a valid signed notification and rejection after changing one body byte;
- missing, malformed, and invalid signatures;
- `ping`, selected conversation topics, and an original future topic;
- malformed JSON, media type, declared and streamed body limits;
- the empty `200` acknowledgement and a duplicate notification id that does
  not start a second turn;
- a thrown route error surfacing as `500`.

Test the real exported client with an injected fail-closed Fetch transport in
both Node and workerd:

```ts
const fakeFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  if (
    request.url !==
    'https://api.intercom.io/conversations/conversation-test?display_as=plaintext'
  ) {
    throw new Error(`Unexpected network destination: ${request.url}`);
  }
  if (request.method !== 'GET') throw new Error('Unexpected method.');
  if (request.headers.get('authorization') !== 'Bearer local-test-token') {
    throw new Error('Unexpected authorization.');
  }
  if (request.headers.get('intercom-version') !== '2.14') {
    throw new Error('Unexpected API version.');
  }
  return Response.json({
    type: 'conversation',
    id: 'conversation-test',
    title: 'Synthetic support request',
  });
};

const testClient = createIntercomClient('local-test-token', {
  fetch: fakeFetch,
  maxRetries: 0,
});
```

Stub any unconfigured global network path to throw and assert that the injected
transport is called exactly once. Use `nodejs_compat` for workerd execution and
confirm the official client identifies that runtime correctly.

Never register or modify a live webhook, install an app, perform OAuth, request
a real token, or contact an Intercom API during implementation or testing.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
