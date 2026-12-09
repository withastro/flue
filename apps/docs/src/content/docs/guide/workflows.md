---
title: Workflows
description: Drive agents from programs, including one-shot CLI runs and CI jobs, standalone scripts, the SDK, and durable workflows.
lastReviewedAt: 2026-07-21
---

A workflow is any script or program that runs an agent, such as a CI job, a cron script, or a multi-step orchestration. Flue has no workflow API of its own, and workflows use the same CLI, JavaScript API, and SDK as the rest of your application.

This guide covers one-shot `flue run` invocations, standalone scripts, the Flue Agent SDK, and durable workflows. To learn how to deploy an agent, see the [Deploy](/docs/guide/deploy/) guide.

## Choosing an approach

The right approach depends on where the code runs and what it needs back from the agent:

- [`flue run`](#flue-run) prompts a local agent from the terminal, which suits CI jobs.
- [The Flue JS API](#the-flue-js-api) runs and controls agents from a Node.js process, which suits local scripts and cron jobs.
- [The Flue Agent SDK](#the-flue-agent-sdk) talks to a deployed agent over HTTP.
- [Durable workflows](#durable-workflows) drive agents from a workflow engine whose steps survive interruption, which suits multi-step orchestration.

The approaches combine: a durable workflow uses the same `init()` API as a standalone Node.js script, and a CI job wraps the same `flue run` command you'd type in a terminal.

## `flue run`

The smallest workflow is a single [`flue run`](/docs/cli/run/) invocation. It loads the agent module in the local process, delivers one message, prints the final reply to stdout, and exits when the agent answers. The exit code reports success or failure.

```bash
flue run src/agents/triage.ts --message "Triage issue 17307." --id issue-17307
```

Everything except the reply streams to stderr, so stdout stays pipeable, and passing `--json` swaps the plain reply for a result envelope. That is enough to chain agents from a shell script:

```bash
summary=$(flue run src/agents/reporter.ts -m "Summarize yesterday's deploys." --json | jq -r .text)
flue run src/agents/notifier.ts -m "Post this summary to #eng: $summary"
```

Conversations persist between invocations in the project's [configured storage](/docs/guide/database/), so reusing an `--id` continues one conversation across runs.

The same command runs anywhere a CI job can run a shell step, which makes CI the simplest place to host a recurring workflow. Provider credentials come from the job's environment. A deterministic `--id` names the conversation, and `--request-id` names the message, so a retried job reads the original reply instead of sending the message a second time:

```yaml title=".github/workflows/triage.yml"
jobs:
  triage:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: >
          npx flue run src/agents/triage.ts
          --message "Triage issue #${{ github.event.issue.number }}."
          --id "issue-${{ github.event.issue.number }}"
          --request-id "triage-${{ github.event.issue.number }}"
          --json > triage.json
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

The envelope in `triage.json` carries the outcome, the reply, and the instance id for later steps to use. The [GitHub Actions](/docs/ecosystem/deploy/github-actions/) and [GitLab CI](/docs/ecosystem/deploy/gitlab-ci/) ecosystem pages cover the platform details.

See the [`flue run` reference](/docs/cli/run/) for agent selection, creation data, and the full flag list.

## The Flue JS API

When a workflow needs loops, error handling, or data structures, write a Node.js script instead. [`start()`](/docs/guide/building-agents/#standalone-scripts) boots the Flue runtime inside your own process, with no server and no `app.ts`, and `init()` returns a client for an agent instance. Its `dispatch()` delivers a message and resolves with its receipt, and `read()` waits for the reply:

```ts title="scripts/nightly.ts"
import { init } from '@flue/runtime';
import { sqlite, start } from '@flue/runtime/node';
import { Reporter } from '../src/agents/reporter.ts';

await using flue = await start({
  agents: [Reporter],
  db: sqlite('./data'),
});

const reporter = init(Reporter, { id: 'nightly-2026-07-17' });
const receipt = await reporter.dispatch('Produce the nightly report.');
const reply = await reporter.read(receipt);
console.log(reply.text);
```

`read()` resolves with the reply whatever the outcome, so a script checks `reply.status` (`done` or `unanswered`) and reads `reply.reason` for why it went unanswered. The `db` option decides whether instances outlive the script: omit it to keep them in memory for the life of the process, or pass a [storage](/docs/guide/database/) so a later run can continue the same conversation.

To see what the agent did on the way to its reply, `view()` returns the conversation with every tool call, the same Pi view the agent's HTTP surface serves. See the [Agent API reference](/docs/reference/agent-api/#init) for the rest of the client's surface.

## The Flue Agent SDK

The Flue Agent SDK connects to a deployed agent over HTTP, sending messages and reading replies. A client wraps one instance URL:

```ts title="scripts/audit-release.ts"
import { createFlueClient } from '@flue/sdk';

const conversation = createFlueClient({
  url: `https://example.com/agents/release-auditor/release-${version}`,
  token: process.env.FLUE_TOKEN,
});

const receipt = await conversation.dispatch({
  message: `Audit the ${version} rollout.`,
  requestId: `audit-${version}`,
});
const reply = await conversation.read(receipt);
if (reply.status !== 'done') throw new Error(`Audit ${reply.reason}`);
console.log(reply.text);
```

The SDK client is the same client `init()` returns, over HTTP: `dispatch()` resolves with a receipt once the message is stored, and `read()` resolves with the reply once the agent answers. A failed or aborted reply resolves too, so check its `status`. `read()` takes the receipt or its submission id, so a process that saved the receipt can pick up the reply later. Choose by where the agents live: use `start()` when your script runs the agents itself, and the SDK when they run in a deployment.

## Durable Workflows

Each message Flue stores reaches an outcome through crashes, restarts, and redeploys, as the [Durability](/docs/guide/durability/) guide describes. The script around the sends is ordinary code, so a script that dies between two dispatches runs again from its start. That suits a quick script and fails a multi-step orchestration that must finish once started.

A **durable workflow** is a hosted script whose steps save their results, so it can retry a failed step, resume a run that spans days, and survive restarts without losing its place. [Cloudflare Workflows](https://developers.cloudflare.com/workflows/), [Inngest](https://www.inngest.com/), and [Temporal](https://temporal.io/) are products built on this model, and Flue needs no special integration with any of them. Write the durable workflow on your platform of choice and call Flue from it like any other service.

In the examples below, the dispatch runs in its own workflow step, so the engine saves the receipt as soon as it exists, and a second step reads the reply. A completed dispatch step never sends again, and a read step that fails reads the same submission when retried instead of prompting again.

Splitting the work into two steps also splits any per-step time limit: a 20-minute step timeout becomes up to 40 minutes end-to-end. If the operation has one deadline, save it in the dispatch step's result and have the read step enforce the remainder.

### Example: Cloudflare Workflows

On Cloudflare, write the Workflow in the same Worker as your Flue application and call the `init()` client from steps:

```ts title="src/cloudflare.ts"
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { init } from '@flue/runtime';
import { Reviewer } from './agents/reviewer.ts';
import { collectFindings, fileReport } from './shared/nightly.ts';

type Params = { date: string };

export class NightlyReview extends WorkflowEntrypoint {
  async run(event: WorkflowEvent<Params>, step: WorkflowStep) {
    const findings = await step.do('collect findings', () => collectFindings(event.payload.date));

    const agent = init(Reviewer, { id: `nightly-${event.payload.date}` });

    const receipt = await step.do('dispatch review', () =>
      agent.dispatch({
        message: `Review these findings:\n${findings}`,
        requestId: `nightly-review-${event.payload.date}`,
      }),
    );

    const review = await step.do('read review', async () => {
      const reply = await agent.read(receipt);
      if (reply.status !== 'done') throw new Error(reply.reason);
      return { text: reply.text, data: reply.data };
    });

    await step.do('file report', () => fileReport(review));
  }
}
```

The class is exported from [`src/cloudflare.ts`](/docs/guide/cloudflare-target/#the-cloudflarets-entrypoint) and declared in the `exports` of `cloudflare.config.ts` with `exports.workflow({ name })`, plus a `bindings.workflow()` binding for the code that starts it. See the [Cloudflare target guide](/docs/guide/cloudflare-target/) for the rest of the platform details.

### Example: Inngest

In Inngest, the send goes inside a `step.run`. Call `init()` when the function runs inside your Flue application's process, or use the [Agent SDK](#the-flue-agent-sdk) when it runs as a separate service:

```ts title="src/inngest/nightly-review.ts"
import { init } from '@flue/runtime';
import { inngest } from './client.ts';
import { Reviewer } from '../agents/reviewer.ts';
import { fileReport } from '../shared/nightly.ts';

export const nightlyReview = inngest.createFunction(
  { id: 'nightly-review' },
  { event: 'reports/nightly.requested' },
  async ({ event, step }) => {
    const agent = init(Reviewer, { id: `nightly-${event.data.date}` });

    const receipt = await step.run('dispatch review', () =>
      agent.dispatch({
        message: 'Review the nightly findings.',
        requestId: `nightly-review-${event.data.date}`,
      }),
    );

    const review = await step.run('read review', async () => {
      const reply = await agent.read(receipt);
      if (reply.status !== 'done') throw new Error(reply.reason);
      return { text: reply.text, data: reply.data };
    });

    await step.run('file report', () => fileReport(review));
  },
);
```

The same pattern applies to other durable workflow engines. In Temporal, the dispatch and the read each go inside an activity.

### Reading after a crash

`read()` keeps no in-memory state. The reply is stored with the instance, so any process can read a submission later, and a submission that finished while the workflow was down resolves immediately. That is why the receipt gets its own step above: once the engine has saved it, every retry of the read step reads the same submission instead of prompting again.

One crash window remains inside the dispatch step itself: the message was stored, and the step died before the engine saved the receipt. The engine runs the step again, which sends again. The `requestId` covers this case. The second send returns the original submission's receipt, and the agent receives the message once.

## Next steps

- [Durability](/docs/guide/durability/): what happens to each message after it is stored.
- [Schedules](/docs/guide/schedules/): dispatch on a schedule, from inside the app or from an external scheduler.
- [`flue run`](/docs/cli/run/): the full CLI reference.
- [SDK overview](/docs/sdk/overview/): the client for deployed applications.
- [Deploy](/docs/guide/deploy/): hosting the application these workflows drive.
