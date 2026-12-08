---
title: Zendesk
description: Receive verified Zendesk events and use a ticket-bound Fetch client from application-owned tools.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified event-subscription ingress and application-owned Ticketing API behavior to an existing Flue project with the [Zendesk](https://developer.zendesk.com) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel zendesk
```

## Overview

The Zendesk blueprint creates `channels/zendesk.ts` in your source root: a plain Hono sub-app that verifies each Zendesk request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Zendesk's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Zendesk. Print it with `flue add channel zendesk --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { zendesk } from './channels/zendesk.ts';

app.route('/channels/zendesk', zendesk);
```

With this mount, configure Zendesk to deliver to these paths on your application's public URL:

```txt
/channels/zendesk/webhook
```

## Configure

| Variable                         | Purpose                                                               |
| -------------------------------- | --------------------------------------------------------------------- |
| `ZENDESK_WEBHOOK_SIGNING_SECRET` | **Required.** Verifies inbound event bodies.                          |
| `ZENDESK_ACCOUNT_ID`             | **Required.** Restricts events and resource identity to one account.  |
| `ZENDESK_WEBHOOK_ID`             | **Optional.** Restricts deliveries to one configured webhook.         |
| `ZENDESK_SUBDOMAIN`              | **Required.** Selects the account's Ticketing API origin.             |
| `ZENDESK_EMAIL`                  | **Required.** Identifies the API-token user for Basic authentication. |
| `ZENDESK_API_TOKEN`              | **Required.** Authenticates outbound Ticketing API requests.          |
