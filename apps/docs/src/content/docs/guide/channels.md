---
title: Channels
description: Receive verified provider events into agent conversations, and reply through the provider's own SDK.
lastReviewedAt: 2026-10-17
---

A **channel** connects an external provider, such as Slack, GitHub, or Stripe, to your agents. It is an ordinary HTTP route in your application that verifies each incoming delivery and routes it into agent instances with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). Channels handle inbound traffic only, and outbound provider calls stay in your application, written against the provider's own SDK.

This guide covers adding a channel to a project, the channel module and its mount in `app.ts`, delivering provider events into conversations, reading those deliveries inside the agent, outbound behavior through provider SDKs, and the channel catalog.

## Adding a channel

Every supported provider ships as a [blueprint](/docs/cli/add/), a Markdown implementation guide your coding agent applies:

```sh
flue add channel slack
```

Applying the Slack blueprint creates one module, `src/channels/slack.ts`, with the verified route and a configured Slack SDK client, mounts it in `app.ts`, and binds a reply tool into the target agent. The verification code is project source that you can read, test, and change. The only package the blueprint installs is the provider's own SDK, `@slack/web-api`, for the outbound calls your application makes ([below](#use-provider-sdks)).

Each provider's ecosystem page documents its environment variables. Slack uses `SLACK_SIGNING_SECRET` for inbound verification and `SLACK_BOT_TOKEN` for outbound calls. Supply them like any other secret; see [Provider credentials](/docs/guide/models/#provider-credentials).

## The channel module

A channel module is a Hono sub-app with one route per protocol surface. Each route reads the raw request body, verifies the provider's signature against those exact bytes, answers protocol handshakes such as Slack's URL verification, and only then dispatches the provider's payload:

```ts title="src/channels/slack.ts (abridged)"
import { dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { Assistant } from '../agents/assistant.ts';

export const slack = new Hono();

// Served at POST /channels/slack/events (with the mount below).
slack.post('/events', async (c) => {
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifySlackRequest(c.req.raw.headers, body))) return c.body(null, 401);

  const payload = JSON.parse(new TextDecoder().decode(body));
  if (payload.type === 'url_verification') return c.json({ challenge: payload.challenge });
  if (payload.type !== 'event_callback' || payload.event.type !== 'app_mention') {
    return c.body(null, 200);
  }

  const event = payload.event;
  const threadTs = event.thread_ts ?? event.ts;
  await dispatch(Assistant, {
    id: `slack:v1:${payload.team_id}:${event.channel}:${threadTs}`,
    // Slack redelivers events whose acknowledgement was slow or lost; the
    // event id names the delivery, so a retry never runs a second turn.
    requestId: payload.event_id,
    // Stored once, when this delivery creates the instance.
    initialData: { channelId: event.channel, threadTs, startedBy: event.user },
    message: {
      kind: 'signal',
      type: 'slack.app_mention',
      body: event.text,
      attributes: { eventId: payload.event_id },
    },
  });
  return c.body(null, 200);
});
```

The blueprint's full version adds the body-size limit, content-type check, payload validation, and the `verifySlackRequest` HMAC check written with Web Crypto, so it runs on both the Node and Cloudflare targets. The route filters the events the application cares about, chooses the receiving instance, and dispatches a normalized message. [Delivering into an instance](#delivering-into-an-instance) below covers the `dispatch(...)` call.

Every channel route follows a few rules:

- **Verify before parsing.** Signatures cover the exact bytes the provider sent, so read the raw body, verify it, and only then parse it.
- **Acknowledge quickly.** `dispatch(...)` resolves as soon as the message is stored, and the agent answers in the background. Providers retry slow acknowledgements, so dispatch and respond without waiting for agent output.
- **Deliveries can repeat.** Providers retry failed requests and may deliver an event more than once. Pass the provider's stable delivery id as the dispatch `requestId` (`payload.event_id` for Slack events), and a redelivered event returns the original submission's receipt without delivering the message again. Carrying the id in signal `attributes` as well keeps it visible for tracing.

## Mounting

A channel serves HTTP only where `app.ts` mounts it, like any other Hono router:

```ts title="src/app.ts"
import { slack } from './channels/slack.ts';

app.route('/channels/slack', slack);
// Slack's Events API endpoint is now POST /channels/slack/events
```

