---
{
  "kind": "channel",
  "version": 1,
  "website": "https://developers.google.com/workspace/chat"
}
---

# Add a Google Chat Channel to Flue

You are an AI coding agent adding authenticated Google Chat interactions,
optional Google Workspace Events, and project-owned outbound messaging to a
Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and which Google Chat event families
the application needs.

Install `jose@^6.2.5`, plus `hono` and `valibot` as direct dependencies if the
project does not already have them. `jose` verifies Google's tokens and signs
the outbound service-account assertion; it is Fetch and Web Crypto based and
runs on Node and Cloudflare Workers. Do not use `google-auth-library` in the
canonical integration: its current package declares Node support and depends
on Node-oriented authentication and HTTP packages. Use the documented
service-account JWT assertion, OAuth token exchange, and Chat REST protocols
through Fetch so the same code runs on Node and Cloudflare Workers.

The channel is a plain Hono sub-app in the project's source. It verifies
Google's signed bearer token, maps verified interactions to messages, and
calls `dispatch()`.

## Create the Fetch client

Create `<source-dir>/lib/google-chat-client.ts`. Keep helpers outside the
`channels/` directory so channel modules stay focused on ingress. Implement
and export a narrow `createGoogleChatClient(...)` and its
`GoogleChatMessageRef` type (`space`, optional `thread`). The client:

- imports the service-account PKCS#8 private key with `jose`;
- signs an `RS256` JWT assertion with the service-account email as `iss`,
  `https://oauth2.googleapis.com/token` as `aud`, a one-hour lifetime, and the
  `https://www.googleapis.com/auth/chat.bot` scope;
- exchanges the assertion using
  `urn:ietf:params:oauth:grant-type:jwt-bearer`;
- caches the access token until shortly before `expires_in`;
- posts messages to
  `https://chat.googleapis.com/v1/<space>/messages`;
- includes the trusted thread name and
  `messageReplyOption=REPLY_MESSAGE_OR_FAIL` for a thread reply;
- binds the space and thread from trusted application code rather than model
  arguments;
- uses an injectable Fetch implementation for local and workerd tests.

Validate OAuth and Chat API response status and shape. Never accept an API
base URL, space name, thread name, private key, or service-account email from a
model.

## Create the channel

Create `<source-dir>/channels/google-chat.ts`. Adapt the imported agent,
dispatched message, and event policy, but keep the verification code intact:

