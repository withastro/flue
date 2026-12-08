---
{
  "kind": "channel",
  "version": 1,
  "website": "https://linear.app/developers"
}
---

# Add a Linear Channel to Flue

You are an AI coding agent adding verified Linear resource and agent-session
webhooks with project-owned outbound Linear API access to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and whether the application needs
ordinary issue comments, Linear agent sessions, or both.

Install `@linear/sdk@^86.0.0`. The channel is a plain Hono sub-app in the
project's source: it verifies Linear's signature with Web Crypto and calls
`dispatch()`. The project owns the official SDK client and every outbound
tool.

The current official SDK is used by Linear's own Cloudflare Workers agent
example with `nodejs_compat`. Flue's Cloudflare target supplies that
compatibility flag. Keep a workerd fake-transport test for every SDK operation
the project relies on.

Install `hono` and `valibot` as direct dependencies if the project does not
already have them.

## Create the channel

Create `<source-dir>/channels/linear.ts`. Adapt the imported agent, dispatched
message, event policy, and tool, but keep the verification code intact:

```ts
// flue-blueprint: channel/linear@1
import { defineTool, dispatch } from '@flue/runtime';
import { LinearClient } from '@linear/sdk';
import type {
  AgentSessionEventWebhookPayload,
  EntityWebhookPayloadWithCommentData,
  LinearWebhookPayload,
} from '@linear/sdk/webhooks';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';

export const client = new LinearClient({
  apiKey: process.env.LINEAR_API_KEY!,
});

export const linear = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const TIMESTAMP_TOLERANCE_MS = 60_000;
const encoder = new TextEncoder();

// Path: /channels/linear/webhook
linear.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyLinearSignature(c.req.header('linear-signature'), body))) {
    return c.body(null, 401);
  }

  const raw = parseJson(body);
  if (!isRecord(raw)) return c.body(null, 400);
  // The signed body carries the delivery time; reject replays outside one minute.
  if (typeof raw.webhookTimestamp !== 'number' || !Number.isFinite(raw.webhookTimestamp)) {
    return c.body(null, 400);
  }
  if (Math.abs(Date.now() - raw.webhookTimestamp) > TIMESTAMP_TOLERANCE_MS) {
    return c.body(null, 401);
  }
  // Optional: pin this endpoint to one organization and one webhook.
  const organizationId = process.env.LINEAR_ORGANIZATION_ID;
  const webhookId = process.env.LINEAR_WEBHOOK_ID;
  if (organizationId && raw.organizationId !== organizationId) return c.body(null, 403);
  if (webhookId && raw.webhookId !== webhookId) return c.body(null, 403);

  const deliveryId = c.req.header('linear-delivery');
  if (!deliveryId || !isUuidV4(deliveryId)) return c.body(null, 400);
  const payload = raw as LinearWebhookPayload;

  if (isCommentEvent(payload)) {
    const comment = payload.data;
    if (payload.action !== 'create' || !comment.issueId) return c.body(null, 200);
    await dispatch(Assistant, {
      id: [
        'linear:v1:organization',
        encodeURIComponent(payload.organizationId),
        'issue',
        encodeURIComponent(comment.issueId),
        'thread',
        encodeURIComponent(comment.parentId ?? ''),
      ].join(':'),
      requestId: deliveryId,
      // Recorded once when this event creates the instance; ignored after.
      initialData: {
        type: 'issue',
        issueId: comment.issueId,
        ...(comment.parentId ? { threadCommentId: comment.parentId } : {}),
        ...(comment.issue?.title ? { issueTitle: comment.issue.title } : {}),
      },
      message: {
        kind: 'signal',
        type: 'linear.comment.created',
        body: comment.body,
        attributes: {
          deliveryId,
          ...(payload.actor ? { actorId: payload.actor.id } : {}),
          ...(payload.actor && 'name' in payload.actor ? { actorName: payload.actor.name } : {}),
        },
      },
    });
    return c.body(null, 200);
  }

  if (isAgentSessionEvent(payload)) {
    await dispatch(Assistant, {
      id: [
        'linear:v1:organization',
        encodeURIComponent(payload.organizationId),
        'agent-session',
        encodeURIComponent(payload.agentSession.id),
      ].join(':'),
      requestId: deliveryId,
      // Recorded once when this event creates the instance; ignored after.
      initialData: {
        type: 'agent-session',
        agentSessionId: payload.agentSession.id,
        ...(payload.agentSession.issue?.title
          ? { issueTitle: payload.agentSession.issue.title }
          : {}),
      },
      message: {
        kind: 'signal',
        type: `linear.agent_session.${payload.action}`,
        body: JSON.stringify({
          promptContext: payload.promptContext,
          activity: payload.agentActivity,
          session: payload.agentSession,
        }),
        attributes: { deliveryId },
      },
    });
  }
  return c.body(null, 200);
});

// Linear's native union has a catch-all member that keeps `type` widened, so a
// literal `type` check alone does not narrow. Combine it with a nested field.
function isCommentEvent(
  payload: LinearWebhookPayload,
): payload is EntityWebhookPayloadWithCommentData {
  return payload.type === 'Comment' && 'body' in payload.data;
}

function isAgentSessionEvent(
  payload: LinearWebhookPayload,
): payload is AgentSessionEventWebhookPayload {
  return payload.type === 'AgentSessionEvent' && 'agentSession' in payload;
}

/** The conversation fields needed to post a message. */
export type LinearMessageRef =
  | { type: 'agent-session'; agentSessionId: string }
  | { type: 'issue'; issueId: string; threadCommentId?: string };

export function postMessage(ref: LinearMessageRef) {
  return defineTool({
    name: 'post_linear_message',
    description: 'Post a message to the Linear conversation bound to this agent.',
    input: v.object({ text: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const { text } = data;
      if (ref.type === 'agent-session') {
        const result = await client.createAgentActivity({
          agentSessionId: ref.agentSessionId,
          content: { type: 'response', body: text },
        });
        return JSON.stringify({ success: result.success });
      }

      const result = await client.createComment({
        issueId: ref.issueId,
        ...(ref.threadCommentId ? { parentId: ref.threadCommentId } : {}),
        body: text,
      });
      return JSON.stringify({
        success: result.success,
        ...(result.commentId === undefined ? {} : { commentId: result.commentId }),
      });
    },
  });
}

// Linear signs the raw body with HMAC-SHA256 and sends the hex digest in
// Linear-Signature.
async function verifyLinearSignature(
  header: string | undefined,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const secret = process.env.LINEAR_WEBHOOK_SECRET;
  if (!secret) throw new Error('LINEAR_WEBHOOK_SECRET is not set.');
  if (!header || !/^[0-9a-fA-F]{64}$/.test(header)) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  // HMAC verify compares the digests in constant time.
  try {
    return await crypto.subtle.verify('HMAC', key, hexToBytes(header), body);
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

function isUuidV4(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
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
order: read the raw body, verify, then parse. Do not put a body parser or JSON
reserialization step in front of the route. `bodyLimit` answers `413` for
bodies over 1 MiB, and other content types get `415`.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { linear } from './channels/linear.ts';

const app = new Hono();
app.route('/channels/linear', linear);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/linear` mount; a
different mount path shifts the provider URL accordingly.