`/channels/<provider>` is a convention. The suffixes follow whatever mount you choose, and the URL you register with the provider is the mount plus the suffix. The agent the route dispatches to needs no mount of its own, since the `'use agent'` directive registers it and `dispatch(...)` requires only registration. See [Dispatch-only agents](/docs/guide/routing/#dispatch-only-agents) in the Routing guide for how channel mounts sit alongside the rest of the route map.

Channel routes need no extra authentication middleware for the provider traffic itself. Verification against the provider's secret authenticates each request before the route dispatches anything.

## Delivering into an instance

The `dispatch(...)` call in a channel route makes three decisions: which instance receives the event, what the message says, and what the conversation is about.

### The instance id

Every delivery dispatched to the same `id` reaches the same agent instance, so the id determines which events share history. For providers organized as conversations, such as a Slack thread, a GitHub issue, or a Teams chat, the usual mapping is one agent instance per provider destination, with an id built from the destination's identifying fields:

```ts
`slack:v1:${teamId}:${channelId}:${threadTs}`; // "slack:v1:T0123:C0456:1721760000.123456"
```

Each blueprint derives its ids this way, encoding each field so ids cannot collide. The id identifies the instance and grants no access to it, so protect mounted agents as described in [Protecting your agents](/docs/guide/routing/#protecting-your-agents). Pass the structured facts the agent needs through `initialData` (below) instead of parsing them back out of the id.

Event-feed providers, such as Stripe, Shopify, Notion, and Resend, have no conversation structure. Choose the id from the event yourself, per customer, per order, or per occurrence, the same choice a [schedule](/docs/guide/schedules/) makes.

### Signals

Channel deliveries are dispatched as `kind: 'signal'` messages. A Slack thread or GitHub issue has many participants, and the agent joins it as one member. A `kind: 'user'` message would present every participant as the agent's own user, and a signal carries the event with its metadata intact:

- `type` is a namespaced event name you choose (`'slack.app_mention'`, `'github.issue_comment.created'`).
- `body` is the message content, a plain string.
- `attributes` is a string-to-string map of structured facts your verified route attaches, such as the sender, delivery id, and resource identifiers.

Keep short-lived provider credentials, such as interaction tokens and `response_url` values, out of the dispatched message. Signals enter model context and stored history, and those values belong only in immediate request handling. The full `DeliveredMessage` shape is in the [Agent API reference](/docs/reference/agent-api/).

### Creation data

`initialData` is stored once, when the dispatch creates the instance, and ignored by every later send. It carries the facts that define the conversation, such as the thread, the repository, or the ticket, while each message carries what happened. When the agent declares an `initialData` schema static, the value is validated when the instance is created, so a creating dispatch with missing or malformed data fails instead of creating a broken instance. See [Passing data to the agent](/docs/guide/agent-hooks/#passing-data-to-the-agent).

## Reading deliveries in the agent

Two hooks read these inputs inside the agent. `useInitialData()` returns the creation data, and `useDelivery()` returns the message the model is currently answering, as the same `DeliveredMessage` the channel route dispatched:

```ts title="src/agents/assistant.ts"
'use agent';
import { useDelivery, useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { replyInThread } from '../channels/slack.ts';

export function Assistant() {
  useModel('anthropic/claude-sonnet-4-6');

  const data = useInitialData<v.InferOutput<typeof Assistant.initialData>>();
  useTool(replyInThread(data));

  const delivery = useDelivery();
  const eventId = delivery.kind === 'signal' ? delivery.attributes?.eventId : undefined;

  return 'You participate in one Slack thread. Reply with the reply_in_slack_thread tool when a response is called for.';
}

Assistant.initialData = v.object({
  channelId: v.string(),
  threadTs: v.string(),
  startedBy: v.optional(v.string()),
});
```

Because the schema static is required here, an instance cannot exist without valid creation data. Both hooks give your code the same access the model has. The thread facts bind the reply tool without the model choosing a destination, and signal `attributes` carry identifiers your tools can trust because verified channel code attached them. [Protect access](/docs/guide/tools/#protect-access) in the Tools guide covers this authorization pattern.

## Use provider SDKs

Channels handle ingress only. Flue has no outbound messaging API, reply routing, or send-message abstraction over providers. Outbound behavior belongs to your application, written against the provider's own SDK. The blueprint installs one and exports a configured client from the channel module:

```ts title="src/channels/slack.ts"
import { WebClient } from '@slack/web-api';

export const client = new WebClient(process.env.SLACK_BOT_TOKEN);
```

Application code calls the client directly, with the provider's full documented surface. OAuth installation flows, token storage, and rotation are likewise application concerns. To let the model act on the provider, wrap the actions the application needs as [tools](/docs/guide/tools/), binding the destination in trusted code:

```ts title="src/channels/slack.ts"
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

export function replyInThread(ref: { channelId: string; threadTs: string }) {
  return defineTool({
    name: 'reply_in_slack_thread',
    description: 'Reply in the Slack thread bound to this conversation.',
    input: v.object({ text: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const result = await client.chat.postMessage({
        channel: ref.channelId,
        thread_ts: ref.threadTs,
        text: data.text,
      });
      return JSON.stringify({ ts: result.ts ?? null });
    },
  });
}
```

The model selects the reply text. The workspace, the thread, the credential, and the Web API method are fixed by the factory argument the agent supplied from its creation data. Avoid generic provider tools that expose arbitrary destinations or API methods unless the application has an explicit authorization design for them.

Because the SDK is the provider's own, everything it documents is available to tools, [event hooks](/docs/guide/agent-hooks/#event-hooks), and other application code, including Slack's assistant status and streaming-reply APIs, Octokit's full GitHub surface, and Stripe's typed event handling.

## The channel catalog

Flue publishes blueprints for these providers, and each [ecosystem page](/docs/ecosystem/) documents the provider's routes, environment variables, and mount. Each blueprint writes the channel with Fetch and Web Crypto, so it runs on both the Node and Cloudflare targets. Pass the blueprint name to `flue add channel`:

- [Slack](/docs/ecosystem/channels/slack/): `slack`
- [Discord](/docs/ecosystem/channels/discord/): `discord`
- [Microsoft Teams](/docs/ecosystem/channels/teams/): `teams`
- [Google Chat](/docs/ecosystem/channels/google-chat/): `google-chat`
- [Telegram](/docs/ecosystem/channels/telegram/): `telegram`
- [WhatsApp](/docs/ecosystem/channels/whatsapp/): `whatsapp`
- [Facebook Messenger](/docs/ecosystem/channels/messenger/): `messenger`
- [Twilio](/docs/ecosystem/channels/twilio/): `twilio`
- [GitHub](/docs/ecosystem/channels/github/): `github`
- [Linear](/docs/ecosystem/channels/linear/): `linear`
- [Notion](/docs/ecosystem/channels/notion/): `notion`
- [Intercom](/docs/ecosystem/channels/intercom/): `intercom`
- [Zendesk](/docs/ecosystem/channels/zendesk/): `zendesk`
- [Stripe](/docs/ecosystem/channels/stripe/): `stripe`
- [Shopify](/docs/ecosystem/channels/shopify/): `shopify`
- [Resend](/docs/ecosystem/channels/resend/): `resend`
- [Salesforce Marketing Cloud](/docs/ecosystem/channels/salesforce-marketing-cloud/): `salesforce-marketing-cloud`

### Providers without a blueprint

For any other provider, pass a documentation URL, and the generic channel blueprint guides your coding agent through the same structure: verified ingress as project source, the provider's SDK for outbound calls, and narrow application-owned tools:

```sh
flue add channel https://developers.provider.example/webhooks
```

A channel is a plain route, so you can also write one by hand:

```ts title="src/channels/acme.ts"
import { Hono } from 'hono';

export const acme = new Hono();

acme.post('/webhook', async (c) => {
  const body = new Uint8Array(await c.req.arrayBuffer());
  // Verify the provider's signature against these exact bytes before parsing,
  // then dispatch into an agent exactly like a blueprint channel.
  return c.body(null, 200);
});
```

```ts title="src/app.ts"
import { acme } from './channels/acme.ts';

app.route('/channels/acme', acme);
```

Verify signatures against the exact unconsumed request body, and test both valid and invalid signatures along with the provider's protocol handshakes. Channels model verified HTTP delivery, so long-lived sockets, polling loops, and provider-managed background transports stay in application-owned infrastructure.

## Next steps

- [Routing](/docs/guide/routing/): the `app.ts` route map that channel mounts live in.
- [Agents](/docs/guide/building-agents/#dispatch): `dispatch(...)`, receipts, and the other ways to reach an agent.
- [Tools](/docs/guide/tools/#protect-access): binding trusted identifiers so the model can act without selecting destinations.
- [Agent API](/docs/reference/agent-api/): `useDelivery()`, `useInitialData()`, and the `DeliveredMessage` shape.
- [Slack](/docs/ecosystem/channels/slack/) and the other [ecosystem channel pages](/docs/ecosystem/): per-provider routes and configuration.
