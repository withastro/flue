---
{
  "kind": "channel",
  "version": 1,
  "website": "https://slack.com"
}
---

# Add a Slack Channel to Flue

You are an AI coding agent adding verified Slack HTTP ingress and
application-owned Slack Web API behavior to a Flue project. The channel is a
plain Hono sub-app in the project's source: it verifies Slack's request
signature with Web Crypto, maps verified events to messages, and calls
`dispatch()`.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and whether the application needs
Events API, interactivity, slash commands, or a combination.

Install Slack's official `@slack/web-api@^8.0.0` SDK with the project's
package manager. Version 8 uses Fetch and supports Cloudflare Workers with
Flue's existing `nodejs_compat` configuration. Install `hono` and `valibot` as
direct dependencies if the project does not already have them.

## Create the channel

Create `<source-dir>/channels/slack.ts`. Adapt the imported agent and dispatched
message to the application, but keep the verification code intact:

```ts
// flue-blueprint: channel/slack@1
import { defineTool, dispatch } from '@flue/runtime';
import { WebClient } from '@slack/web-api';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';

export const client = new WebClient(process.env.SLACK_BOT_TOKEN);

export const slack = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;
const encoder = new TextEncoder();

// Path: /channels/slack/events
slack.post('/events', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifySlackRequest(c.req.raw.headers, body))) return c.body(null, 401);

  const payload = parseJson(body);
  if (!isRecord(payload) || typeof payload.type !== 'string') return c.body(null, 400);

  // Slack sends this once when the Events API request URL is configured.
  if (payload.type === 'url_verification') {
    if (typeof payload.challenge !== 'string') return c.body(null, 400);
    return c.json({ challenge: payload.challenge });
  }
  if (payload.type !== 'event_callback') return c.body(null, 200);

  const event = payload.event;
  if (typeof payload.event_id !== 'string' || !isRecord(event) || typeof event.type !== 'string') {
    return c.body(null, 400);
  }

  switch (event.type) {
    case 'app_mention': {
      const teamId = String(payload.team_id);
      const channelId = String(event.channel);
      const threadTs = String(event.thread_ts ?? event.ts);
      await dispatch(Assistant, {
        id: `slack:v1:${encodeURIComponent(teamId)}:${encodeURIComponent(channelId)}:${encodeURIComponent(threadTs)}`,
        // Slack retries unacknowledged events with the same event_id.
        requestId: payload.event_id,
        // Recorded once when this event creates the instance; ignored after.
        initialData: {
          channelId,
          threadTs,
          ...(typeof event.user === 'string' ? { startedBy: event.user } : {}),
          startedAt: new Date(Number(event.ts) * 1000).toISOString(),
        },
        message: {
          kind: 'signal',
          type: 'slack.app_mention',
          body: String(event.text ?? ''),
          attributes: { eventId: payload.event_id },
        },
      });
      return c.body(null, 200);
    }
    default:
      return c.body(null, 200);
  }
});

export function replyInThread(ref: { channelId: string; threadTs: string }) {
  return defineTool({
    name: 'reply_in_slack_thread',
    description: 'Reply in the Slack thread bound to this agent.',
    input: v.object({ text: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const result = await client.chat.postMessage({
        channel: ref.channelId,
        thread_ts: ref.threadTs,
        text: data.text,
      });
      return JSON.stringify({
        ...(result.channel === undefined ? {} : { channel: result.channel }),
        ...(result.ts === undefined ? {} : { ts: result.ts }),
      });
    },
  });
}

// Slack signs `v0:{X-Slack-Request-Timestamp}:{raw body}` with HMAC-SHA256 and
// sends `v0=<hex digest>` in X-Slack-Signature.
async function verifySlackRequest(headers: Headers, body: Uint8Array): Promise<boolean> {
  const secret = process.env.SLACK_SIGNING_SECRET;
  if (!secret) throw new Error('SLACK_SIGNING_SECRET is not set.');
  const timestamp = headers.get('x-slack-request-timestamp');
  const signature = /^v0=([0-9a-fA-F]{64})$/.exec(headers.get('x-slack-signature') ?? '')?.[1];
  if (timestamp === null || !/^\d+$/.test(timestamp) || !signature) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > MAX_SIGNATURE_AGE_SECONDS) {
    return false;
  }
  const prefix = encoder.encode(`v0:${timestamp}:`);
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
  // HMAC verify compares the digests in constant time.
  try {
    return await crypto.subtle.verify('HMAC', key, hexToBytes(signature), signed);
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
```

The route verifies the exact request bytes before parsing them. Keep the
order: read the raw body, verify, then parse. Requests whose
`X-Slack-Request-Timestamp` is more than five minutes from the server clock
are rejected as replays. `bodyLimit` answers `413` for bodies over 1 MiB, and
other content types get `415`.

