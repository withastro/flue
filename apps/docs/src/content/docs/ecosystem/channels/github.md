---
title: GitHub
description: Receive signed GitHub webhooks and use Octokit from application-owned tools.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified webhook ingress and application-owned API behavior to an existing Flue project with the [GitHub](https://github.com) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel github
```

## Overview

The GitHub blueprint creates `channels/github.ts` in your source root: a plain Hono sub-app that verifies each GitHub request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through GitHub's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting GitHub. Print it with `flue add channel github --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { github } from './channels/github.ts';

app.route('/channels/github', github);
```

With this mount, configure GitHub to deliver to these paths on your application's public URL:

```txt
/channels/github/webhook
```

## Configure

| Variable                | Purpose                                             |
| ----------------------- | --------------------------------------------------- |
| `GITHUB_WEBHOOK_SECRET` | **Required.** Verifies inbound deliveries.          |
| `GITHUB_TOKEN`          | **Required.** Authenticates outbound Octokit calls. |
