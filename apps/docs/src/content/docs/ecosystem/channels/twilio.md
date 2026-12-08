---
title: Twilio
description: Receive verified Twilio SMS and MMS webhooks with a project-owned Fetch client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified SMS and MMS webhook ingress and project-owned outbound messaging to an existing Flue project with the [Twilio](https://www.twilio.com/docs/messaging) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel twilio
```

## Overview

The Twilio blueprint creates `channels/twilio.ts` in your source root: a plain Hono sub-app that verifies each Twilio request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Twilio's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Twilio. Print it with `flue add channel twilio --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { twilio } from './channels/twilio.ts';

app.route('/channels/twilio', twilio);
```

With this mount, configure Twilio to deliver to these paths on your application's public URL:

```txt
/channels/twilio/status
/channels/twilio/webhook
```

## Configure

| Variable                       | Purpose                                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `TWILIO_ACCOUNT_SID`           | **Required.** Restricts inbound requests and identifies outbound API calls.                    |
| `TWILIO_AUTH_TOKEN`            | **Required.** Verifies inbound signatures and authenticates API calls.                         |
| `TWILIO_WEBHOOK_URL`           | **Required.** Supplies the exact public URL used for signature checks.                         |
| `TWILIO_PHONE_NUMBER`          | **Required for an address-based destination.** Binds an address-based destination.             |
| `TWILIO_MESSAGING_SERVICE_SID` | **Required for a Messaging Service destination.** Binds a Messaging Service destination.       |
| `TWILIO_STATUS_CALLBACK_URL`   | **Required when status callbacks are enabled.** Supplies the exact public status callback URL. |