`dispatch()` returns once the message is durably admitted, before the agent
runs, so the route acknowledges well inside Slack's three-second window.
Slack retries an unacknowledged event with the same `event_id`; passing it as
`requestId` makes a retried delivery converge on the original submission
instead of starting a second turn.

Payloads keep Slack's field names and nesting. Filtering bot messages, message
subtypes, and event families is application policy in the `switch`. For full
event typings, install `@slack/types` and narrow `payload.event` to its
`SlackEvent` union; do not add a parallel normalized event model.

If the application does not need thread replies, replace or omit the example
tool. Keep channel ids, credentials, and arbitrary Slack API methods out of
tool arguments unless explicitly authorized.

### Optional surfaces

Add an interactivity route only when the application handles interactions.
Slack sends them as `application/x-www-form-urlencoded` with one JSON
`payload` field, signed the same way:

```ts
// channels/slack.ts
// Path: /channels/slack/interactions
slack.post('/interactions', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/x-www-form-urlencoded') {
    return c.body(null, 415);
  }
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifySlackRequest(c.req.raw.headers, body))) return c.body(null, 401);
  const form = parseForm(body);
  const fields = form?.getAll('payload') ?? [];
  const payload = fields.length === 1 ? parseJson(encoder.encode(fields[0])) : undefined;
  if (!isRecord(payload) || typeof payload.type !== 'string') return c.body(null, 400);

  if (payload.type === 'block_actions') {
    // Handle payload.actions here.
  }
  return c.body(null, 200);
});
```

Add a slash-command route only when the application handles slash commands.
Its body is the command's form fields:

```ts
// channels/slack.ts
// Path: /channels/slack/commands
slack.post('/commands', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/x-www-form-urlencoded') {
    return c.body(null, 415);
  }
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifySlackRequest(c.req.raw.headers, body))) return c.body(null, 401);
  const form = parseForm(body);
  const command = form?.get('command');
  if (!form || typeof command !== 'string') return c.body(null, 400);
  return c.json({ response_type: 'ephemeral', text: `Received ${command}` });
});

function parseForm(body: Uint8Array): URLSearchParams | undefined {
  try {
    return new URLSearchParams(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
}
```

Both optional routes use `parseForm`; define it once when adding either.

`trigger_id`, `response_url`, and view `response_urls` are short-lived provider
capabilities. Use them only in immediate trusted request handling. Never copy
them into a dispatched message, model context, logs, or durable session data.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { slack } from './channels/slack.ts';

const app = new Hono();
app.route('/channels/slack', slack);

export default app;
```

The `// Path:` comments assume the conventional `/channels/slack` mount; a
different mount path shifts every provider URL accordingly.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the structured thread facts, which the agent reads with
`useInitialData()` instead of parsing the instance id, plus small
instance-constant context like who started the conversation. Per-message facts
stay on the signal's `attributes`. The instance id identifies the destination;
it is not an authorization capability.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { replyInThread } from '../channels/slack.ts';

const initialDataSchema = v.object({
	channelId: v.string(),
	threadTs: v.string(),
	startedBy: v.optional(v.string()),
	startedAt: v.pipe(v.string(), v.isoTimestamp()),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Slack channel dispatch.');
	useTool(replyInThread(data));
	const startedBy = data.startedBy ? ` by <@${data.startedBy}>` : '';
	return `Reply in the bound Slack thread when appropriate. This conversation was started${startedBy} at ${data.startedAt}.`;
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
`@flue/runtime/routing`) in `app.ts` only when the agent should also be
reachable over HTTP directly.

The channel-agent import cycle is supported because imported bindings are read
inside route handlers and agent function bodies, never at module scope.

## Credentials and verification

`SLACK_SIGNING_SECRET` verifies exact request bytes. `SLACK_BOT_TOKEN`
authenticates outbound Web API calls. Follow project secret conventions and
never invent values. On Cloudflare, Flue enables `nodejs_compat`, so
`process.env` carries the Worker's secrets. Workspace and enterprise identity
remain in the provider payload; add application-owned authorization only when
the project requires it.

Configure only required provider URLs. With the conventional mount:

```txt
/channels/slack/events
/channels/slack/interactions
/channels/slack/commands
```

Run the project typecheck and `vite build` for the configured target. Generate
local `X-Slack-Signature` values from synthetic Events API, interaction, and
slash-command payloads. Test URL verification, rejection of tampered bytes,
rejection of a timestamp older than five minutes, the `415` and `413`
responses, the empty `200` for unhandled events, and that a retried `event_id`
does not start a second turn.

Exercise `WebClient` methods used by the application through fake Fetch
responses in Node or workerd. Do not contact Slack.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
