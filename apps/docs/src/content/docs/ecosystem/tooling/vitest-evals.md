---
title: Vitest Evals
description: Add repeatable agent evals to a Flue project with vitest-evals.
lastReviewedAt: 2026-07-21
---

## Quickstart

Add the [`vitest-evals`](https://vitest-evals.sentry.dev/docs) setup blueprint to an existing Flue project:

```sh
flue add tooling vitest-evals
```

The blueprint guides your coding agent through installing the test dependencies, creating a dedicated eval configuration, adapting Flue's public SDK to a `vitest-evals` harness, and writing a starter case for behavior already defined by your application.

## Overview

`vitest-evals` adds eval harnesses, judges, normalized reports, and CI reporting to Vitest. The Flue integration evaluates the same public HTTP boundary used by a deployed application rather than importing Flue runtime internals.

The generated harness:

- sends each eval case to a mounted agent through `@flue/sdk` (`createFlueClient({ url })`) and waits for the settled reply;
- gives each eval case a fresh agent instance id under the agent's mount URL;
- reads the instance's conversation with `view()` and projects it with `conversationMessages()`;
- records the reply text, token usage, cost, and tool calls in the normalized eval result;
- supports local servers and deployed applications through `FLUE_AGENT_URL`.

The blueprint does not mount an agent automatically. Confirm that `app.ts` mounts the agent with `createAgentRouter(...)` and that its authentication middleware is appropriate before evaluating it over HTTP.

## Run evals

Start the Flue application in one terminal:

```sh
pnpm exec vite dev
```

After the server is ready, run evals in another terminal:

```sh
pnpm run evals
```

The server process needs the application's normal model-provider credentials. To evaluate a deployment, point the harness at the agent's mount URL on that deployment:

```sh
FLUE_AGENT_URL=https://preview.example.com/agents/service-status pnpm run evals
```

Configure a token or request headers in the SDK client when the target is protected. Never commit provider or application credentials.

## Reports

The blueprint adds commands for compact terminal output, detailed tool and usage output, and a JSON artifact. Open the JSON report locally with:

```sh
pnpm exec vitest-evals serve vitest-results.json
```

The same artifact can be published by the `getsentry/vitest-evals` GitHub Action. Reports can contain prompts, outputs, tool arguments and results, errors, and application metadata; review retention and access requirements before uploading them.

## Next steps

See [Evals](/docs/guide/evals/) for designing cases, choosing deterministic assertions or judges, and understanding the harness. A complete runnable project is available in [`examples/vitest-evals`](https://github.com/withastro/flue/tree/main/examples/vitest-evals).