```ts
// flue-blueprint: channel/google-chat@1
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  type CryptoKey,
  decodeProtectedHeader,
  importJWK,
  type JWTPayload,
  jwtVerify,
} from 'jose';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';
import { createGoogleChatClient, type GoogleChatMessageRef } from '../lib/google-chat-client.ts';

export const client = createGoogleChatClient({
  clientEmail: process.env.GOOGLE_CHAT_CLIENT_EMAIL!,
  privateKey: process.env.GOOGLE_CHAT_PRIVATE_KEY!,
});

export const googleChat = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;

// Path: /channels/google-chat/interactions
googleChat.post('/interactions', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const payload = parseJson(new Uint8Array(await c.req.arrayBuffer()));
  if (!isRecord(payload) || typeof payload.type !== 'string' || !payload.type) {
    return c.body(null, 400);
  }
  const audience = requiredEnv('GOOGLE_CHAT_AUDIENCE');
  try {
    await verifyChatAppToken(c.req.header('authorization'), audience);
  } catch (error) {
    return c.body(null, error instanceof SigningKeyDiscoveryError ? 503 : 401);
  }

  switch (payload.type) {
    case 'MESSAGE':
    case 'APP_COMMAND': {
      const ref = conversationFromPayload(payload);
      if (!ref) return c.body(null, 200);
      const messageName = typeof payload.message?.name === 'string' ? payload.message.name : undefined;
      await dispatch(Assistant, {
        id: conversationInstanceId(ref),
        // The message resource name names this delivery.
        ...(messageName === undefined ? {} : { requestId: messageName }),
        // Recorded once when this event creates the instance; ignored after.
        initialData: {
          space: ref.space,
          ...(ref.thread === undefined ? {} : { thread: ref.thread }),
        },
        message: {
          kind: 'signal',
          type: `google-chat.${payload.type}`,
          body: String(payload.message?.argumentText ?? payload.message?.text ?? ''),
          attributes: {
            ...(messageName === undefined ? {} : { messageName }),
            ...(typeof payload.user?.name === 'string' ? { userName: payload.user.name } : {}),
            ...(typeof payload.user?.displayName === 'string'
              ? { userDisplayName: payload.user.displayName }
              : {}),
          },
        },
      });
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

export function postMessage(ref: GoogleChatMessageRef) {
  return defineTool({
    name: 'post_google_chat_message',
    description: 'Post a message to the Google Chat conversation bound to this agent.',
    input: v.object({ text: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const message = await client.postMessage(ref, data.text);
      return JSON.stringify({ message: message.name });
    },
  });
}

interface GoogleChatConversationRef {
  space: string;
  thread?: string;
}

// The space comes from `space.name` (or `message.space.name`); a thread is
// accepted only when its resource name belongs to that exact space.
function conversationFromPayload(
  payload: Record<string, any>,
): GoogleChatConversationRef | undefined {
  const space = payload.space?.name ?? payload.message?.space?.name;
  if (typeof space !== 'string' || !/^spaces\/[^/]+$/.test(space)) return undefined;
  const thread = payload.message?.thread?.name ?? payload.thread?.name;
  if (thread === undefined) return { space };
  const match = typeof thread === 'string' ? /^(spaces\/[^/]+)\/threads\/[^/]+$/.exec(thread) : null;
  if (!match || match[1] !== space) return undefined;
  return { space, thread };
}

function conversationInstanceId(ref: GoogleChatConversationRef): string {
  return ['google-chat', 'v1', encodeURIComponent(ref.space), encodeURIComponent(ref.thread ?? '')].join(
    ':',
  );
}

// Google Chat authenticates each request with a Google-signed RS256 OIDC
// token in `Authorization: Bearer`: issued by accounts.google.com, addressed
// to the app's exact endpoint URL, and identifying chat@system.gserviceaccount.com.
const GOOGLE_CHAT_IDENTITY = 'chat@system.gserviceaccount.com';
const GOOGLE_OIDC_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_OIDC_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const DEFAULT_KEY_CACHE_MS = 60 * 60 * 1000;
const MIN_KEY_CACHE_MS = 60 * 1000;
const MAX_KEY_CACHE_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_KID_REFRESH_COOLDOWN_MS = 60 * 1000;
const MAX_DISCOVERY_BYTES = 1024 * 1024;

// A failure fetching Google's signing keys, as opposed to an invalid token.
class SigningKeyDiscoveryError extends Error {}

interface KeySet {
  expiresAt: number;
  keys: Map<string, CryptoKey>;
}

async function verifyChatAppToken(authorization: string | undefined, audience: string) {
  await verifyGoogleOidcToken(authorization, audience, GOOGLE_CHAT_IDENTITY);
}

const googleOidcKey = createSigningKeyCache(() => fetchJwks(GOOGLE_OIDC_JWKS_URL));

async function verifyGoogleOidcToken(
  authorization: string | undefined,
  audience: string,
  email: string,
): Promise<JWTPayload> {
  const token = bearerToken(authorization);
  const header = decodeProtectedHeader(token);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Invalid Google token header.');
  }
  const key = await googleOidcKey(header.kid);
  if (!key) throw new Error('Unknown Google signing key.');
  const { payload } = await jwtVerify(token, key, {
    algorithms: ['RS256'],
    issuer: GOOGLE_OIDC_ISSUERS,
    audience,
  });
  if (payload.email !== email || payload.email_verified !== true) {
    throw new Error('Unexpected Google token identity.');
  }
  return payload;
}

// Keys are cached in module scope for the response's max-age (at least one
// minute). A token naming an unknown `kid` refetches at most once a minute,
// and concurrent lookups share one fetch.
function createSigningKeyCache(refresh: () => Promise<KeySet>) {
  let cache: KeySet | undefined;
  let pending: Promise<KeySet> | undefined;
  let lastRefreshAt = Number.NEGATIVE_INFINITY;

  return async (kid: string): Promise<CryptoKey | undefined> => {
    const now = Date.now();
    const fresh = cache && cache.expiresAt > now ? cache : undefined;
    const key = fresh?.keys.get(kid);
    if (key) return key;
    if (pending) return (await pending).keys.get(kid);
    if (now - lastRefreshAt < UNKNOWN_KID_REFRESH_COOLDOWN_MS) return undefined;
    pending = refresh();
    try {
      cache = await pending;
      const refreshed = cache.keys.get(kid);
      if (fresh || !refreshed) lastRefreshAt = Date.now();
      return refreshed;
    } catch (error) {
      lastRefreshAt = Date.now();
      throw error;
    } finally {
      pending = undefined;
    }
  };
}

async function fetchJwks(url: string): Promise<KeySet> {
  const { body, expiresAt } = await fetchDiscoveryJson(url);
  if (!isRecord(body) || !Array.isArray(body.keys)) throw new SigningKeyDiscoveryError();
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys) {
    if (
      !isRecord(jwk) ||
      typeof jwk.kid !== 'string' ||
      jwk.kty !== 'RSA' ||
      jwk.alg !== 'RS256' ||
      jwk.use !== 'sig'
    ) {
      continue;
    }
    try {
      const key = await importJWK(jwk, 'RS256');
      if (!(key instanceof Uint8Array)) keys.set(jwk.kid, key);
    } catch {}
  }
  if (keys.size === 0) throw new SigningKeyDiscoveryError();
  return { keys, expiresAt };
}

async function fetchDiscoveryJson(url: string): Promise<{ body: unknown; expiresAt: number }> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch {
    throw new SigningKeyDiscoveryError();
  }
  if (!response.ok) throw new SigningKeyDiscoveryError();
  const contentLength = response.headers.get('content-length');
  if (contentLength && Number(contentLength) > MAX_DISCOVERY_BYTES) {
    throw new SigningKeyDiscoveryError();
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_DISCOVERY_BYTES) throw new SigningKeyDiscoveryError();
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new SigningKeyDiscoveryError();
  }
  const maxAge = /(?:^|,)\s*max-age=(\d+)/i.exec(response.headers.get('cache-control') ?? '')?.[1];
  const seconds = Number(maxAge ?? Number.NaN);
  const ttl = Number.isSafeInteger(seconds)
    ? Math.min(Math.max(MIN_KEY_CACHE_MS, seconds * 1000), MAX_KEY_CACHE_MS)
    : DEFAULT_KEY_CACHE_MS;
  return { body, expiresAt: Date.now() + ttl };
}

function bearerToken(authorization: string | undefined): string {
  if (!authorization?.startsWith('Bearer ')) throw new Error('Missing bearer token.');
  const token = authorization.slice('Bearer '.length);
  if (!token || token.includes(' ')) throw new Error('Invalid bearer token.');
  return token;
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

Google Chat signs a bearer token, not the body, so the route parses the body
first and rejects malformed requests with `400` before checking the token.
Nothing from the body is used until the token verifies. The token must be
`RS256`, name a `kid` from Google's OIDC JWKS, verify with that key, carry the
`https://accounts.google.com` (or `accounts.google.com`) issuer and the exact
`GOOGLE_CHAT_AUDIENCE`, be unexpired, and carry a verified
`chat@system.gserviceaccount.com` email. A missing or invalid token gets
`401`. When Google's signing keys cannot be fetched, the route answers `503`
so the failure reads as an outage instead of a forged request. `bodyLimit`
answers `413` for bodies over 1 MiB, and other content types get `415`.

