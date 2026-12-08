---
title: Discord
description: Receive verified Discord interactions and use a project-owned REST client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified Discord HTTP interactions and application-owned Discord REST behavior to an existing Flue project with the [Discord](https://discord.com) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel discord
```

## Overview

The Discord blueprint creates `channels/discord.ts` in your source root: a plain Hono sub-app that verifies each Discord request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Discord's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Discord. Print it with `flue add channel discord --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { discord } from './channels/discord.ts';

app.route('/channels/discord', discord);
```

With this mount, configure Discord to deliver to these paths on your application's public URL:

```txt
/channels/discord/interactions
```

## Configure

| Variable             | Purpose                                                   |
| -------------------- | --------------------------------------------------------- |
| `DISCORD_PUBLIC_KEY` | **Required.** Verifies inbound interaction request bytes. |
| `DISCORD_BOT_TOKEN`  | **Required.** Authenticates outbound Discord REST calls.  |
