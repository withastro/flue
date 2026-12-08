---
title: E2B
description: Connect a Flue agent to an E2B Linux sandbox.
lastReviewedAt: 2026-07-21
---

The E2B adapter adapts an initialized E2B sandbox from the `e2b` package into Flue's sandbox interface. Use it for provider-managed Linux execution when an agent needs shell commands and workspace files outside the application host.

## Quickstart

Add provider-managed Linux sandbox capability to an existing Flue project with the [E2B](https://e2b.dev) blueprint. Run the following command in your terminal or coding agent of choice:

```bash
flue add sandbox e2b
```

## Overview

The blueprint installs `e2b` when needed and creates `sandboxes/e2b.ts` in your source-root. That file adapts an E2B sandbox that your application has already created; it does not create, retain, or close provider resources.

```ts title="<source-root>/sandboxes/e2b.ts (abridged)"
// flue-blueprint: sandbox/e2b@2
import { sandboxFromDriver } from '@flue/runtime';
import type { SandboxDriver, SandboxFactory, ExecutionEnv, FileStat } from '@flue/runtime';
import type { Sandbox as E2BSandbox } from 'e2b';

class E2BSandboxDriver implements SandboxDriver {
  constructor(private sandbox: E2BSandbox) {}

  /* Implements file reads, writes, stat, listing, and mkdir with sandbox.files. */

  /* Omits rm; Flue runs it through exec(). */

  /* Implements exec() with sandbox.commands.run(), forwarding timeoutMs unchanged
     and returning a non-zero exit (CommandExitError) as a result. */
}

export function e2b(sandbox: E2BSandbox): SandboxFactory {
  return {
    async createSandbox(request): Promise<ExecutionEnv> {
      const sandboxCwd = '/home/user';
      const driver = new E2BSandboxDriver(sandbox);
      return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
    },
  };
}
```

Pass an initialized E2B `Sandbox` to `e2b(...)`, then return the factory from the agent's `useSandbox(() => ..., [])` function. Flue resolves workspace paths from `/home/user`, exposes E2B's files and commands through session operations, forwards command timeouts in milliseconds, and reports only the file metadata E2B exposes. E2B's remove API has no recursive or force controls, so Flue runs `rm` in the sandbox's shell. Your application remains responsible for sandbox configuration and lifecycle.

## Configure

| Variable      | Purpose                                        |
| ------------- | ---------------------------------------------- |
| `E2B_API_KEY` | **Required** — Authenticates with the E2B API. |

| Requirement                    | Purpose                                                                     |
| ------------------------------ | --------------------------------------------------------------------------- |
| `e2b` package                  | **Required** — Provides the initialized E2B sandbox adapted by Flue.        |
| Provider-managed Linux sandbox | **Required** — Supplies the command and filesystem environment.             |
| Application-owned lifecycle    | **Required** — Creates the sandbox and closes or retains it as appropriate. |

## Integration shape

```ts
import { Sandbox } from 'e2b';
import { useModel, useSandbox } from '@flue/runtime';
import { e2b } from '../sandboxes/e2b';

export function Assistant() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(
    () => ({
      // With `[]` deps, the factory is created once per agent instance, so
      // the E2B sandbox is created on first use, not on every render.
      async createSandbox(options) {
        const sandbox = await Sandbox.create();
        return e2b(sandbox).createSandbox(options);
      },
    }),
    [],
  );
}
```

Select templates, timeouts, network access, secret exposure, and resource reuse through your application and provider policy. Flue adapts the active environment; it does not choose provider retention for you.

See [Sandboxes](/docs/guide/sandboxes/) and [Sandbox Adapter API](/docs/reference/sandbox-api/).
