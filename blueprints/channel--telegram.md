---
{
  "kind": "channel",
  "version": 1,
  "website": "https://core.telegram.org/bots/api"
}
---

# Add a Telegram Channel to Flue

You are an AI coding agent adding verified Telegram Bot API webhook ingress
with project-owned outbound Telegram access to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and which Telegram Update families the
application handles.

Install `grammy@^1.44.0`. The channel is a plain Hono sub-app in the project's
source: it checks Telegram's webhook secret header with Web Crypto and calls
`dispatch()`. The project owns grammY's full `Api` client, update policy, and
every outbound tool.

grammY's browser/Fetch export executes in Node and workerd with Flue's required
`nodejs_compat` configuration. Keep a workerd fake-transport test for every Bot
API operation the project relies on.

Install `hono` and `valibot` as direct dependencies if the project does not
already have them.

## Create the channel

Create `<source-dir>/channels/telegram.ts`. Adapt the imported agent,
dispatched message, handled update kinds, and tool, but keep the verification
code intact.

The route reads one provider-native Telegram `Update` (the official
`@grammyjs/types` shape, re-exported by grammY). At most one of its optional
fields is present per update, so branch on those fields directly. Derive the
instance id from the native `Message`.

```ts
// flue-blueprint: channel/telegram@1
import { defineTool, dispatch } from '@flue/runtime';
import { Api } from 'grammy';
import type { Message, Update } from 'grammy/types';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';

export const client = new Api(process.env.TELEGRAM_BOT_TOKEN!);

export const telegram = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

// Path: /channels/telegram/webhook
telegram.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  // Telegram does not sign bodies; it echoes the secret_token set with
  // setWebhook in this header.
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN;
  if (!secret) throw new Error('TELEGRAM_WEBHOOK_SECRET_TOKEN is not set.');
  const received = c.req.header('x-telegram-bot-api-secret-token') ?? '';
  if (!(await secretsEqual(received, secret))) return c.body(null, 401);

  const raw = parseJson(new Uint8Array(await c.req.arrayBuffer()));
  if (!isRecord(raw) || !Number.isSafeInteger(raw.update_id) || raw.update_id < 0) {
    return c.body(null, 400);
  }
  const update = raw as Update;
  // Telegram retries unsuccessful requests with the same update_id.
  const requestId = String(update.update_id);

  const incoming = update.message ?? update.channel_post ?? update.business_message;
  if (incoming) {
    const conversation = conversationFromMessage(incoming);
    await dispatch(Assistant, {
      id: conversationInstanceId(conversation),
      requestId,
      // Recorded once when this event creates the instance; ignored after.
      initialData: conversationData(conversation, incoming),
      message: {
        kind: 'signal',
        type: 'telegram.message',
        body: messageBody(incoming),
        attributes: { updateId: String(update.update_id) },
      },
    });
    return c.body(null, 200);
  }

  if (update.callback_query) {
    const query = update.callback_query;
    await client.answerCallbackQuery(query.id);
    if (!query.message) return c.body(null, 200);
    const conversation = conversationFromMessage(query.message);
    await dispatch(Assistant, {
      id: conversationInstanceId(conversation),
      requestId,
      // Recorded once when this event creates the instance; ignored after.
      initialData: conversationData(conversation, query.message),
      message: {
        kind: 'signal',
        type: 'telegram.callback_query',
        body: query.data ?? '',
        attributes: {
          updateId: String(update.update_id),
          fromId: String(query.from.id),
          ...(query.from.username === undefined ? {} : { fromUsername: query.from.username }),
        },
      },
    });
    return c.body(null, 200);
  }

  return c.body(null, 200);
});

export type TelegramConversationRef =
  | {
      type: 'chat';
      chatId: number;
      messageThreadId?: number;
      directMessagesTopicId?: number;
    }
  | {
      type: 'business-chat';
      businessConnectionId: string;
      chatId: number;
      messageThreadId?: number;
      directMessagesTopicId?: number;
    };

// Message text, or a short placeholder describing a media-only message.
function messageBody(message: Message): string {
  if (message.text !== undefined) return message.text;
  if (message.caption !== undefined) return message.caption;
  if (message.photo) return '[photo message]';
  if (message.video) return '[video message]';
  if (message.voice) return '[voice message]';
  if (message.document) return '[document message]';
  if (message.sticker) return '[sticker message]';
  return '[non-text message]';
}

// Build the destination identity from a native Telegram Message.
function conversationFromMessage(message: Message): TelegramConversationRef {
  const topic = {
    ...(message.message_thread_id === undefined
      ? {}
      : { messageThreadId: message.message_thread_id }),
    ...(message.direct_messages_topic?.topic_id === undefined
      ? {}
      : { directMessagesTopicId: message.direct_messages_topic.topic_id }),
  };
  return message.business_connection_id
    ? {
        type: 'business-chat',
        businessConnectionId: message.business_connection_id,
        chatId: message.chat.id,
        ...topic,
      }
    : { type: 'chat', chatId: message.chat.id, ...topic };
}

function conversationInstanceId(ref: TelegramConversationRef): string {
  const common = [
    'chat',
    encodeURIComponent(String(ref.chatId)),
    'thread',
    ref.messageThreadId === undefined ? '' : String(ref.messageThreadId),
    'direct',
    ref.directMessagesTopicId === undefined ? '' : String(ref.directMessagesTopicId),
  ];
  return ref.type === 'business-chat'
    ? ['telegram:v1:business', encodeURIComponent(ref.businessConnectionId), ...common].join(':')
    : ['telegram:v1:regular', ...common].join(':');
}

// Instance-creation data: the destination ref plus small instance-constant context.
function conversationData(conversation: TelegramConversationRef, message: Message) {
  return {
    type: conversation.type,
    chatId: conversation.chatId,
    ...(conversation.type === 'business-chat'
      ? { businessConnectionId: conversation.businessConnectionId }
      : {}),
    ...(conversation.messageThreadId === undefined
      ? {}
      : { messageThreadId: conversation.messageThreadId }),
    ...(conversation.directMessagesTopicId === undefined
      ? {}
      : { directMessagesTopicId: conversation.directMessagesTopicId }),
    ...(message.chat.title === undefined ? {} : { chatTitle: message.chat.title }),
  };
}

export function postMessage(ref: TelegramConversationRef) {
  return defineTool({
    name: 'post_telegram_message',
    description: 'Post a message to the Telegram conversation bound to this agent.',
    input: v.object({ text: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const message = await client.sendMessage(ref.chatId, data.text, {
        ...(ref.type === 'business-chat'
          ? { business_connection_id: ref.businessConnectionId }
          : {}),
        ...(ref.messageThreadId
          ? { message_thread_id: ref.messageThreadId }
          : {}),
        ...(ref.directMessagesTopicId
          ? { direct_messages_topic_id: ref.directMessagesTopicId }
          : {}),
      });
      return JSON.stringify({ messageId: message.message_id });
    },
  });
}

// Compares SHA-256 digests in constant time so the comparison does not leak
// the secret's length or prefix.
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

The route checks the secret header before reading the body. `bodyLimit`
answers `413` for bodies over 1 MiB, and other content types get `415`.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { telegram } from './channels/telegram.ts';

const app = new Hono();
app.route('/channels/telegram', telegram);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/telegram` mount; a
different mount path shifts the provider URL accordingly.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { postMessage } from '../channels/telegram.ts';

