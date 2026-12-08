---
title: Stripe
description: Receive verified Stripe webhooks and use the official SDK from application-owned tools.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified webhook ingress and application-owned API behavior to an existing Flue project with the [Stripe](https://stripe.com) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel stripe
```

## Overview

The Stripe blueprint creates `channels/stripe.ts` in your source root: a plain Hono sub-app that verifies each Stripe request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Stripe's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Stripe. Print it with `flue add channel stripe --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { stripe } from './channels/stripe.ts';

app.route('/channels/stripe', stripe);
```

With this mount, configure Stripe to deliver to these paths on your application's public URL:

```txt
/channels/stripe/webhook
```

## Configure

| Variable                | Purpose                                         |
| ----------------------- | ----------------------------------------------- |
| `STRIPE_WEBHOOK_SECRET` | **Required.** Verifies inbound deliveries.      |
| `STRIPE_SECRET_KEY`     | **Required.** Authenticates outbound SDK calls. |
