---
title: WhatsApp
description: Receive verified WhatsApp Business Cloud deliveries with a project-owned Fetch client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified WhatsApp Business Cloud webhook ingress with project-owned outbound WhatsApp access to an existing Flue project with the [WhatsApp](https://developers.facebook.com/docs/whatsapp/cloud-api) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel whatsapp
```

## Overview

The WhatsApp blueprint creates `channels/whatsapp.ts` in your source root: a plain Hono sub-app that verifies each WhatsApp request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through WhatsApp's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting WhatsApp. Print it with `flue add channel whatsapp --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { whatsapp } from './channels/whatsapp.ts';

app.route('/channels/whatsapp', whatsapp);
```

With this mount, configure WhatsApp to deliver to these paths on your application's public URL:

```txt
/channels/whatsapp/webhook
```

## Configure

| Variable                       | Purpose                                                                     |
| ------------------------------ | --------------------------------------------------------------------------- |
| `WHATSAPP_APP_SECRET`          | **Required.** Verifies signed inbound webhook bodies.                       |
| `WHATSAPP_VERIFY_TOKEN`        | **Required.** Verifies Meta's callback setup challenge.                     |
| `WHATSAPP_ACCESS_TOKEN`        | **Required.** Authenticates outbound Graph API calls.                       |
| `WHATSAPP_PHONE_NUMBER_ID`     | **Required.** Restricts handling to the configured phone number.            |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | **Optional.** Restricts handling by business account as application policy. |
