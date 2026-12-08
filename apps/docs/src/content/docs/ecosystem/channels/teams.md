---
title: Microsoft Teams
description: Receive authenticated Teams activities and use a project-owned Bot Connector client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add authenticated Microsoft Teams Bot Connector activities and project-owned outbound messaging to an existing Flue project with the [Microsoft Teams](https://www.microsoft.com/microsoft-teams) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel teams
```

## Overview

The Microsoft Teams blueprint creates `channels/teams.ts` in your source root: a plain Hono sub-app that verifies each Microsoft Teams request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through the Bot Connector API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Microsoft Teams. Print it with `flue add channel teams --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { teams } from './channels/teams.ts';

app.route('/channels/teams', teams);
```

With this mount, configure Microsoft Teams to deliver to these paths on your application's public URL:

```txt
/channels/teams/activities
```

## Configure

| Variable             | Purpose                                              |
| -------------------- | ---------------------------------------------------- |
| `TEAMS_APP_ID`       | **Required.** Constrains the inbound JWT audience.   |
| `TEAMS_TENANT_ID`    | **Required.** Constrains activity tenant identity.   |
| `TEAMS_APP_PASSWORD` | **Required.** Authenticates outbound OAuth requests. |
