---
title: Intercom
description: Receive verified Intercom notifications and use a workspace-bound official client from application-owned tools.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified webhook ingress and application-owned API behavior to an existing Flue project with the [Intercom](https://developers.intercom.com) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel intercom
```

## Overview

The Intercom blueprint creates `channels/intercom.ts` in your source root: a plain Hono sub-app that verifies each Intercom request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Intercom's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Intercom. Print it with `flue add channel intercom --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { intercom } from './channels/intercom.ts';

app.route('/channels/intercom', intercom);
```

With this mount, configure Intercom to deliver to these paths on your application's public URL:

```txt
/channels/intercom/webhook
```

## Configure

| Variable                 | Purpose                                                              |
| ------------------------ | -------------------------------------------------------------------- |
| `INTERCOM_CLIENT_SECRET` | **Required.** Verifies inbound notifications.                        |
| `INTERCOM_ACCESS_TOKEN`  | **Required.** Authenticates outbound API calls.                      |
| `INTERCOM_WORKSPACE_ID`  | **Required.** Restricts resource identity to one Intercom workspace. |
| `INTERCOM_REGION`        | **Optional.** Selects `us`, `eu`, or `au`; defaults to `us`.         |
