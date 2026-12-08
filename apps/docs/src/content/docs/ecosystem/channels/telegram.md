---
title: Telegram
description: Receive verified Telegram Bot API Updates with a project-owned grammY client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified Telegram Bot API webhook ingress with project-owned outbound Telegram access to an existing Flue project with the [Telegram](https://core.telegram.org/bots/api) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel telegram
```

## Overview

The Telegram blueprint creates `channels/telegram.ts` in your source root: a plain Hono sub-app that verifies each Telegram request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Telegram's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Telegram. Print it with `flue add channel telegram --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { telegram } from './channels/telegram.ts';

app.route('/channels/telegram', telegram);
```

With this mount, configure Telegram to deliver to these paths on your application's public URL:

```txt
/channels/telegram/webhook
```

## Configure

| Variable                        | Purpose                                             |
| ------------------------------- | --------------------------------------------------- |
| `TELEGRAM_WEBHOOK_SECRET_TOKEN` | **Required.** Verifies inbound webhook requests.    |
| `TELEGRAM_BOT_TOKEN`            | **Required.** Authenticates outbound Bot API calls. |