Signing keys are cached in module scope, so each Node process or Worker
isolate fetches the JWKS once per cache lifetime. A token whose `kid` is not
cached triggers a refetch at most once a minute, which picks up Google's key
rotation without letting forged `kid` values drive discovery traffic.

`payload` preserves Google Chat's native field names and uppercase
discriminants such as `MESSAGE`, `ADDED_TO_SPACE`, `CARD_CLICKED`, and
`APP_COMMAND`. `conversationFromPayload` and `conversationInstanceId` are
application-owned: the space comes from `payload.space.name` or
`payload.message.space.name`, and a thread is accepted only when its resource
name belongs to that exact space. Use `space.spaceType` rather than the
deprecated `space.type` for descriptive metadata.

An empty `200` sends no reply message. Return `c.json(...)` with a Google Chat
message body to answer synchronously. Google Chat requires the endpoint to
respond within 30 seconds; `dispatch()` returns once the message is durably
admitted, before the agent runs, so the route answers well inside that window.
The message resource name is the `requestId`, so a repeated delivery
converges on the original submission.

### Optional surfaces

Add the Workspace Events route only when the application needs every message
in a space rather than only messages addressed to the app. Google Workspace
Events reach it through a Pub/Sub push subscription with authentication
enabled. Pub/Sub signs its own OIDC bearer token for the push audience and
service account you configure, and the body is the standard wrapped push
envelope with the CloudEvent attributes under `message.attributes` and its
JSON data base64-encoded in `message.data`:

