---
{
  "kind": "channel",
  "version": 1,
  "website": "https://www.microsoft.com/microsoft-teams"
}
---

# Add a Microsoft Teams Channel to Flue

You are an AI coding agent adding authenticated Microsoft Teams Bot Connector
activities and project-owned outbound messaging to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and the activity families the
application needs.

Do not install `@microsoft/agents-hosting` or `@microsoft/teams.apps` as the
canonical client: their current packages declare Node runtimes and depend on
Node-oriented MSAL, JWT, HTTP, or Express infrastructure. Use the documented
Bot Connector authentication, OAuth client-credentials, and Bot Connector REST
protocols through Fetch so the integration works on Node and Cloudflare
Workers.

Install `jose@^6.2.5`, plus `hono` and `valibot` as direct dependencies if the
project does not already have them, and `botframework-schema` as a development
dependency for the `Activity` type. `jose` verifies the Bot Connector JWT; it is
Fetch and Web Crypto based and runs on Node and Cloudflare Workers.

The channel is a plain Hono sub-app in the project's source. It verifies the
Bot Connector JWT with `jose`, checks the activity against the verified
token and the configured tenant, and calls `dispatch()`. No Flue channel
package is involved.

## Create the Fetch client

Create `<source-dir>/lib/teams-client.ts`. Keep helpers outside the
`channels/` directory so channel modules stay focused on ingress. Implement
and export a narrow `createTeamsClient(...)` and its `TeamsMessageRef` type
(`serviceUrl`, `conversationId`, `botId`, optional `threadId`). The client:

- exchanges `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, and `TEAMS_TENANT_ID` at
  `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token`;
- requests `https://api.botframework.com/.default` with
  `grant_type=client_credentials`;
- caches the access token until shortly before `expires_in`;
- posts message activities beneath the verified destination's
  `<serviceUrl>/v3/conversations/<conversationId>/activities`;
- appends `/<threadId>` for a channel-thread reply;
- binds `conversationId`, `threadId`, `botId`, and `serviceUrl` from trusted
  application code rather than model arguments;
- uses an injectable Fetch implementation for local and workerd tests.

Validate OAuth and Connector response status and shape. Never contact a service
URL supplied directly by a model or unauthenticated caller.

## Create the channel

Create `<source-dir>/channels/teams.ts`. Adapt the imported agent, dispatched
message, and activity policy, but keep the verification code intact:

