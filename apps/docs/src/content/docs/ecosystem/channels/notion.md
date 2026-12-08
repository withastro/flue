---
title: Notion
description: Receive signed Notion webhook events and use the official client from application-owned tools.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified webhook ingress and application-owned API behavior to an existing Flue project with the [Notion](https://developers.notion.com) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel notion
```

## Overview

The Notion blueprint creates `channels/notion.ts` in your source root: a plain Hono sub-app that verifies each Notion request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Notion's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Notion. Print it with `flue add channel notion --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { notion } from './channels/notion.ts';

app.route('/channels/notion', notion);
```

With this mount, configure Notion to deliver to these paths on your application's public URL:

```txt
/channels/notion/webhook
```

## Configure

| Variable                            | Purpose                                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| `NOTION_WEBHOOK_VERIFICATION_TOKEN` | **Required after initial verification.** Verifies recurring webhook events after setup. |
| `NOTION_TOKEN`                      | **Required.** Authenticates outbound API calls.                                         |
