---
{
  "kind": "channel",
  "version": 1,
  "website": "https://discord.com"
}
---

# Add a Discord Channel to Flue

You are an AI coding agent adding verified Discord HTTP interactions and
application-owned Discord REST behavior to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and the interaction commands the
application supports.

Install `@discordjs/rest@^2.6.1`, and `discord-api-types` as a development
dependency for typed payloads. Discord does not publish an official JavaScript
REST SDK; `@discordjs/rest` is the dominant community-maintained REST client.
Do not add Discord Gateway or a long-lived bot connection for outbound REST
calls. Install `hono` and `valibot` as direct dependencies if the project does
not already have them.

## Create the channel

Create `<source-dir>/channels/discord.ts`. The channel is a plain Hono sub-app:
it verifies Discord's Ed25519 request signature with Web Crypto, answers
Discord's PING, and calls `dispatch()`. Adapt the imported agent, command
name, dispatched message, immediate response, and application-owned
destination derivation, but keep the verification code intact:

```ts
// flue-blueprint: channel/discord@1
import { REST } from '@discordjs/rest';
import type { APIInteraction, APIInteractionResponse } from 'discord-api-types/v10';
import { defineTool, dispatch } from '@flue/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';

export const client = new REST({ version: '10' }).setToken(process.env.DISCORD_BOT_TOKEN!);

export const discord = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;
const encoder = new TextEncoder();

const unsupported = {
  type: 4,
  data: { content: 'Unsupported interaction.', flags: 64 },
} satisfies APIInteractionResponse;

// Path: /channels/discord/interactions
discord.post('/interactions', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyDiscordRequest(c.req.raw.headers, body))) return c.body(null, 401);

  const raw = parseJson(body);
  if (!isRecord(raw) || !Number.isSafeInteger(raw.type)) return c.body(null, 400);
  // PING: Discord sends this when the Interactions Endpoint URL is saved.
  if (raw.type === 1) return c.json({ type: 1 });
  const interaction = raw as APIInteraction;

  if (interaction.type !== 2 || interaction.data.name !== 'ask') return c.json(unsupported);
  const destination = destinationFromInteraction(interaction);
  if (!destination || destination.type === 'private') return c.json(unsupported);

  // The first string option of the `/ask` chat-input command is the prompt.
  const question =
    interaction.data.type === 1
      ? interaction.data.options?.find((option) => option.type === 3)?.value
      : undefined;
  const channelName = interaction.channel?.name ?? undefined;
  await dispatch(Assistant, {
    id: destinationInstanceId(destination),
    requestId: interaction.id,
    // Recorded once when this event creates the instance; ignored after.
    initialData: {
      channelId: destination.channelId,
      ...(channelName === undefined ? {} : { channelName }),
    },
    message: {
      kind: 'signal',
      type: 'discord.command.ask',
      body: typeof question === 'string' ? question : JSON.stringify(interaction.data),
      attributes: { interactionId: interaction.id, commandName: interaction.data.name },
    },
  });
  return c.json({
    type: 4,
    data: { content: 'Your request was accepted.', flags: 64 },
  } satisfies APIInteractionResponse);
});

export function postMessage(ref: { channelId: string }) {
  return defineTool({
    name: 'post_discord_message',
    description: 'Post a message to the Discord destination bound to this agent.',
    input: v.object({ content: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const result = (await client.post(`/channels/${ref.channelId}/messages`, {
        body: { content: data.content },
      })) as { id?: string };
      return JSON.stringify({ ...(result.id === undefined ? {} : { messageId: result.id }) });
    },
  });
}

type DiscordDestination =
  | { type: 'guild'; guildId: string; channelId: string }
  | { type: 'dm'; channelId: string }
  | { type: 'private'; channelId: string };

function destinationFromInteraction(interaction: APIInteraction): DiscordDestination | undefined {
  const channelId = interaction.channel?.id ?? interaction.channel_id;
  if (!channelId) return undefined;
  if (interaction.guild_id) {
    return { type: 'guild', guildId: interaction.guild_id, channelId };
  }
  if (interaction.context === 2 || interaction.channel?.type === 3) {
    return { type: 'private', channelId };
  }
  if (interaction.context === 1 || interaction.channel?.type === 1) {
    return { type: 'dm', channelId };
  }
  return undefined;
}

function destinationInstanceId(destination: DiscordDestination): string {
  if (destination.type === 'guild') {
    return `discord:v1:guild:${encodeURIComponent(destination.guildId)}:${encodeURIComponent(destination.channelId)}`;
  }
  return `discord:v1:${destination.type}:${encodeURIComponent(destination.channelId)}`;
}

// Discord signs `{X-Signature-Timestamp}{raw body}` with the application's
// Ed25519 key and sends the hex signature in X-Signature-Ed25519.
async function verifyDiscordRequest(
  headers: Headers,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const publicKey = process.env.DISCORD_PUBLIC_KEY;
  if (!publicKey || !/^[0-9a-fA-F]{64}$/.test(publicKey)) {
    throw new Error('DISCORD_PUBLIC_KEY must be the application public key in hex.');
  }
  const signature = headers.get('x-signature-ed25519') ?? '';
  const timestamp = headers.get('x-signature-timestamp');
  if (!/^[0-9a-fA-F]{128}$/.test(signature) || timestamp === null || !/^\d+$/.test(timestamp)) {
    return false;
  }
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > MAX_SIGNATURE_AGE_SECONDS) {
    return false;
  }
  const prefix = encoder.encode(timestamp);
  const signed = new Uint8Array(prefix.byteLength + body.byteLength);
  signed.set(prefix);
  signed.set(body, prefix.byteLength);
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      hexToBytes(publicKey),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify('Ed25519', key, hexToBytes(signature), signed);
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
order: read the raw body, verify, then parse. Ed25519 is part of Web Crypto in
Node and in Cloudflare Workers, so no signature library is needed. Requests
whose `X-Signature-Timestamp` is more than five minutes from the server clock
are rejected as replays. `bodyLimit` answers `413` for bodies over 1 MiB, and
other content types get `415`.

Discord requires an interaction response within three seconds; do not rely on
an empty acknowledgement. `dispatch()` returns once the message is durably
admitted, before the agent runs, so the route answers with the immediate
ephemeral message well inside that window. The interaction id is the
`requestId`, so a repeated delivery converges on the original
submission.

`destinationFromInteraction` is application-owned. It derives the destination
from native `guild_id`, `channel.id`, deprecated `channel_id`, `channel.type`,
and `context` fields. Some valid interactions have no durable destination, and
private-channel interactions cannot be used as arbitrary bot-token message
destinations. Payloads keep Discord's field names, nesting, and numeric
discriminants, typed by `discord-api-types`. Keep the native
`interaction.token` out of the dispatched message, tools, model context, logs,
and durable history.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { discord } from './channels/discord.ts';

const app = new Hono();
app.route('/channels/discord', discord);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/discord` mount; a
different mount path shifts the provider URL accordingly.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the structured destination facts, which the agent reads
with `useInitialData()` instead of parsing the instance id, plus small
instance-constant context like the channel name. Per-message facts stay on the
signal's `attributes`. The instance id identifies the destination; it is not
an authorization capability.