const chatData = v.object({
	type: v.literal('chat'),
	chatId: v.number(),
	messageThreadId: v.optional(v.number()),
	directMessagesTopicId: v.optional(v.number()),
	chatTitle: v.optional(v.string()),
});
const businessChatData = v.object({
	type: v.literal('business-chat'),
	businessConnectionId: v.string(),
	chatId: v.number(),
	messageThreadId: v.optional(v.number()),
	directMessagesTopicId: v.optional(v.number()),
	chatTitle: v.optional(v.string()),
});
const initialDataSchema = v.variant('type', [chatData, businessChatData]);

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Telegram channel dispatch.');
	useTool(postMessage(data));
	const chatTitle = data.chatTitle ? ` ("${data.chatTitle}")` : '';
	return `Reply concisely in the bound Telegram conversation${chatTitle}.`;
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

## Configure Telegram

Create a random `TELEGRAM_WEBHOOK_SECRET_TOKEN` containing only letters,
numbers, underscores, and hyphens, at most 256 characters. Do not reuse it
across bots. Register the route and the secret. The registered URL is the
channel's mount path in `app.ts` plus the route suffix, shown here with the
conventional mount:

```ts
await client.setWebhook('https://example.com/channels/telegram/webhook', {
  secret_token: process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN!,
  allowed_updates: [
    'message',
    'edited_message',
    'channel_post',
    'edited_channel_post',
    'business_message',
    'edited_business_message',
    'guest_message',
    'callback_query',
    'message_reaction',
    'message_reaction_count',
  ],
});
```

Telegram sends the configured value in
`X-Telegram-Bot-Api-Secret-Token`. The route requires it before parsing.
Telegram does not sign request bodies or supply a signed timestamp, so there
is no replay window to enforce.

Each webhook body contains exactly one Update. Telegram retries unsuccessful
requests. The route answers an empty `200`; a JSON response body may instead
carry a Bot API method call. `dispatch()` returns once the message is durably
admitted, before the agent runs, so the route answers promptly. The
`update_id` is the `requestId`, so a retried update
converges on the original submission instead of starting a second turn.

Webhook delivery and `getUpdates` polling are mutually exclusive. Do not add
polling lifecycle behavior to the channel.

## Respect identity boundaries

Regular and business chats need different conversation types. When you derive an
instance id from a native `Message`, preserve `business_connection_id`,
`message_thread_id`, and `direct_messages_topic.topic_id` so replies reach the
same destination.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the structured conversation facts, which the agent reads
with `useInitialData()` instead of parsing the instance id, plus small
instance-constant context like the chat's title. Per-message facts stay on the
signal's `attributes`.

Do not build a durable instance id for `update.guest_message`. Its
`message.guest_query_id` is a short-lived capability for `answerGuestQuery`, not
identity. Inline callback queries (`update.callback_query` without a
`message`) likewise supply no accessible chat. Do not place either value in
model context, logs, durable session data, or persistent agent ids.

## Test without Telegram

Create original synthetic Update objects from the current Bot API schema and
cover:

- correct, missing, and changed webhook secret headers;
- messages, edits, channel posts, business messages, guest messages, callback
  queries, and reactions, asserting the native `Update` is forwarded unchanged;
- a future or otherwise unmodeled verified update variant;
- malformed Update envelopes (no `update_id`, non-object body) and body limits;
- regular, business, thread, and direct-topic instance ids;
- the empty `200` acknowledgement, a thrown route error, and a retried
  `update_id` that does not start a second turn;
- real grammY `Api` calls against an injected fake Fetch transport in workerd;
- the project typecheck and `vite build` for the configured target.

Do not contact Telegram or copy third-party fixtures.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