```ts
// channels/google-chat.ts
// Path: /channels/google-chat/events
googleChat.post('/events', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const delivery = parseJson(new Uint8Array(await c.req.arrayBuffer()));
  if (!isRecord(delivery)) return c.body(null, 400);
  const subscription = requiredEnv('GOOGLE_CHAT_PUBSUB_SUBSCRIPTION');
  const audience = requiredEnv('GOOGLE_CHAT_PUBSUB_AUDIENCE');
  const serviceAccount = requiredEnv('GOOGLE_CHAT_PUBSUB_SERVICE_ACCOUNT');
  try {
    await verifyGoogleOidcToken(c.req.header('authorization'), audience, serviceAccount);
  } catch (error) {
    return c.body(null, error instanceof SigningKeyDiscoveryError ? 503 : 401);
  }
  if (!isWorkspaceEventDelivery(delivery)) return c.body(null, 400);
  if (delivery.subscription !== subscription) return c.body(null, 403);

  const { attributes, messageId } = delivery.message;
  switch (attributes['ce-type']) {
    case 'google.workspace.chat.message.v1.created': {
      const event = decodeBase64Json(delivery.message.data);
      const message = event?.message;
      // Workspace Events include the app's own messages; skip them.
      if (!isRecord(message) || message.sender?.type === 'BOT') return c.body(null, 200);
      // A message resource name is `spaces/<space>/messages/<message>`.
      const space = /^(spaces\/[^/]+)\/messages\//.exec(String(message.name))?.[1];
      const ref = space && conversationFromPayload({ space: { name: space }, message });
      if (!ref) return c.body(null, 200);
      await dispatch(Assistant, {
        id: conversationInstanceId(ref),
        // Pub/Sub redelivers an unacknowledged push with the same messageId.
        requestId: messageId,
        initialData: {
          space: ref.space,
          ...(ref.thread === undefined ? {} : { thread: ref.thread }),
        },
        message: {
          kind: 'signal',
          type: 'google-chat.message.created',
          body: String(message.text ?? ''),
          attributes: { pubsubMessageId: messageId },
        },
      });
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

interface WorkspaceEventDelivery {
  subscription: string;
  deliveryAttempt?: number;
  message: {
    data: string;
    messageId: string;
    attributes: Record<string, string> & { 'ce-type': string; 'ce-subject': string };
  };
}

// The standard wrapped Pub/Sub push body carrying a Workspace Events CloudEvent.
function isWorkspaceEventDelivery(value: Record<string, any>): value is WorkspaceEventDelivery {
  if (typeof value.subscription !== 'string' || !value.subscription) return false;
  if (
    value.deliveryAttempt !== undefined &&
    !(Number.isSafeInteger(value.deliveryAttempt) && value.deliveryAttempt > 0)
  ) {
    return false;
  }
  const message = value.message;
  if (
    !isRecord(message) ||
    typeof message.data !== 'string' ||
    !message.data ||
    typeof message.messageId !== 'string' ||
    !message.messageId ||
    !isRecord(message.attributes)
  ) {
    return false;
  }
  const attributes = message.attributes;
  const source = nonEmptyString(attributes['ce-source']);
  const subject = nonEmptyString(attributes['ce-subject']);
  const eventType = nonEmptyString(attributes['ce-type']);
  if (
    attributes['ce-specversion'] !== '1.0' ||
    attributes['ce-datacontenttype'] !== 'application/json' ||
    !nonEmptyString(attributes['ce-id']) ||
    !source?.startsWith('//workspaceevents.googleapis.com/subscriptions/') ||
    !subject ||
    !eventType
  ) {
    return false;
  }
  if (eventType.startsWith('google.workspace.events.subscription.v1.')) {
    if (subject !== source) return false;
  } else if (
    !/^\/\/chat\.googleapis\.com\/spaces\/[^/]+$/.test(subject) &&
    !/^\/\/cloudidentity\.googleapis\.com\/users\/[^/]+$/.test(subject)
  ) {
    return false;
  }
  return decodeBase64Json(message.data) !== undefined;
}

function decodeBase64Json(data: string): Record<string, any> | undefined {
  try {
    const parsed = parseJson(Uint8Array.from(atob(data), (character) => character.charCodeAt(0)));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
```

