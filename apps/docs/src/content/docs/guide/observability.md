---
title: Observability
description: Report background failures, read logs, track token usage, and inspect what an agent instance is doing.
lastReviewedAt: 2026-11-18
---

An agent runs in the background, often for many turns, with no caller waiting on each step. Flue gives you four ways to see what it is doing: failure reports for errors no caller receives, the instance logger, per-conversation token usage, and the conversation's own durable state, which records every run, input, and outcome. On Cloudflare, you can also turn on the Agents SDK's tracing.

## Report background failures

Some failures happen where no caller is waiting: a hook that throws during a run, a task that faults after repeated crashes, or a storage error that closes an instance. Flue prints these to the console as `[flue] <kind>: <error>`. To send them to an error tracker, register a handler with [`onReport()`](/docs/reference/agent-api/#onreport) in `app.ts`. It covers every agent instance on both targets:

```ts title="src/app.ts"
import * as Sentry from '@sentry/node';
import { onReport } from '@flue/runtime';

onReport((report) => {
  Sentry.captureException(report.error, { tags: { kind: report.kind } });
});
```

The handler receives Pi Durable's `Report`: the `error` and a `kind` such as `extension_error`, `task_faulted`, or `storage_failed`, which tells a bug in your own hook apart from a platform failure. [`onReport()`](/docs/reference/agent-api/#onreport) lists every kind.

## Logs

Tools and hooks receive a `log` with `info`, `warn`, and `error`. It writes to the console, and the model never sees it. Flue's own warnings, such as an invalid workspace skill, go to the same place.

Where console output ends up depends on the target. On Node.js it is the process's stdout and stderr, collected by whatever runs the process. On Cloudflare it appears in Workers Logs once the Worker enables them; see [Deploy Agents on Cloudflare](/docs/ecosystem/deploy/cloudflare/) for the `cloudflare.config.ts` setting.

## Token usage

Every conversation keeps a running total of its token usage and cost in Pi's `pi.usage` document, split by model and by tool. Read it from the conversation's view:

```ts title="src/app.ts"
import { init } from '@flue/runtime';
import type { UsageState } from '@earendil-works/pi-durable';
import { Support } from './agents/support.ts';

const view = await init(Support, { id: 'ticket-8472' }).view();
const usage = view.docs['pi.usage'] as UsageState | undefined;
for (const [model, total] of Object.entries(usage?.models ?? {})) {
  console.log(model, total.totalTokens, total.cost.total);
}
```

Cost comes from each model's per-million-token rates in the catalog. A tool that runs its own prompts through `harness.prompt()` also gets that call's usage on the result.

## Inspect a conversation

The conversation is its own audit trail. Its view, from [`GET /:id`](/docs/reference/http-protocol/#get-id) or a client's [`view()`](/docs/sdk/flue-client/#view), holds the newest entries and Pi's `pi.live` document: the run in progress, the current model request and its retries, and, after a run that ended without an answer, `runFailure` with the reason. Older entries page in through [`entries()`](/docs/sdk/flue-client/#entries).

A reply that did not complete settles `unanswered` with a `reason`, such as `model_error`, `turn_limit`, or `restart_limit`, and a `detail`. Calling code receives it from [`read()`](/docs/sdk/flue-client/#read), so it can log or alert on it like any other result.

## Trace runs on Cloudflare

On the Cloudflare target, the Agents SDK's `PiHarness`, which hosts each agent instance, can trace runs, model requests, and tool calls as OpenTelemetry GenAI spans. It is experimental in the SDK, and off unless you turn it on: export `piHarness` with a `tracing` option from `cloudflare.ts`, and Flue passes it through unchanged. See [Trace agent runs](/docs/guide/cloudflare-target/#trace-agent-runs).

## Next steps

- [`onReport()`](/docs/reference/agent-api/#onreport): every report kind and the handler's behavior.
- [Durability](/docs/guide/durability/): what each failure means for the instance's saved work.
- [Deploy](/docs/guide/deploy/): running agents in production on each target.
