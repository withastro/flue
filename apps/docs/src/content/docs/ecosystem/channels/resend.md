---
title: Resend
description: Receive verified Resend webhooks and retrieve inbound email through the official client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified webhook ingress and application-owned email behavior to an existing Flue project with the [Resend](https://resend.com) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel resend
```

## Overview

The Resend blueprint creates `channels/resend.ts` in your source root: a plain Hono sub-app that verifies each Resend request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Resend's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Resend. Print it with `flue add channel resend --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { resend } from './channels/resend.ts';

app.route('/channels/resend', resend);
```

With this mount, configure Resend to deliver to these paths on your application's public URL:

```txt
/channels/resend/webhook
```

## Configure

| Variable                | Purpose                                         |
| ----------------------- | ----------------------------------------------- |
| `RESEND_WEBHOOK_SECRET` | **Required.** Verifies inbound deliveries.      |
| `RESEND_API_KEY`        | **Required.** Authenticates outbound SDK calls. |