The route checks the push token the same way, then validates the envelope:
CloudEvents `1.0` JSON, a `//workspaceevents.googleapis.com/subscriptions/`
source, a Chat space or Cloud Identity user subject (or the subscription
itself for lifecycle events), and decodable data. An invalid envelope gets
`400`, and a delivery for another subscription gets `403`. Pub/Sub retries
unacknowledged or failed pushes with the same `messageId`, which is the
`requestId`. `deliveryAttempt` is retry metadata, not an identity.

Google Chat also supports the project-number token format, where Google Chat
signs the token itself with the X.509 certificates of
`chat@system.gserviceaccount.com` and addresses it to the numeric Cloud
project. Use it only when the app is configured for that documented mode:
replace `verifyChatAppToken` with this version, add `importX509` to the `jose`
import, and set `GOOGLE_CHAT_AUDIENCE` to the project number:

```ts
// channels/google-chat.ts: replaces verifyChatAppToken.
// Project-number tokens are issued by chat@system.gserviceaccount.com itself,
// addressed to the numeric project, and signed by its X.509 certificates.
const GOOGLE_CHAT_CERTIFICATES_URL =
  'https://www.googleapis.com/service_accounts/v1/metadata/x509/chat%40system.gserviceaccount.com';

const chatCertificateKey = createSigningKeyCache(() =>
  fetchX509Keys(GOOGLE_CHAT_CERTIFICATES_URL),
);

async function verifyChatAppToken(authorization: string | undefined, projectNumber: string) {
  const token = bearerToken(authorization);
  const header = decodeProtectedHeader(token);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Invalid Google Chat token header.');
  }
  const key = await chatCertificateKey(header.kid);
  if (!key) throw new Error('Unknown Google Chat signing key.');
  await jwtVerify(token, key, {
    algorithms: ['RS256'],
    issuer: GOOGLE_CHAT_IDENTITY,
    audience: projectNumber,
  });
}

async function fetchX509Keys(url: string): Promise<KeySet> {
  const { body, expiresAt } = await fetchDiscoveryJson(url);
  if (!isRecord(body)) throw new SigningKeyDiscoveryError();
  const keys = new Map<string, CryptoKey>();
  for (const [kid, certificate] of Object.entries(body)) {
    if (typeof certificate !== 'string') continue;
    try {
      keys.set(kid, await importX509(certificate, 'RS256'));
    } catch {}
  }
  if (keys.size === 0) throw new SigningKeyDiscoveryError();
  return { keys, expiresAt };
}
```

