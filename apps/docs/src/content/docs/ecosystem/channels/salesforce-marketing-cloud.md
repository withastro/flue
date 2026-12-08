---
title: Salesforce Marketing Cloud
description: Receive verified Marketing Cloud Engagement ENS batches and compose a tenant-bound Fetch client.
lastReviewedAt: 2026-10-17
---

## Quickstart

Add verified Event Notification Service ingress and application-owned REST behavior to an existing Flue project with the [Salesforce Marketing Cloud Engagement](https://developer.salesforce.com/docs/marketing/marketing-cloud/guide/ens.html) blueprint. Run the following command in your terminal or coding agent of choice:

```sh
flue add channel salesforce-marketing-cloud
```

## Overview

The Salesforce Marketing Cloud Engagement blueprint creates `channels/salesforce-marketing-cloud.ts` in your source root: a plain Hono sub-app that verifies each Salesforce Marketing Cloud Engagement request, then passes verified deliveries to your agents with [`dispatch(...)`](/docs/guide/building-agents/#dispatch). The verification code lives in your project, so you can read and change it like any other route. Outbound calls go through Salesforce Marketing Cloud Engagement's API from application code, exposed to agents as narrow tools bound to the conversation.

The blueprint itself is the detailed reference: the full route code, the provider's payload and retry behavior, and how to test the integration without contacting Salesforce Marketing Cloud Engagement. Print it with `flue add channel salesforce-marketing-cloud --print`. See [Channels](/docs/guide/channels/) for how channel routes, dispatch, and agents fit together.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts title="src/app.ts"
import { salesforceMarketingCloud } from './channels/salesforce-marketing-cloud.ts';

app.route('/channels/salesforce-marketing-cloud', salesforceMarketingCloud);
```

With this mount, configure Salesforce Marketing Cloud Engagement to deliver to these paths on your application's public URL:

```txt
/channels/salesforce-marketing-cloud/events
```

## Configure

| Variable                                   | Purpose                                                                |
| ------------------------------------------ | ---------------------------------------------------------------------- |
| `SALESFORCE_MARKETING_CLOUD_SIGNATURE_KEY` | **Required.** Verifies inbound ENS batches.                            |
| `SALESFORCE_MARKETING_CLOUD_CALLBACK_ID`   | **Required.** Restricts and identifies the configured ENS callback.    |
| `SALESFORCE_MARKETING_CLOUD_REST_BASE_URL` | **Required.** Selects the tenant-specific Marketing Cloud REST origin. |
| `SALESFORCE_MARKETING_CLOUD_ACCESS_TOKEN`  | **Required.** Authenticates application-owned REST requests.           |