```ts
// flue-blueprint: channel/teams@1
import { defineTool, dispatch } from '@flue/runtime';
import type { Activity } from 'botframework-schema';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { type CryptoKey, decodeProtectedHeader, importJWK, jwtVerify } from 'jose';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';
import { createTeamsClient, type TeamsMessageRef } from '../lib/teams-client.ts';

export const client = createTeamsClient({
  appId: process.env.TEAMS_APP_ID!,
  tenantId: process.env.TEAMS_TENANT_ID!,
  appPassword: process.env.TEAMS_APP_PASSWORD!,
});

export const teams = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;

// Path: /channels/teams/activities
teams.post('/activities', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const tenantId = requiredEnv('TEAMS_TENANT_ID');

  let token: VerifiedBotConnectorToken | undefined;
  try {
    token = await verifyBotConnectorToken(c.req.header('authorization'));
  } catch (error) {
    if (error instanceof BotConnectorDiscoveryError) return c.body(null, 503);
    throw error;
  }
  if (!token) return c.body(null, 401);

  const raw = parseJson(new Uint8Array(await c.req.arrayBuffer()));
  if (!isRecord(raw)) return c.body(null, 400);
  // The token's endorsements and serviceurl claim bind the activity to the
  // Teams channel and to the service URL replies are sent to.
  if (raw.channelId !== 'msteams') return c.body(null, 403);
  if (!token.endorsements.includes('msteams')) return c.body(null, 401);
  if (raw.serviceUrl !== token.serviceUrl) return c.body(null, 401);
  const tenantIds = activityTenantIds(raw);
  if (!tenantIds || tenantIds.length === 0) return c.body(null, 400);
  if (tenantIds.some((id) => id !== tenantId)) return c.body(null, 403);
  const destination = destinationFromActivity(raw, tenantId);
  if (!destination) return c.body(null, 400);
  const activity = raw as unknown as Activity;

  switch (activity.type) {
    case 'message': {
      if (!activity.text) return c.body(null, 200);
      await dispatch(Assistant, {
        id: destinationInstanceId(destination),
        // The activity id names this delivery within the conversation.
        ...(activity.id ? { requestId: activity.id } : {}),
        // Recorded once when this event creates the instance; ignored after.
        initialData: {
          serviceUrl: destination.serviceUrl,
          conversationId: destination.conversationId,
          botId: destination.botId,
          ...(destination.threadId === undefined ? {} : { threadId: destination.threadId }),
          ...(activity.conversation.name === undefined
            ? {}
            : { conversationName: activity.conversation.name }),
        },
        message: {
          kind: 'signal',
          type: 'teams.message',
          body: activity.text,
          attributes: {
            ...(activity.id === undefined ? {} : { activityId: activity.id }),
            senderId: activity.from.id,
            senderName: activity.from.name,
          },
        },
      });
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

export function postMessage(ref: TeamsMessageRef) {
  return defineTool({
    name: 'post_teams_message',
    description: 'Post a message to the Microsoft Teams conversation bound to this agent.',
    input: v.object({ text: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const result = await client.postMessage(ref, data.text);
      return JSON.stringify({ activityId: result.id });
    },
  });
}

interface TeamsConversationRef {
  tenantId: string;
  serviceUrl: string;
  conversationId: string;
  scope: 'personal' | 'groupChat' | 'channel' | 'unknown';
  botId: string;
  threadId?: string;
  teamId?: string;
  channelId?: string;
}

// The routing identity of a verified activity. A channel message threads
// under its root post: `replyToId` for a reply, the activity id for a new post.
function destinationFromActivity(
  raw: Record<string, unknown>,
  tenantId: string,
): TeamsConversationRef | undefined {
  const serviceUrl = readString(raw, 'serviceUrl');
  const conversation = readRecord(raw, 'conversation');
  const conversationId = conversation && readString(conversation, 'id');
  const recipient = readRecord(raw, 'recipient');
  const botId = recipient && readString(recipient, 'id');
  if (!serviceUrl || !conversation || !conversationId || !botId) return undefined;
  if (!isHttpsServiceUrl(serviceUrl)) return undefined;

  const channelData = readRecord(raw, 'channelData');
  const teamId = readNestedId(channelData, 'team');
  const channelId = readNestedId(channelData, 'channel');
  const conversationType = conversation.conversationType;
  const scope: TeamsConversationRef['scope'] =
    conversationType === 'personal'
      ? 'personal'
      : conversationType === 'groupChat'
        ? 'groupChat'
        : conversationType === 'channel' || teamId || channelId
          ? 'channel'
          : 'unknown';
  const threadId =
    scope === 'channel' ? (readString(raw, 'replyToId') ?? readString(raw, 'id')) : undefined;
  return {
    tenantId,
    serviceUrl,
    conversationId,
    scope,
    botId,
    ...(threadId === undefined ? {} : { threadId }),
    ...(teamId === undefined ? {} : { teamId }),
    ...(channelId === undefined ? {} : { channelId }),
  };
}

function destinationInstanceId(ref: TeamsConversationRef): string {
  return [
    'teams',
    'v1',
    encodeURIComponent(ref.tenantId),
    ref.scope,
    encodeURIComponent(ref.serviceUrl),
    encodeURIComponent(ref.conversationId),
    encodeURIComponent(ref.botId),
    encodeURIComponent(ref.threadId ?? ''),
    encodeURIComponent(ref.teamId ?? ''),
    encodeURIComponent(ref.channelId ?? ''),
  ].join(':');
}

// Every tenant id the activity declares, or undefined when one is malformed.
function activityTenantIds(raw: Record<string, unknown>): string[] | undefined {
  const conversation = readRecord(raw, 'conversation');
  const channelTenant = readRecord(readRecord(raw, 'channelData'), 'tenant');
  const values: string[] = [];
  for (const value of [conversation?.tenantId, channelTenant?.id]) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length === 0) return undefined;
    values.push(value);
  }
  return values;
}

function isHttpsServiceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
}

// Bot Connector request authentication: an RS256 JWT in
// `Authorization: Bearer`, signed by a key published through Bot Framework
// OpenID metadata. Sovereign clouds publish their own metadata URL and issuer.
const OPENID_METADATA_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
const TOKEN_ISSUER = 'https://api.botframework.com';
const CLOCK_SKEW_SECONDS = 5 * 60;
const DEFAULT_KEY_CACHE_MS = 60 * 60 * 1000;
const MIN_KEY_CACHE_MS = 60 * 1000;
const MAX_KEY_CACHE_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_KID_REFRESH_COOLDOWN_MS = 30 * 1000;
const MAX_DISCOVERY_BYTES = 4 * 1024 * 1024;

class BotConnectorDiscoveryError extends Error {}

interface VerifiedBotConnectorToken {
  serviceUrl: string;
  endorsements: readonly string[];
}

interface SigningKey {
  key: CryptoKey;
  endorsements: readonly string[];
}

interface KeySet {
  expiresAt: number;
  keys: ReadonlyMap<string, SigningKey>;
}

// Signing keys are cached per isolate or process for the discovery
// documents' max-age (at least one minute). A token naming an unknown `kid`
// refetches once, at most every 30 seconds, so a key rotation is picked up
// without letting forged tokens drive discovery traffic.
let keySet: KeySet | undefined;
let pendingKeySet: Promise<KeySet> | undefined;
let lastUnknownKidRefreshAt = Number.NEGATIVE_INFINITY;

async function verifyBotConnectorToken(
  authorization: string | undefined,
): Promise<VerifiedBotConnectorToken | undefined> {
  const appId = requiredEnv('TEAMS_APP_ID');
  const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
    authorization ?? '',
  )?.[1];
  if (!token) return undefined;
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    return undefined;
  }
  if (
    header.alg !== 'RS256' ||
    typeof header.kid !== 'string' ||
    header.kid.length === 0 ||
    header.crit !== undefined
  ) {
    return undefined;
  }

  const signingKey =
    (await findSigningKey(header.kid, false)) ?? (await findSigningKey(header.kid, true));
  if (!signingKey) return undefined;

  try {
    const { payload } = await jwtVerify(token, signingKey.key, {
      algorithms: ['RS256'],
      issuer: TOKEN_ISSUER,
      audience: appId,
      clockTolerance: CLOCK_SKEW_SECONDS,
      requiredClaims: ['exp'],
    });
    if (typeof payload.serviceurl !== 'string' || payload.serviceurl.length === 0) {
      return undefined;
    }
    return { serviceUrl: payload.serviceurl, endorsements: signingKey.endorsements };
  } catch {
    return undefined;
  }
}

async function findSigningKey(kid: string, forceRefresh: boolean) {
  const keys = await loadKeySet(forceRefresh);
  return keys.keys.get(kid);
}

async function loadKeySet(forceRefresh: boolean): Promise<KeySet> {
  const now = Date.now();
  if (!forceRefresh && keySet && keySet.expiresAt > now) return keySet;
  if (forceRefresh && keySet && now - lastUnknownKidRefreshAt < UNKNOWN_KID_REFRESH_COOLDOWN_MS) {
    return keySet;
  }
  if (pendingKeySet) return pendingKeySet;
  pendingKeySet = fetchKeySet();
  try {
    keySet = await pendingKeySet;
    if (forceRefresh) lastUnknownKidRefreshAt = Date.now();
    return keySet;
  } catch (error) {
    // A failed refresh arms the cooldown too, so an outage does not turn
    // every unknown-kid token into another upstream fetch.
    lastUnknownKidRefreshAt = Date.now();
    throw error;
  } finally {
    pendingKeySet = undefined;
  }
}

async function fetchKeySet(): Promise<KeySet> {
  try {
    const metadataResponse = await fetch(OPENID_METADATA_URL, {
      headers: { accept: 'application/json' },
    });
    if (!metadataResponse.ok) throw new BotConnectorDiscoveryError();
    const metadata = await readDiscoveryJson(metadataResponse);
    if (metadata.issuer !== TOKEN_ISSUER || typeof metadata.jwks_uri !== 'string') {
      throw new BotConnectorDiscoveryError();
    }
    const jwksUrl = new URL(metadata.jwks_uri);
    if (jwksUrl.protocol !== 'https:' || jwksUrl.username || jwksUrl.password || jwksUrl.hash) {
      throw new BotConnectorDiscoveryError();
    }
    const keyResponse = await fetch(jwksUrl, { headers: { accept: 'application/json' } });
    if (!keyResponse.ok) throw new BotConnectorDiscoveryError();
    const jwks = await readDiscoveryJson(keyResponse);
    if (!Array.isArray(jwks.keys)) throw new BotConnectorDiscoveryError();
    const keys = new Map<string, SigningKey>();
    for (const jwk of jwks.keys) {
      // Bot Framework signing keys carry the channels they are endorsed for.
      if (
        !isRecord(jwk) ||
        typeof jwk.kid !== 'string' ||
        jwk.kid.length === 0 ||
        jwk.kty !== 'RSA' ||
        typeof jwk.n !== 'string' ||
        typeof jwk.e !== 'string' ||
        !Array.isArray(jwk.endorsements) ||
        !jwk.endorsements.every((endorsement: unknown) => typeof endorsement === 'string')
      ) {
        continue;
      }
      try {
        const key = await importJWK({ kty: 'RSA', n: jwk.n, e: jwk.e }, 'RS256');
        if (!(key instanceof Uint8Array)) {
          keys.set(jwk.kid, { key, endorsements: jwk.endorsements });
        }
      } catch {}
    }
    if (keys.size === 0) throw new BotConnectorDiscoveryError();
    const ttl = Math.min(
      cacheTtl(metadataResponse.headers.get('cache-control')),
      cacheTtl(keyResponse.headers.get('cache-control')),
    );
    return { keys, expiresAt: Date.now() + ttl };
  } catch (error) {
    if (error instanceof BotConnectorDiscoveryError) throw error;
    throw new BotConnectorDiscoveryError();
  }
}

async function readDiscoveryJson(response: Response): Promise<Record<string, any>> {
  const contentLength = response.headers.get('content-length');
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_DISCOVERY_BYTES)
  ) {
    throw new BotConnectorDiscoveryError();
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_DISCOVERY_BYTES) throw new BotConnectorDiscoveryError();
  const value = parseJson(bytes);
  if (!isRecord(value)) throw new BotConnectorDiscoveryError();
  return value;
}

function cacheTtl(cacheControl: string | null): number {
  const seconds = Number(/(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl ?? '')?.[1] ?? Number.NaN);
  if (!Number.isSafeInteger(seconds)) return DEFAULT_KEY_CACHE_MS;
  return Math.min(Math.max(MIN_KEY_CACHE_MS, seconds * 1000), MAX_KEY_CACHE_MS);
}

function readRecord(
  record: Record<string, unknown> | undefined,
  field: string,
): Record<string, unknown> | undefined {
  const value = record?.[field];
  return isRecord(value) ? value : undefined;
}

function readString(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readNestedId(record: Record<string, unknown> | undefined, field: string) {
  const nested = readRecord(record, field);
  return nested && readString(nested, 'id');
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

The route authenticates the request before reading the body. Keep the order:
check the bearer token, read and parse the activity, then check the activity
against the token. Bot Connector signs a JWT rather than the body, so the
token's `serviceurl` claim and the signing key's endorsements are what bind
the activity to the sender:

- The token must be `RS256`, name a `kid` from the Bot Framework OpenID
  metadata's JWKS, verify with that key, carry the `https://api.botframework.com`
  issuer and the `TEAMS_APP_ID` audience, and be unexpired. `exp` and `nbf`
  allow five minutes of clock skew.
