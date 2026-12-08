---
title: Shopify
description: Receive verified Shopify webhooks and use a shop-bound Admin GraphQL client from application-owned tools.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified Shopify webhook ingress and application-owned Admin GraphQL behavior to an existing Flue project with the [Shopify](https://shopify.dev) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel shopify
```

## Overview

The Shopify blueprint creates `channels/shopify.ts` in your source root: a plain Hono sub-app that verifies each Shopify request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Shopify's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Shopify. Print it with `flue add channel shopify --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { shopify } from './channels/shopify.ts';

app.route('/channels/shopify', shopify);
```

With this mount, configure Shopify to deliver to these paths on your application's public URL:

```txt
/channels/shopify/webhook
```

## Configure

| Variable                         | Purpose                                                               |
| -------------------------------- | --------------------------------------------------------------------- |
| `SHOPIFY_CLIENT_SECRET`          | **Required.** Verifies inbound request bodies.                        |
| `SHOPIFY_PREVIOUS_CLIENT_SECRET` | **Optional.** Verifies deliveries during a secret-rotation overlap.   |
| `SHOPIFY_ADMIN_ACCESS_TOKEN`     | **Required.** Authenticates outbound Admin GraphQL requests.          |
| `SHOPIFY_SHOP_DOMAIN`            | **Required.** Binds the client and inbound tenancy check to one shop. |
