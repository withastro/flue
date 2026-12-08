---
title: Evals
description: Test agent behavior by running an agent against a live model and asserting on what it does.
lastReviewedAt: 2026-07-21
---

An **eval** is an automated test that runs an agent against a live model and asserts on its observable behavior: the reply it produces, the tools it calls, and the data it writes.

This guide covers what separates evals from ordinary tests, setting up an eval suite with Vitest, running the agent under test in-process and over HTTP, scoring results with assertions and judges, and running evals locally and in CI.

## What an eval is

An agent's behavior comes from its instructions, its model, and its tools together. The parts you wrote are ordinary code with ordinary tests: a [tool's](/docs/guide/tools/) `run` function is a plain function you can unit-test directly, with no model involved. Unit tests cannot cover the model's contribution, meaning whether the agent calls the right tool, follows its instructions, and produces a correct answer. Evals cover it by running the complete loop of instructions, model, and tools, and asserting on the outcome.

Two properties shape how evals are written:

- **Evals are nondeterministic.** The same input can produce different wording, a different tool order, and occasionally a different outcome. Assert on the behavioral contract, such as required tool calls, key facts in the reply, and the shape of structured data, instead of exact output strings.
- **Evals spend tokens and time.** Every case runs one or more live model requests. Evals therefore live in their own suite, with their own configuration, credentials, timeouts, and run cadence, separate from unit tests.