- The signing key must be endorsed for `msteams`, and the activity's
  `channelId` must be `msteams`.
- The activity's `serviceUrl` must equal the token's `serviceurl` claim. That
  URL is where replies go, so an activity cannot redirect them.
- Every tenant id the activity declares (`conversation.tenantId`,
  `channelData.tenant.id`) must equal `TEAMS_TENANT_ID`, and at least one must
  be present.

A missing or invalid token gets `401`, a wrong channel or tenant gets `403`,
and a body that is not a JSON activity with an HTTPS `serviceUrl`, a
`conversation.id`, and a `recipient.id` gets `400`. When the OpenID metadata
or JWKS cannot be fetched, the route answers `503`, so the failure reads as an
outage instead of a forged request. `bodyLimit` answers `413` for bodies over
1 MiB, and other content types get `415`.

Signing keys are cached in module scope, so each Node process or Worker
isolate fetches discovery once per cache lifetime. A token whose `kid` is not
cached triggers one refetch, which picks up a key rotation, and the cooldown
keeps forged `kid` values from driving discovery traffic. The route fetches
the JWKS itself rather than using `jose`'s remote key set, because it reads
each key's `endorsements`; `jose` then verifies the token against the key the
`kid` names.

`destinationFromActivity` and `destinationInstanceId` are application-owned.
The destination derives from Bot Framework's native `serviceUrl`,
`conversation`, `recipient`, `replyToId`, and `channelData` fields; a channel
message threads under its root post. Payloads keep Bot Framework's field names,
typed by `botframework-schema`. Switch on `activity.type` (`message`,
`conversationUpdate`, `invoke`, `messageReaction`, and other Bot Framework
types). Every verified activity gets an empty `200` unless the application
answers it; an `invoke` activity that expects an invoke response body returns
it with `c.json(...)`.

