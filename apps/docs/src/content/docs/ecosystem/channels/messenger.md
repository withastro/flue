---
title: Facebook Messenger
description: Receive verified Messenger Page events with a project-owned Graph API client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified Page webhook ingress and project-owned outbound Graph API access to an existing Flue project with the [Facebook Messenger](https://developers.facebook.com/docs/messenger-platform) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel messenger
```

## Overview

The Facebook Messenger blueprint creates `channels/messenger.ts` in your source root: a plain Hono sub-app that verifies each Facebook Messenger request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Facebook Messenger's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Facebook Messenger. Print it with `flue add channel messenger --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { messenger } from './channels/messenger.ts';

app.route('/channels/messenger', messenger);
```

With this mount, configure Facebook Messenger to deliver to these paths on your application's public URL:

```txt
/channels/messenger/webhook
```

## Configure

| Variable                      | Purpose                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------- |
| `MESSENGER_APP_SECRET`        | **Required.** Verifies signed inbound webhook bodies.                             |
| `MESSENGER_VERIFY_TOKEN`      | **Required.** Verifies Meta's callback setup challenge.                           |
| `MESSENGER_PAGE_ID`           | **Required.** Scopes conversation identity to your Page and binds outbound sends. |
| `MESSENGER_PAGE_ACCESS_TOKEN` | **Required.** Authenticates outbound Graph API calls.                             |