Flue has no dedicated eval framework. An eval is a [Vitest](https://vitest.dev) test that drives an agent through the same public surfaces every other caller uses, either an in-process `init()` client or the HTTP instance surface, and asserts on the result. The [vitest-evals](/docs/ecosystem/tooling/vitest-evals/) integration adds eval harnesses, judges, and CI reporting. See [below](#vitest-evals).

## Set up an eval suite

Keep evals in a dedicated Vitest configuration. Live-model tests need different file discovery, longer timeouts, and different credentials than unit tests, and a separate config lets each run independently:

```ts title="vitest.evals.config.ts"
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/evals/**/*.eval.ts'],
    testTimeout: 60_000,
  },
});
```

The `60_000` timeout replaces Vitest's 5-second default, which a single live model turn can exceed. Add a script so the suite runs with one command:

```json title="package.json"
{
  "scripts": {
    "evals": "vitest run --config vitest.evals.config.ts"
  }
}
```

Eval files live under `src/evals/` and are named for the capability or scenario they evaluate, such as `service-health.eval.ts` or `refund-policy.eval.ts`.

## Write an eval in-process

The most direct way to run an agent in a test is [`start()`](/docs/guide/building-agents/#standalone-scripts) from `@flue/runtime/node`, which boots the Flue runtime inside the test process with no server or build. The client `init()` returns then dispatches a message and reads the reply:

```ts title="src/evals/service-health.eval.ts"
import { init } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { afterAll, expect, it } from 'vitest';
import { ServiceStatus } from '../agents/service-status.ts';

const flue = await start({ agents: [ServiceStatus] });
afterAll(() => flue.stop());

it('reports the checkout service as operational', async () => {
  // No id: init() generates a fresh instance id for this case.
  const agent = init(ServiceStatus);
  const receipt = await agent.dispatch('Is the checkout service currently operational?');
  const reply = await agent.read(receipt);

  expect(reply.status).toBe('done');
  expect(reply.text).toContain('operational');
});
```

The eval uses the ordinary programmatic API:

- **A fresh instance per case.** `init(agent)` without an `id` addresses a new instance with a generated id, so cases stay independent. A case that evaluates conversation memory reuses one client and sends several `dispatch(...)` and `read(...)` pairs through it.
- **The reply is the assertion target.** `reply.text` is the final assistant text, and `reply.data` holds the latest value of each [`useDataWriter`](/docs/guide/agent-hooks/#sending-data-to-the-client) part, by name, which makes it the place to assert on structured results. `reply.status` is `unanswered` when the submission was not answered, with Pi's reason in `reply.reason`.
- **Full runtime behavior.** Hooks, replay-safe tools, and sandboxes work as they do in a server, because `start()` assembles the same runtime without an HTTP surface.

The reply carries the final text and data. To assert on the tool calls the model made, read the conversation with `agent.view()` and project it with `conversationMessages()` from `@flue/sdk`:

```ts
import { type AssistantConversationMessage, conversationMessages } from '@flue/sdk';

const messages = conversationMessages(await agent.view());
const toolsCalled = messages
  .filter((message): message is AssistantConversationMessage => message.type === 'assistant')
  .flatMap((message) => message.tools.map((tool) => tool.name));
expect(toolsCalled).toContain('get_service_status');
```

Three constraints apply. One process holds one Flue runtime, so call `start()` once per test file and stop it when the file finishes. Vitest's default isolation gives each test file its own worker, which keeps files from colliding. Provider credentials come from the test process environment (see [Provider credentials](/docs/guide/models/#provider-credentials)). The eval imports the agent module directly, so the module must load under plain Vitest. An agent that depends on imports the build resolves, such as a [`SKILL.md` import](/docs/guide/skills/#import-and-mount-a-skill), needs the Flue build and should be evaluated over HTTP instead.

## Evaluate over HTTP

An agent [mounted in `app.ts`](/docs/guide/routing/#mounting-an-agent) can be evaluated through its HTTP surface with the [Flue Agent SDK](/docs/sdk/overview/). This is the same boundary a deployed application serves, including your route middleware. A fresh instance is a fresh id appended to the mount URL:

```ts title="src/evals/service-health.eval.ts"
import {
  type AssistantConversationMessage,
  conversationMessages,
  createFlueClient,
} from '@flue/sdk';
import { expect, it } from 'vitest';

// The agent's mount URL from app.ts; point FLUE_AGENT_URL at a deployment.
const mountUrl = process.env.FLUE_AGENT_URL ?? 'http://127.0.0.1:5173/agents/service-status';

it('checks live service status before answering', async () => {
  const client = createFlueClient({ url: `${mountUrl}/eval-${crypto.randomUUID()}` });

  const receipt = await client.dispatch('Is the checkout service currently operational?');
  const reply = await client.read(receipt);
  expect(reply.status).toBe('done');
  expect(reply.text).toContain('operational');

  const messages = conversationMessages(await client.view());
  const toolsCalled = messages
    .filter((message): message is AssistantConversationMessage => message.type === 'assistant')
    .flatMap((message) => message.tools.map((tool) => tool.name));
  expect(toolsCalled).toContain('get_service_status');
});
```

The calls are the same as in-process: `init()` and `createFlueClient()` return the same client. `dispatch()` stores the message, `read()` returns the reply once the agent answers, and `view()` returns the finished conversation, including every tool call. `read()` resolves for failed replies too, so assert on `reply.status`. The eval process does not start the application, so run `vite dev` (or the built server) in another terminal, or set the URL to a deployed environment. When the route is protected, pass `token` or `headers` to `createFlueClient(...)`. See [Protecting your agents](/docs/guide/routing/#protecting-your-agents).

Choose a surface by what the eval should exercise:

- **In-process (`start()`)** exercises the agent itself, meaning its instructions, model, hooks, and tools, and needs provider credentials in the test environment.
- **HTTP (`@flue/sdk`)** exercises the agent plus `app.ts` routing and middleware, and needs a running dev server or deployment.

Both surfaces are public APIs, so they also work as the integration point for other eval libraries and hosted platforms. Drive the agent the same way and pass the result to your own scoring pipeline.

## vitest-evals

[`vitest-evals`](https://vitest-evals.sentry.dev/docs) extends Vitest with eval harnesses, LLM judges, normalized reports, and CI reporting. Add Flue's integration with a [blueprint](/docs/cli/add/):

```sh
flue add tooling vitest-evals
```

The blueprint creates the eval configuration and scripts from [above](#set-up-an-eval-suite) and generates `src/evals/harness.ts`, a harness that drives one agent instance per case through `@flue/sdk` and converts the reply, tool calls, and usage into the normalized `vitest-evals` result. Setup, generated files, and report commands are documented on the [vitest-evals ecosystem page](/docs/ecosystem/tooling/vitest-evals/), and a complete runnable project is available in [`examples/vitest-evals`](https://github.com/withastro/flue/tree/main/examples/vitest-evals).

Cases are written with `describeEval`, which binds the harness to a suite and hands each test a `run(...)` function:

```ts title="src/evals/service-health.eval.ts"
import { expect } from 'vitest';
import { describeEval, toolCalls } from 'vitest-evals';
import { createFlueAgentHarness } from './harness.ts';

const harness = createFlueAgentHarness({
  agentUrl: process.env.FLUE_AGENT_URL ?? 'http://127.0.0.1:5173/agents/service-status',
});

describeEval('service status agent', { harness }, (it) => {
  it('checks live service status before answering', async ({ run }) => {
    const result = await run('Is the checkout service currently operational?');

    expect(result.output).toContain('operational');
    expect(toolCalls(result).map((call) => call.name)).toContain('get_service_status');
  });
});
```

### Judges

Deterministic assertions cover exact contracts: required tools, prohibited tools, structured output, and stable content. For semantic behavior, such as factual consistency, tone, and policy adherence, `vitest-evals` provides **judges**, scorers that grade a result and fail the case below a threshold. LLM-backed judges run on a _judge harness_, the judge's own model connection, configured separately from the agent under evaluation:

```ts
import { expect } from 'vitest';
import { describeEval, FactualityJudge } from 'vitest-evals';

describeEval('service status agent', { harness, judgeHarness }, (it) => {
  it('reports status consistent with the reference answer', async ({ run }) => {
    const result = await run('Is the checkout service currently operational?');

    await expect(result).toSatisfyJudge(FactualityJudge(), {
      expected: 'The checkout service is currently operational.',
      threshold: 0.6,
    });
  });
});
```

`createJudge(...)` defines custom judges, deterministic or LLM-backed, and the built-in `FactualityJudge`, `ToolCallJudge`, and `StructuredOutputJudge` cover the common rubrics. Judge construction and judge-harness adapters are documented in the [vitest-evals docs](https://vitest-evals.sentry.dev/docs). Prefer deterministic assertions first and add a judge only where the behavior cannot be checked exactly.

## Run evals locally and in CI

Locally, in-process suites run with one command once provider credentials are in the environment:

```sh
pnpm run evals
```

HTTP suites also need a reachable target. Start the application in another terminal first, or set the suite's URL variable to a deployed environment:

```sh
FLUE_AGENT_URL=https://preview.example.com/agents/service-status pnpm run evals
```

In CI, an eval suite is an ordinary Vitest run. It exits non-zero when a case fails, so it gates a pipeline like any other test job. Keep it as a separate job from unit tests, since live-model runs are slower, spend tokens, and can fail without a code change. Run them on their own cadence, such as on merge, on a schedule, or on demand. Provider credentials come from CI secrets. For HTTP suites, either build and start the application inside the job or target a preview [deployment](/docs/guide/deploy/).

For reporting, the vitest-evals blueprint adds an `evals:json` script that writes a `vitest-results.json` artifact. Inspect it locally with `vitest-evals serve vitest-results.json`, or publish it from CI with the `getsentry/vitest-evals` GitHub Action. Reports can contain prompts, outputs, tool arguments and results, and errors, so review retention and access requirements before uploading them.

## Next steps

- [Vitest Evals](/docs/ecosystem/tooling/vitest-evals/): the blueprint, generated harness, and report commands.
- [Agents](/docs/guide/building-agents/#standalone-scripts): `start()` and standalone scripts, the same surface evals build on.
- [Agent API](/docs/reference/agent-api/): `init()` and `AgentReply`.
- [Agent SDK](/docs/sdk/flue-client/): `dispatch()`, `read()`, and `view()` on one instance.
