---
title: Durability
description: What survives crashes, restarts, and redeploys, and how interrupted agent work resumes.
lastReviewedAt: 2026-07-21
---

Durability is how Flue keeps an agent's work through process crashes, restarts, and redeploys. Every agent instance runs on [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable), which saves each step of the instance's work to its storage as it happens, so a restarted process continues from the last saved step. Where that storage lives is covered in the [Database](/docs/guide/database/) guide.

This guide covers submissions, what resumes after an interruption, replay-safe tools and delegated tasks, persisted state, recovery on each target, and what Flue deliberately leaves out of durable storage.

## Submissions

Every message that reaches an agent is stored as a **submission** before any model work begins. That includes a direct HTTP prompt, a [`dispatch(...)`](/docs/guide/building-agents/#dispatch) call, an `init()` client's `dispatch(...)`, a [channel](/docs/guide/channels/) delivery, and a [scheduled](/docs/guide/schedules/) trigger. The `202` response and the dispatch receipt both mean the submission is stored.

Each submission settles once, as Pi records it: `done` when the agent answered it, or `unanswered` with a reason such as `aborted`. The reply records that outcome, so anything waiting on the work sees it even after reconnecting. [`read()`](/docs/sdk/flue-client/#read) returns the reply with its `status`, on an SDK client and on an `init()` client alike.

A message that arrives while the agent is busy waits for the current response to finish, then gets its own response. A sender that wants the agent to read the message right away passes `whenBusy: 'steer'`: the message joins the work in progress after the current round of tool calls, and the agent reads it before its next model request. Several waiting messages are placed one at a time, oldest first. Messages are never lost while the agent is busy.

A sender that may retry should pass a `requestId`. A second send with the same key returns the original submission's receipt, so a retried webhook or script doesn't deliver the same message twice.

Aborting an instance, with `POST /:id/abort` or the SDK's `abort()`, stops its current work and withdraws its queued messages. Each affected submission settles `unanswered` with reason `aborted`. To withdraw one queued message without touching the running response, call `abortSubmission()` (`POST /:id/submissions/:submissionId/abort`) with its receipt.

## What resumes after an interruption

Pi Durable runs an agent's work as tasks: each model request is one task, and each tool call is another. A task saves its progress to storage as it goes. When a process stops in the middle of the work, the tasks it was running stay pending, and the next process to open the instance continues them:

- **A model request** that was in progress when the process died counts as a failed attempt under the [retry policy](/docs/reference/agent-hooks-api/#conversationretrypolicy) and is made again after its backoff. With no retry left, the run ends and its messages settle `unanswered` with reason `interrupted`. Streamed output is saved at most about a second after it arrives, so a crash loses up to about a second of streamed text. A request cut off by a graceful shutdown is made again without counting an attempt.
- **A tool call that finished** keeps its saved result and never runs again.
- **An ordinary tool call that was running** is not run again, because the runtime can't know which of its side effects already happened. The call settles as an error result that tells the model it was interrupted, along with any output it had produced, and the model continues from there.
- **A [replay-safe tool](#replay-safe-tools) call that was running** runs again, reading the memos its earlier run saved.
- **A [delegated task](#delegated-tasks)** resumes in its own child conversation.

Work that keeps getting cut off ends instead of starting over forever. A task interrupted five times in a row without saving progress ends: a tool call settles as an error result the model reads, and a model request ends its run with its messages `unanswered` and reason `restart_limit`. Send the message again to retry the work.

A transient provider error, such as a rate limit or an outage, is retried with backoff. A request the provider rejects because the context is too long triggers a [compaction](/docs/guide/models/#compaction) and one retry.

Work that was saved never runs again. Work that was interrupted before it was saved runs again on the next attempt, which includes your [event hook](/docs/guide/agent-hooks/#event-hooks) callbacks. An external side effect inside one, such as an email or a page, may occasionally happen twice. Guard anything that must not repeat with [persistent state](#persisted-state) or application-level idempotency.

## Replay-safe tools

An ordinary tool call interrupted mid-run settles as an interrupted error. For work that must complete, such as a payment, a provisioning job, or a multi-step sync, declare the tool with Pi's `replay: 'safe'`. Recovery runs the call again instead of marking it interrupted, and its `run` receives Pi's `memo` to save values the rerun reads back. The [`pi-durable-steps`](https://www.npmjs.com/package/pi-durable-steps) package builds run-once steps on it:

```ts title="src/tools/provision-workspace.ts"
import { defineTool } from '@flue/runtime';
import { createSteps } from 'pi-durable-steps';
import * as v from 'valibot';
import { billing, projects, DEFAULT_PROJECTS } from '../shared/provisioning.ts';

export const provisionWorkspace = defineTool({
  name: 'provision_workspace',
  description: 'Create the customer tenant, then seed each default project.',
  input: v.object({ customerId: v.string() }),
  replay: 'safe',
  async run(ctx) {
    const step = createSteps(ctx, ctx.context);
    const tenant = await step.do('create-tenant', () => billing.createTenant(ctx.data.customerId));
    for (const project of DEFAULT_PROJECTS) {
      await step.do(`seed:${project.name}`, () => projects.seed(tenant.id, project));
    }
    return JSON.stringify({ tenantId: tenant.id });
  },
});
```

Each finished step saves its returned value in a memo. On recovery the whole call runs again, finished steps return their saved values without running, and execution continues from the first step that never finished. The model sees only the tool's final result. Memos belong to one tool call, so a new invocation of the tool runs every step fresh.

A step can run more than once. A crash between a step's function finishing and its value being saved runs that step again, so steps around external effects should each be idempotent.

The [Tools guide](/docs/guide/tools/#replay-safe-tools) covers writing replay-safe tools in more detail.

## Delegated tasks

A [subagent](/docs/guide/subagents/) task runs in a child conversation owned by the `task` call, stored with the instance. A crash mid-task loses none of the child's saved progress. On recovery, the `task` call finds the child conversation it already created and waits for the child to finish, and the child resumes under the same rules described above. The child's final answer becomes the `task` call's result.

Aborting the parent's work aborts its delegated tasks too.

## Persisted state

[`usePersistentState`](/docs/guide/agent-hooks/#persisted-state) values are stored with the instance, which is why state survives restarts for the life of the instance. A write made in a tool is saved when the tool finishes, whether it returns or fails, and a write made in `useAgentStart` is saved before the message is placed in the conversation. A replay-safe tool also saves its writes before each memo it saves, so they stay saved when a rerun after a restart skips the work that memo records. On Cloudflare, all of an instance's state is stored as one record of at most 8,323,072 bytes; writes that would take it over are not saved, and the tool call or hook that made them fails (see [Limits](/docs/reference/agent-behavior/#limits)). Keep large data elsewhere and store a reference.

A tool's writes and its result are saved separately, writes first. A crash or abort before the result leaves the writes saved while the call settles as interrupted, and the model may call the tool again, or a replay-safe tool runs again on recovery and repeats the writes it makes outside finished steps. Prefer writes that land the same way twice, such as setting a value, over increments like `setCount((n) => n + 1)`, which count the call again.

Data writes from [`useDataWriter`](/docs/guide/agent-hooks/#sending-data-to-the-client) are saved with the tool call while it runs. A crash mid-call keeps the values saved before it while the call settles as interrupted. A replay-safe tool that runs again on recovery reports from scratch: its data shows only what the rerun writes, so a value written only inside a finished step it skips is gone. Write progress outside steps, or again after them.

Persistent state works as a guard for callbacks that may run more than once. Set a `sent` flag in the same tool or hook that sent the email, after the send, and check it before sending. A flag saved without its tool's result still records that the email went out.

## Recovery by target

Pi Durable makes the same recovery decisions on both targets. The targets differ in which process owns an instance and when interrupted work resumes.

Interrupted work resumes only with the agent's instructions and tools. When the agent function throws as an instance with interrupted work opens, the instance does not open: requests to it fail with a 500 `agent_render_failed`, and the work stays pending until a deploy fixes the agent.

### Node.js recovery

On Node.js, your server process opens an instance's storage the first time the instance receives a request or a dispatched message, and keeps it open while the instance has requests, event streams, running work, or queued messages. After ten minutes with none of them, the instance closes until its next request or dispatch. Interrupted work resumes when the instance is opened again, so after a restart, an instance continues its interrupted work on its next request or dispatch. Instances nobody contacts stay pending until someone does.

Deployments on Node.js have two requirements:

- **Durable storage.** With the in-memory default, a restart loses every instance. Recovery across restarts needs a durable storage in [`db.ts`](/docs/guide/database/).
- **One process per instance.** A shared backend lets a replacement process continue an instance, and two processes with the same instance open at once are unsafe. Route each instance to a single owner process, or run a single process.

See the [Node.js target guide](/docs/guide/node-target/#state-and-durability) for the rest of the target's behavior.

### Cloudflare recovery

On Cloudflare, every agent instance is a Durable Object with its own SQLite storage, so the platform guarantees one live owner per instance. When the object starts, after an eviction, a code deploy, or a platform reset, it resumes the work the previous run left unfinished. While work is pending, the object keeps a wake scheduled, so interrupted work resumes even when no new request arrives. After a deploy fixes an agent that threw on resume, the next request to the instance resumes its pending work. See the [Cloudflare target guide](/docs/guide/cloudflare-target/#durable-agent-execution) for the target's execution model.

## What is deliberately not durable

### Keep workspace state separate

Instance storage does not hold sandbox files. The [virtual sandbox](/docs/guide/sandboxes/#the-virtual-sandbox) lives in memory, so files written to it are gone after a restart, including files an interrupted tool call wrote before the restart.

Workspace persistence is a separate choice from conversation persistence. A durable workspace comes from a [sandbox adapter](/docs/guide/sandboxes/#remote-sandboxes) that keys the provider workspace on the agent instance id, so every submission, including one resumed after a restart, resolves back to the same filesystem. Keep knowledge the agent must not lose in [persistent state](#persisted-state), and keep files that must last in a durable workspace.

### In-flight local promises

The promise returned by an awaited read, such as `read(...)` on an `init()` client in a script or an SDK client in an application, is not itself durable. If the awaiting process exits, the stored submission is unaffected, and only the local promise is gone. To pick it up again, save the `DispatchReceipt` that `dispatch(...)` returned, for example as a workflow step's result, and call `read(receipt)` from any process. If the submission already finished, it resolves immediately. For standalone scripts using [`start()`](/docs/guide/building-agents/#standalone-scripts), the `db` option decides whether instances outlive the script.

### Code outside the agent

Flue does not checkpoint arbitrary TypeScript and resume a function from its last completed line. Inside an agent, a [replay-safe tool](#replay-safe-tools) gives application work resumable checkpoints through Pi's `memo`. The endpoint, script, or cron job that drives the agent sits outside it, so use the workflow engine your platform provides (Cloudflare Workflows, Inngest, or plain re-runs) and treat Flue like any other service you call from it. The [Workflows](/docs/guide/workflows/) guide shows these patterns.

### External side effects

Flue saves that a tool ran and what it returned, and the effect itself lives in your systems: a payment API call, a row written to your application's database, or a message posted to Slack. Recovery never re-runs an interrupted ordinary tool call, and event hooks or replay-safe tool steps can still run twice. Design external effects to be idempotent, key them on stable ids like the tool's `taskId` or step names, and guard one-time actions with persistent state.

## Next steps

- [Database](/docs/guide/database/): configure the storage recovery depends on.
- [Tools](/docs/guide/tools/#replay-safe-tools): writing replay-safe tools with `memo` and `pi-durable-steps`.
- [Subagents](/docs/guide/subagents/): delegated tasks and what a child conversation inherits.
- [Agent API](/docs/reference/agent-api/): agent statics and the event hook contracts.
- [Node.js](/docs/guide/node-target/) and [Cloudflare](/docs/guide/cloudflare-target/): target-specific runtime behavior.
