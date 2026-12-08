---
title: Slack
description: Receive verified Slack events and use the Slack Web API from application code.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified HTTP ingress and application-owned Web API behavior to an existing Flue project with the [Slack](https://slack.com) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel slack
```

## Overview

The Slack blueprint creates `channels/slack.ts` in your source root: a plain Hono sub-app that verifies each Slack request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Slack's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Slack. Print it with `flue add channel slack --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { slack } from './channels/slack.ts';

app.route('/channels/slack', slack);
```

With this mount, configure Slack to deliver to these paths on your application's public URL:

```txt
/channels/slack/commands
/channels/slack/events
/channels/slack/interactions
```

## Configure

| Variable               | Purpose                                                   |
| ---------------------- | --------------------------------------------------------- |
| `SLACK_SIGNING_SECRET` | **Required.** Verifies inbound request bytes.             |
| `SLACK_BOT_TOKEN`      | **Required.** Authenticates outbound Slack Web API calls. |