Use `accessToken` instead of `apiKey` when an installed OAuth application owns
the client. Do not implement token storage, refresh, or organization-to-token
resolution unless the project already owns that installation system.

The optional `LINEAR_ORGANIZATION_ID` and `LINEAR_WEBHOOK_ID` pin one endpoint
to a fixed integration; a mismatch gets `403`. Leave them unset only when the
application intentionally accepts every organization or webhook authorized by
the signing secret.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the issue or agent-session fields the tool needs, which
the agent reads with `useInitialData()` instead of parsing the instance id,
plus the issue title when the webhook includes one. Per-message facts stay on
the signal's `attributes`. The instance id identifies the conversation; it is
not an authorization capability.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { postMessage } from '../channels/linear.ts';

const initialDataSchema = v.variant('type', [
	v.object({
		type: v.literal('agent-session'),
		agentSessionId: v.string(),
		issueTitle: v.optional(v.string()),
	}),
	v.object({
		type: v.literal('issue'),
		issueId: v.string(),
		threadCommentId: v.optional(v.string()),
		issueTitle: v.optional(v.string()),
	}),
]);

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Linear channel dispatch.');
	useTool(postMessage(data));
	const issueTitle = data.issueTitle ? ` on "${data.issueTitle}"` : '';
	return `Reply concisely in the bound Linear conversation${issueTitle}.`;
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

## Configure ordinary webhooks

Create a Linear webhook pointing at the channel's mount path in `app.ts` plus
the route suffix, with the conventional mount:

```txt
https://example.com/channels/linear/webhook
```

Copy its signing secret into `LINEAR_WEBHOOK_SECRET`. Select only the resource
families the application handles, typically Comments, Issues, and Projects.

Linear signs the exact raw body with HMAC-SHA256 in `Linear-Signature`, and
the route rejects a signed `webhookTimestamp` more than one minute from the
server clock.

Linear treats a delivery as failed if it does not return `200` within five
seconds, then retries after one minute, one hour, and six hours. `dispatch()`
returns once the message is durably admitted, before the agent runs, so the
route answers inside that window. The `Linear-Delivery` id is the
`requestId`, so a retried delivery converges on the original submission
instead of starting a second turn.

The route reads the provider-native payload typed by Linear's official
`@linear/sdk/webhooks` `LinearWebhookPayload` union (discriminated on `type`,
with entity events carrying `action` and `data`). Fields keep Linear's own
names and nesting; the route does not reshape them.

## Configure agent sessions

Agent-session events require a Linear OAuth application configured as an app
actor. Enable the Agent session events webhook category and install the
application with the permissions required by its intended operations,
including `app:mentionable` when users should mention it.

`created` events include `agentSession` and may include Linear's formatted
`promptContext`, `previousComments`, and `guidance`. `prompted` events include
the new `agentActivity`. Linear treats a delivery as failed after five seconds
and expects a newly created session to receive an activity or external URL
update within ten seconds.

Keep the route to dispatch admission. Perform the continuing agent work after durable dispatch and post
progress through `client.createAgentActivity(...)`.

## Test without Linear

Create original synthetic JSON values from Linear's current webhook schema.
Sign the exact bytes locally and cover:

- valid and invalid HMAC signatures;
- stale and future `webhookTimestamp` values;
- fixed organization and webhook id mismatches;
- native comment, issue, project, `created`, and `prompted` payload forwarding;
- unmodeled verified resource types;
- issue-thread and agent-session instance ids;
- the empty `200` for unhandled events, and a retried `Linear-Delivery` id that
  does not start a second turn;
- SDK comment and agent-activity GraphQL requests against an injected fake
  Fetch transport in workerd with `nodejs_compat`;
- the project typecheck and `vite build` for the configured target.

Do not contact Linear or copy third-party fixtures.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