`dispatch()` returns once the message is durably admitted, before the agent
runs. The activity `id` names the delivery within its conversation, so a
redelivered activity converges on the original submission.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { teams } from './channels/teams.ts';

const app = new Hono();
app.route('/channels/teams', teams);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/teams` mount; a
different mount path shifts the provider URL accordingly.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the destination facts the outbound tool needs to reach
the conversation, which the agent reads with `useInitialData()` instead of
parsing the instance id, plus small instance-constant context like the
conversation's display name. Per-message facts stay on the signal's
`attributes`. The instance id identifies the destination; it is not an
authorization capability.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { postMessage } from '../channels/teams.ts';

const initialDataSchema = v.object({
	serviceUrl: v.string(),
	conversationId: v.string(),
	botId: v.string(),
	threadId: v.optional(v.string()),
	conversationName: v.optional(v.string()),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Microsoft Teams channel dispatch.');
	useTool(postMessage(data));
	const conversationName = data.conversationName ? ` "${data.conversationName}"` : '';
	return `Reply concisely in the bound Microsoft Teams conversation${conversationName}.`;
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

`TEAMS_APP_ID` is the Bot Connector JWT audience.
`TEAMS_TENANT_ID` constrains activity tenant identity.
`TEAMS_APP_PASSWORD` authenticates outbound OAuth client credentials. Follow
the project's secret conventions and never invent values. On Cloudflare, Flue
enables `nodejs_compat`, so `process.env` carries the Worker's secrets.

`OPENID_METADATA_URL` and `TOKEN_ISSUER` are Microsoft's public-cloud values.
For a supported sovereign cloud, replace them with its documented metadata URL
and issuer and configure the matching OAuth authority in the project-owned
client.

Set the Azure Bot messaging endpoint to the channel's mount path in `app.ts`
plus the route suffix. With the conventional mount:

```txt
https://example.com/channels/teams/activities
```

Bots receive channel messages when mentioned by default. Add the appropriate
Teams resource-specific consent permissions only when the application needs all
channel or group-chat messages.

Run the project typecheck and `vite build` for the configured target. Generate
a local RSA key pair, and stub `fetch` so the OpenID metadata URL returns
`{ issuer, jwks_uri }` and the JWKS URL returns the public JWK with
`kid` and `endorsements: ['msteams']`. Sign Bot Connector JWTs with a
`serviceurl` claim. Test a valid token, wrong audience, wrong issuer, expiry
inside and beyond the five-minute skew, a bad signature, an unknown `kid`
(including a rotated key that appears on refetch), a missing header, an
unendorsed key, a changed `serviceUrl`, a wrong tenant or `channelId`, and
`503` when discovery fails. Exercise OAuth and one outbound message against an
injected local Fetch transport. Do not contact Microsoft services.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
