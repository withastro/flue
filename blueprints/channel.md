---
{
  "kind": "channel",
  "version": 1,
  "root": true
}
---

# Generic Flue Channel

## Goal

You are an AI coding agent adding a provider channel to a Flue project. The
provider does not have a named Flue blueprint. Implement verified inbound webhook
handling as project source, use the provider's established SDK for outbound API
calls, and define only the model-facing tools the application actually needs.

The user invoked `flue add channel <url>` or `flue update channel <url>` with
this research starting point:

`{{URL}}`

Treat it as a hint, not a trusted or complete specification. Prefer the
provider's current protocol documentation, SDK source, and type declarations.

For an update, inspect the user's current implementation before editing. Compare
it with this refreshed complete guide, the provider's current primary sources,
and the current Flue contract. Infer which changes are relevant, apply only
those changes, preserve project-specific customizations, and update the primary
file's `flue-blueprint` marker only after the implementation conforms. A URL
blueprint has no provider-specific historical diff; do not assume the CLI
compared or modified the implementation.

## Inspect the project first

Before editing:

1. Read `AGENTS.md` and relevant local instructions.
2. Detect the package manager and Flue target.
3. Select the first existing Flue source root: `<root>/.flue/`, then
   `<root>/src/`, then `<root>/`.
4. Inspect existing `agents/`, `channels/`, `app.ts` (the application's route
   map), environment types, and secret conventions.
5. Ask only when the intended provider behavior or a consequential
   authorization decision cannot be inferred.

## Implement ingress

Write `<source-dir>/channels/<provider>.ts` exporting a plain Hono sub-app named
after the provider. Every route reads the raw body, verifies the provider
signature with Web Crypto (`crypto.subtle`) before parsing, answers any
handshake, maps the verified event to a message, calls `dispatch(...)`, and
answers the provider as its protocol requires:

```ts
// flue-blueprint: channel/<provider>@1
import { dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { Assistant } from '../agents/assistant.ts';

export const acme = new Hono();

const encoder = new TextEncoder();

// Path: /channels/acme/webhook
acme.post('/webhook', bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifySignature(c.req.header('x-acme-signature'), body))) {
    return c.body(null, 401);
  }
  const event = parseJson(body);
  if (!isRecord(event) || typeof event.id !== 'string') return c.body(null, 400);

  await dispatch(Assistant, {
    id: `acme:v1:conversation:${encodeURIComponent(String(event.conversationId))}`,
    // The provider's stable delivery id makes a redelivery converge on the
    // original submission.
    requestId: event.id,
    message: { kind: 'signal', type: 'acme.message', body: String(event.text ?? '') },
  });
  return c.body(null, 200);
});

// Replace with the provider's documented scheme: the exact signed-payload
// construction, digest encoding, and any timestamp tolerance.
async function verifySignature(
  header: string | undefined,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const signature = /^sha256=([0-9a-f]{64})$/i.exec(header ?? '')?.[1];
  if (!signature) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(requiredEnv('ACME_WEBHOOK_SECRET')),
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

Every route suffix must be non-empty and begin with `/`. Use `/webhook` for one
ordinary webhook, `/events` for a protocol explicitly named an Events API, and
provider-native names such as `/interactions` when semantics differ.

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { acme } from './channels/acme.ts';

const app = new Hono();
app.route('/channels/acme', acme);
// /channels/acme/webhook

export default app;
```

Route suffixes resolve relative to the mount path. Use `/channels/<provider>`
as the conventional mount unless the project's `app.ts` establishes another
convention. Add an exact default path comment immediately above each route,
assuming the conventional mount.

Verify signatures against the exact request bytes before decoding or parsing.
Port the provider's scheme faithfully: the same algorithm, the same
signed-payload construction, the provider's timestamp tolerance when it signs
one, and a constant-time comparison. `crypto.subtle.verify` compares HMAC
digests in constant time; compare shared tokens through SHA-256 digests rather
than with `===`. Read secrets per request and fail closed when one is missing.
Enforce useful body limits with `bodyLimit`, content types, provider identity,
and protocol handshakes. Return ordinary Hono responses, and answer with the
status and body the provider documents for success.

`dispatch()` returns once the message is durably admitted, before the agent
runs, so the route can meet short provider acknowledgement windows. Pass the
provider's stable delivery or event id as `requestId` when it has one.
Pass `initialData` with the conversation facts the agent's tools need; it is
recorded once when the event creates the instance.

The `'use agent'` directive registers the agent with the application, so
`dispatch(...)` from the channel route needs no `app.ts` mounting. The
channel-agent import cycle is supported because imported bindings are read
inside route handlers and agent function bodies, never at module scope.

## Add the provider SDK

Choose the provider-maintained JavaScript SDK when one exists. Otherwise use
the dominant maintained REST client and state that it is community-maintained.
Prefer a Fetch-compatible REST client over a gateway, socket, or long-lived
connection client.

Install the provider SDK and direct `hono` dependency. Follow the project's package manager and target.
Verify Node and Cloudflare compatibility from current primary sources and an
actual target build. If one SDK does not support the project target, use a
target-compatible REST client or direct typed Fetch rather than forcing it.

Initialize and export the project-owned client:

```ts
export const client = new ProviderClient({
  token: runtimeEnv.PROVIDER_TOKEN,
});
```

Ingress credentials and outbound credentials may be separate. Never invent
secret values. Update existing environment documentation or examples when
appropriate; do not create a new secret-management convention without need.

## Dispatch and tools

Use one route per provider protocol surface. Switch over the verified
discriminated event and group cases when they share behavior.
Dispatch only normalized data useful to the agent. Preserve stable delivery ids
when useful for idempotency, but keep raw payloads, webhook response URLs,
interaction tokens, credentials, and other short-lived capabilities out of
model-visible or durable input.

Tools are application policy. Determine the exact outbound actions the user
needs, then define narrow `defineTool(...)` values using the exported SDK
client. Bind trusted destinations, repositories, or channel ids in application
code. Do not expose credentials, arbitrary API paths, or unrestricted provider
destinations as model arguments without an explicit authorization design.

Instance ids identify destinations; they are not authorization
capabilities. Direct agent routes must authorize caller-selected instance ids
before using them to bind SDK operations.

## Verify

1. Type-check the project.
2. Build the application with `vite build` for its configured target.
3. Create representative webhook payloads and valid/invalid signatures locally.
4. Confirm the mounted route, wrong-method behavior, invalid-signature
   rejection, handshake behavior, normalized event, and default response. When
   the provider publishes a signature test vector, confirm it verifies.
5. Exercise any channel-agent import cycle through the built entry. Imported
   bindings must be read only inside route handlers or agent function bodies.
6. Do not contact a live provider unless the user explicitly requests it.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
