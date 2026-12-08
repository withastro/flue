# pi-durable-steps

Run-once steps for [Pi Durable](https://pi.dev) tools, tasks, and hooks.

Pi Durable gives every task a `memo`: a named cell that keeps the first value written to it until the task finishes. `createSteps` builds a step runner on it. `step.do(name, fn)` runs `fn` once, records what it returns, and on a later run of the same task returns the recorded value without calling `fn` again. A `replay: 'safe'` tool that Pi reruns after a crash skips the steps it already finished and continues from the first one that did not.

```sh
npm install pi-durable-steps
```

## Pi tool

```ts
import { defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { createSteps } from 'pi-durable-steps';

export const provisionWorkspace = defineTool({
  name: 'provision_workspace',
  description: 'Create a tenant and seed its default projects.',
  parameters: obj({ customerId: str() }),
  replay: 'safe',
  async execute(args, api, context) {
    const step = createSteps(api, context);
    const tenant = await step.do('create-tenant', () => billing.createTenant(args.customerId));
    for (const project of DEFAULT_PROJECTS) {
      await step.do(`seed:${project.name}`, () => projects.seed(tenant.id, project));
    }
    return { output: [{ type: 'text', text: JSON.stringify({ tenantId: tenant.id }) }] };
  },
});
```

`createSteps` takes anything with Pi's `memo`: a tool's `ToolExecutionApi`, a task phase's `TaskRuntime`, or a hook's `HookApi`.

## Flue tool

A [Flue](https://flueframework.com) tool declared with `replay: 'safe'` receives Pi's `memo` and the call's `context`, so it passes its own run context to `createSteps`:

```ts
import { defineTool } from '@flue/runtime';
import { createSteps } from 'pi-durable-steps';
import * as v from 'valibot';

export const provisionWorkspace = defineTool({
  name: 'provision_workspace',
  description: 'Create a tenant and seed its default projects.',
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

Flue's `memo` commits the tool's pending state writes before it stores a value, so a write made inside a finished step stays saved when a rerun skips that step.

## Rules

- **Exactly once recorded, at least once executed.** A crash after `fn` finishes but before its record lands runs `fn` again on the next run. Make effects idempotent, keyed on a stable id such as the task id or the step name.
- **Values are JSON.** A step's value must be JSON-serializable and is JSON-cloned, so the first run and a replay return the same shape. Keep values small and store large artifacts elsewhere with a pointer in the step. A step that returns `undefined` is recorded too.
- **Names identify the work.** Derive names deterministically (`seed:${project.name}`), not from counters or time. Reusing a name within one `createSteps` throws.
- **One `createSteps` per run.** Create it inside the tool, task phase, or hook invocation, from that invocation's `context`.
- **A throwing step records nothing.** The error propagates and the next run calls `fn` again.
- **Steps last as long as the task.** Pi drops a task's memos when it finishes, so a new tool call runs every step fresh.
- **Racing runs agree.** When two runs of one step race, both get the value recorded first.

## API

```ts
function createSteps(api: MemoApi, context: Context, options?: { prefix?: string }): Steps;

interface Steps {
  do<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
}
```

Each step is stored in a memo named `prefix + name`. The prefix defaults to `'step:'` and keeps steps apart from other memos: a task, its hooks, and Pi itself share one memo namespace.
