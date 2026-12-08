---
title: Google Chat
description: Receive authenticated Google Chat interactions and Workspace Events with a project-owned REST client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add authenticated interactions, optional Workspace Events, and project-owned outbound messaging to an existing Flue project with the [Google Chat](https://developers.google.com/workspace/chat) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel google-chat
```

## Overview

The Google Chat blueprint creates `channels/google-chat.ts` in your source root: a plain Hono sub-app that verifies each Google Chat request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Google Chat's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Google Chat. Print it with `flue add channel google-chat --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { googleChat } from './channels/google-chat.ts';

app.route('/channels/google-chat', googleChat);
```

With this mount, configure Google Chat to deliver to these paths on your application's public URL:

```txt
/channels/google-chat/events
/channels/google-chat/interactions
```

## Configure

| Variable                             | Purpose                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `GOOGLE_CHAT_AUDIENCE`               | **Required for interactions.** Exact interaction endpoint URL, or the project number, used as the Google OIDC token audience.  |
| `GOOGLE_CHAT_PUBSUB_SUBSCRIPTION`    | **Required for Workspace Events.** Exact `projects/<project>/subscriptions/<subscription>` resource required in the push body. |
| `GOOGLE_CHAT_PUBSUB_AUDIENCE`        | **Required for Workspace Events.** Exact audience configured on the authenticated Pub/Sub push subscription.                   |
| `GOOGLE_CHAT_PUBSUB_SERVICE_ACCOUNT` | **Required for Workspace Events.** Verifies the service-account identity in the Pub/Sub push OIDC token.                       |
| `GOOGLE_CHAT_CLIENT_EMAIL`           | **Required for outbound API calls.** Identifies the service account used to request a `chat.bot` access token.                 |
| `GOOGLE_CHAT_PRIVATE_KEY`            | **Required for outbound API calls.** Signs the service-account JWT assertion used for the OAuth token exchange.                |