The package-root `@discordjs/rest` import selects its Fetch-based web export in
Cloudflare Workers. Follow the project's Worker secret binding convention and
verify the actual Worker build. Do not expose arbitrary channel ids, routes, or
bot tokens to the model.

## Wire the agent

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { postMessage } from '../channels/discord.ts';

const initialDataSchema = v.object({
	channelId: v.string(),
	channelName: v.optional(v.string()),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the Discord channel dispatch.');
	useTool(postMessage(data));
	const channelName = data.channelName ? ` #${data.channelName}` : '';
	return `Post a concise answer to the bound Discord destination${channelName}.`;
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

`DISCORD_PUBLIC_KEY` verifies inbound Ed25519 signatures.
`DISCORD_BOT_TOKEN` authenticates outbound REST calls. Follow project secret
conventions and never invent values.

After deployment, configure the Discord application's Interactions Endpoint URL
to the full public HTTPS interactions route: the channel's mount path in
`app.ts` plus the route suffix, so `/channels/discord/interactions` with the
conventional mount. Discord sends a signed PING when the URL is saved and
refuses the URL unless the route answers it. Registering
application commands is also application-owned; add only the commands this
project handles.

Run the project typecheck and `vite build` for the configured target. Generate
a local Ed25519 key pair and signed PING and command payloads. Test changed
bytes, malformed authentication, a timestamp older than five minutes,
PING/PONG, `/channels/discord/interactions`, provider-native payload
pass-through, and the deferred channel-agent import cycle. Exercise the
real `@discordjs/rest` client against a fail-closed fake Fetch transport in Node
and workerd. Do not contact Discord.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