Web Crypto cannot import an X.509 certificate directly; `importX509` extracts
its public key.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { googleChat } from './channels/google-chat.ts';

const app = new Hono();
app.route('/channels/google-chat', googleChat);

export default app;
```

The `// Path:` comments assume the conventional `/channels/google-chat`
mount; a different mount path shifts every provider URL accordingly.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the space and thread resource names, which the agent
reads with `useInitialData()` instead of parsing the instance id. Per-message
facts stay on the signal's `attributes`. The instance id identifies the
destination; it is not an authorization capability.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { postMessage } from '../channels/google-chat.ts';

const initialDataSchema = v.object({
	space: v.string(),
	thread: v.optional(v.string()),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Google Chat channel dispatch.');
	useTool(postMessage(data));
	return 'Reply concisely in the bound Google Chat conversation.';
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

## Credentials and verification

Set the Google Chat app connection to **HTTP endpoint URL** and configure the
channel's mount path in `app.ts` plus the route suffix. With the conventional
mount:

```txt
https://example.com/channels/google-chat/interactions
```

Set `GOOGLE_CHAT_AUDIENCE` to that exact URL, or to the project number in
project-number mode.

For Workspace Events, create a Google Workspace Events subscription backed by
a Pub/Sub push subscription with authentication enabled. Set the push
endpoint and audience to the exact `/channels/google-chat/events` URL. Set
`GOOGLE_CHAT_PUBSUB_AUDIENCE` to that audience,
`GOOGLE_CHAT_PUBSUB_SERVICE_ACCOUNT` to the push service-account email, and
`GOOGLE_CHAT_PUBSUB_SUBSCRIPTION` to the exact
`projects/<project>/subscriptions/<subscription>` resource. Grant the Google
Chat publishing service account access to the topic as required by Google's
setup documentation. The Pub/Sub acknowledgement deadline is configurable; set
it for the application's admission work.

`GOOGLE_CHAT_CLIENT_EMAIL` and `GOOGLE_CHAT_PRIVATE_KEY` come from the outbound
service account. Follow the project's secret conventions and never invent
values. On Cloudflare, Flue enables `nodejs_compat`, so `process.env` carries
the Worker's secrets. Domain-wide delegation and user impersonation are not
required for ordinary app-authenticated posting; add them only for application
features that explicitly require user authentication.

Run the project typecheck and `vite build` for the configured target. Generate
a local RSA key pair, and stub `fetch` so the Google JWKS URL returns the
public JWK with `kid`, `alg: 'RS256'`, and `use: 'sig'`. Sign OIDC tokens with
`email` and `email_verified: true`. Test a valid token, wrong audience, wrong
issuer, expiry, a bad signature, an unknown `kid`, a missing header, another
token identity, and `503` when key discovery fails. For Workspace Events, test
an invalid envelope, a wrong subscription, and that a redelivered `messageId`
does not start a second turn. Exercise service-account assertion signing,
OAuth exchange construction, thread and space mismatch rejection, and one
outbound message against an injected fake Fetch transport in both Node and
workerd. Make the fake fail on every unexpected URL so no test can contact
Google services.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
