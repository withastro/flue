---
title: Schedules
description: Deliver input to your agents on a cron schedule, on Node.js and Cloudflare.
lastReviewedAt: 2026-07-21
---

A schedule delivers agent input at a fixed cadence: a cron trigger fires, and your code calls [`dispatch(...)`](/docs/guide/building-agents/#dispatch) with a message for an agent instance. Flue has no scheduler of its own, and each target pairs its cron mechanism with the same `dispatch(...)` call every other delivery uses.

This guide covers declaring a schedule on Node.js and Cloudflare, the message a fire delivers, choosing the conversation id, awaiting a run's result, and the operational behavior around missed fires, overlap, and durability.

## How a schedule works

A schedule has three parts:

1. **A trigger.** On Node.js, this is an in-process cron library in `app.ts`. On Cloudflare, it is a Worker Cron Trigger. On managed platforms, it is the platform's own cron service calling your HTTP surface.
2. **A delivery.** The trigger's callback calls `dispatch(agent, { id, message })`. Dispatch resolves when the message is stored for the agent instance and does not wait for the model to run. Because dispatch addresses the registered agent function directly, a scheduled agent needs no HTTP mount (see [Dispatch-only agents](/docs/guide/routing/#dispatch-only-agents)).
3. **An instance.** The `id` you pass names the agent instance that receives every fire. Whether that is one continuing conversation or a fresh one per run is a design choice covered [below](#choosing-the-instance-id).

The agent itself is ordinary, and nothing in the agent function marks it as scheduled:

```ts title="src/agents/reporter.ts"
'use agent';
import { useModel } from '@flue/runtime';

export function Reporter() {
  useModel('anthropic/claude-sonnet-4-6');
  return 'Complete scheduled tasks autonomously.';
}
```

When the scheduled work involves steps your application controls, such as reading a data source, writing a report, or calling an external API, put those steps in a [tool](/docs/guide/tools/) so they behave the same way on every fire.

## Scheduling on Node.js

On the Node target, the server process is long-lived, so an in-process cron library in `app.ts` module scope is the simplest trigger. The [`croner`](https://www.npmjs.com/package/croner) package is what Flue's own example uses:

```ts title="src/app.ts"
import { dispatch } from '@flue/runtime';
import { Cron } from 'croner';
import { Hono } from 'hono';
import { Reporter } from './agents/reporter.ts';

const app = new Hono();

new Cron(
  '0 9 * * *',
  {
    timezone: 'America/New_York',
    protect: true,
    catch: (error) => console.error('Scheduled dispatch failed', error),
  },
  async () => {
    await dispatch(Reporter, {
      id: 'daily-summary',
      message: {
        kind: 'signal',
        type: 'schedule',
        body: 'Review recent activity and prepare the daily summary.',
        attributes: { scheduledAt: new Date().toISOString() },
      },
    });
  },
);

export default app;
```

The `Cron` instance is created when the module loads, so the schedule starts with the server: `node dist/server.mjs` in production and `vite dev` during development. Because it also fires under `vite dev`, gate construction on an environment variable when development fires are unwanted. An in-process schedule also runs in every replica of the server, so with more than one replica, gate the trigger to a single replica or move it to a platform scheduler.

Cadence and timezone belong to the cron library. Croner takes a standard five-field cron pattern (with an optional seconds field), an IANA `timezone` option, `protect: true` to skip a fire while the previous callback is still running, and a `catch` handler for callback errors. Any in-process scheduler works the same way, and the only Flue-specific part is the `dispatch(...)` call.

A runnable version of this pattern is available in [`examples/node-schedules`](https://github.com/withastro/flue/tree/main/examples/node-schedules).

## Scheduling on Cloudflare

On the Cloudflare target, the Worker is not a long-lived process, so the platform owns the trigger. Declare the cadence as a [Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/) in `cloudflare.config.ts`:

```ts title="cloudflare.config.ts"
import { defineConfig, triggers } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    triggers: [triggers.scheduled({ schedule: '0 9 * * *' })],
  },
});
```

Cloudflare evaluates cron expressions in **UTC** and has no timezone option.

The fire arrives as a Worker [`scheduled` event](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/). Add the handler to the default export of [`src/cloudflare.ts`](/docs/guide/cloudflare-target/#the-cloudflarets-entrypoint), which Flue merges into the generated Worker entry, and call `dispatch(...)` inside it:

```ts title="src/cloudflare.ts"
import { dispatch } from '@flue/runtime';
import { Reporter } from './agents/reporter.ts';

export default {
  async scheduled(controller) {
    await dispatch(Reporter, {
      id: 'daily-summary',
      message: {
        kind: 'signal',
        type: 'schedule',
        body: 'Review recent activity and prepare the daily summary.',
        attributes: {
          cron: controller.cron,
          scheduledAt: new Date(controller.scheduledTime).toISOString(),
        },
      },
    });
  },
};
```

`dispatch(...)` works in a `scheduled` handler the same way it does in an HTTP route: it needs no mount, bypasses HTTP middleware, and stores the message in the agent's Durable Object before resolving. A Worker has one `scheduled` handler, and when `crons` lists several patterns, `controller.cron` identifies which one fired.

## What a fire delivers

A scheduled fire is a structured event, so deliver it as a `kind: 'signal'` message: a caller-defined `type`, the instruction in `body`, and flat string metadata in `attributes`. The signal renders into the model conversation as an XML-tagged block:

```
<signal type="schedule" scheduledAt="2026-07-17T13:00:00.000Z">
Review recent activity and prepare the daily summary.
</signal>
```

Hooks and tools read the same delivery in code with `useDelivery()`, so a tool can use `attributes` values directly instead of relying on the model to repeat them. The full `DeliveredMessage` shape, including the `tagName` override, is documented in the [Agent API reference](/docs/reference/agent-api/).

## Choosing the instance id

The `id` decides what a fire means to the agent:

- **A fixed id** (`'daily-summary'`) makes every fire continue one conversation. The agent sees its previous runs and keeps [persistent state](/docs/guide/agent-hooks/#persisted-state) across them.
- **An id per fire** (`` `daily-${isoDate}` ``) makes each fire create a fresh instance with bounded context. Pair it with `initialData` to seed the new instance.

A fixed id suits recurring work that builds on its own history, since the agent can compare today against yesterday without fetching yesterday's data again. Per-fire ids suit independent runs where an ever-growing transcript is a cost, and they leave each run individually inspectable.

## Awaiting a scheduled run

`dispatch(...)` resolves without waiting for the agent's answer. When the schedule needs the result, for example to post a summary to Slack, use the client `init()` returns: `dispatch()` stores the message and resolves with a receipt, and `read()` waits for the reply. It works inside a cron callback in `app.ts` and in a `scheduled` handler alike:

```ts
import { init } from '@flue/runtime';
import { Reporter } from './agents/reporter.ts';

const reporter = init(Reporter, { id: `daily-${isoDate}` });
const receipt = await reporter.dispatch('Review recent activity and prepare the daily summary.');
const reply = await reporter.read(receipt);
if (reply.status === 'done') await postSummary(reply.text);
```

The `read()` promise is not itself durable. If the process dies during the await, the agent still finishes, and the code after the `await` never runs. Side effects that must not be lost belong inside the agent, in a tool call. For orchestration that must survive crashes, see [Workflows](/docs/guide/workflows/#durable-workflows).

For schedules that live outside a Flue application, such as a standalone cron script on another machine, boot the runtime with [`start()`](/docs/guide/building-agents/#standalone-scripts) and use the same client.

## External schedulers

When the platform provides cron as a service, such as Fly scheduled Machines, Render cron jobs, or Railway cron schedules, trigger the deployed application over HTTP instead of running a second process. The scheduler `POST`s a signal to the mounted [instance URL](/docs/guide/routing/#the-instance-url):

```http title="Platform cron → deployed application"
POST /agents/reporter/daily-summary HTTP/1.1
Content-Type: application/json
Authorization: Bearer <scheduler-token>

{
  "message": {
    "kind": "signal",
    "type": "schedule",
    "body": "Review recent activity and prepare the daily summary."
  }
}
```

The server responds `202` once the message is stored, like `dispatch(...)`. This path requires the agent to be mounted, and a mounted agent has no built-in authentication, so put the mount behind middleware that verifies the scheduler's credential, as described in [Protecting your agents](/docs/guide/routing/#protecting-your-agents). The [Fly](/docs/ecosystem/deploy/fly/), [Render](/docs/ecosystem/deploy/render/), and [Railway](/docs/ecosystem/deploy/railway/) deploy pages cover each platform's scheduler and its limits.

## One-shot runs from CI

A scheduler that can run a command, such as cron itself, a CI pipeline, or GitHub Actions, can drive the same agent with [`flue run`](/docs/cli/run/) instead of a live server:

```bash
flue run src/agents/reporter.ts \
  --message "Review recent activity and prepare the daily summary." \
  --id "daily-$(date +%F)"
```

Each invocation compiles the agent module locally, delivers one `kind: 'user'` message, prints the reply to stdout, and exits. The dated `--id` gives each day its own conversation, and a reused `--id` continues one conversation across invocations.

## Operational behavior

### Missed fires

An in-process Node scheduler fires only while the server is running. Fires during downtime or a deploy are skipped, and cron libraries do not replay them on restart. If a fire must not be lost to a restart, use a platform scheduler (a Cloudflare Cron Trigger or an [external scheduler](#external-schedulers)), which fires regardless of your process, or track the last completed run yourself and catch up at startup.

On Cloudflare, the platform invokes the `scheduled` handler on cadence with no traffic required. Nothing is stored until `dispatch(...)` resolves, so a handler that throws before then delivers nothing for that fire. Keep the handler small: dispatch and return.

### Overlap

Deliveries to one instance never run concurrently. A message that arrives while the agent is working waits for the current response to finish, then gets its own. Overlapping fires against a fixed id therefore queue behind each other and cannot run the agent twice at once. Croner's `protect: true` also skips a fire while the previous callback is still executing, which matters when the callback waits for a reply. Ids per fire are independent instances and do run concurrently.

### Durability

`dispatch(...)` resolves once the message is stored, and what that guarantees depends on the storage. On Node.js with the in-memory default, stored messages last only as long as the process, so configure a durable [database](/docs/guide/database/) for messages to survive a restart. On Node.js, interrupted work resumes on the instance's next request or dispatch, so a fixed-id schedule's next fire also resumes the previous one. On Cloudflare, the Durable Object resumes interrupted work on its own. Interrupted work can run again, so design a scheduled agent's external side effects to be idempotent. [Durability](/docs/guide/durability/) covers recovery on each target.

## Next steps

- [Agents](/docs/guide/building-agents/#dispatch): the `dispatch(...)` walkthrough and standalone `start()` scripts.
- [Agent API](/docs/reference/agent-api/): receipts, conditional sends, and the full `DeliveredMessage` shape.
- [Routing](/docs/guide/routing/#dispatch-only-agents): dispatch-only agents and protecting mounted instance URLs.
- [Durability](/docs/guide/durability/): how stored work recovers on each target.
- [Channels](/docs/guide/channels/): the same signal-delivery pattern driven by provider webhooks instead of cron.
