---
title: Linear
description: Receive verified Linear resource and agent-session webhooks with a project-owned SDK client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified Linear resource and agent-session webhooks with project-owned outbound Linear API access to an existing Flue project with the [Linear](https://linear.app/developers) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel linear
```

## Overview

The Linear blueprint creates `channels/linear.ts` in your source root: a plain Hono sub-app that verifies each Linear request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Linear's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Linear. Print it with `flue add channel linear --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { linear } from './channels/linear.ts';

app.route('/channels/linear', linear);
```

With this mount, configure Linear to deliver to these paths on your application's public URL:

```txt
/channels/linear/webhook
```

## Configure

| Variable                 | Purpose                                                                |
| ------------------------ | ---------------------------------------------------------------------- |
| `LINEAR_WEBHOOK_SECRET`  | **Required.** Verifies inbound webhook deliveries.                     |
| `LINEAR_API_KEY`         | **Required.** Authenticates the example's outbound SDK client.         |
| `LINEAR_ORGANIZATION_ID` | **Optional.** Restricts inbound deliveries to one Linear organization. |
| `LINEAR_WEBHOOK_ID`      | **Optional.** Restricts inbound deliveries to one configured webhook.  |
