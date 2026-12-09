---
title: Floo
description: Connect a Flue agent to an application-owned Floo sandbox.
lastReviewedAt: 2026-12-08
---

The Floo adapter adapts an already-initialized Floo sandbox into Flue's sandbox interface. Use it when a Node-hosted application needs a provider-managed Linux environment with filesystem and shell operations, where the sandbox's files live in a workspace that needs no machine and a micro-VM attaches only while a command runs.

## Quickstart

Add provider-managed Linux sandbox capability to an existing Flue project with the [Floo](https://getfloo.com) blueprint. Run the following command in your terminal or coding agent of choice:

```bash
flue add sandbox floo
```

## Overview

The blueprint creates `sandboxes/floo.ts` in your source-root. That file adapts a Floo sandbox that your application has already created; it does not choose its image, identity, retention, or cleanup policy.

Floo's published SDK today is the Python package `floo-sandbox` on PyPI, which exposes a Modal-compatible `Sandbox` API. There is no official TypeScript SDK yet, so the adapter imports no Floo package: it defines a minimal structural `FlooSandbox` interface mirroring that SDK's filesystem and exec surface, which a thin TypeScript client or a bridge to the Python SDK must satisfy. The exact TypeScript client surface needs a live Floo API key to verify.

```ts title="<source-root>/sandboxes/floo.ts (abridged)"
// flue-blueprint: sandbox/floo@1
import { sandboxFromDriver } from '@flue/runtime';
import type { SandboxDriver, SandboxFactory, ExecutionEnv, FileStat } from '@flue/runtime';

class FlooSandboxDriver implements SandboxDriver {
  constructor(private sandbox: FlooSandbox) {}

  /* Implements file reads, writes, stat, and listing with sandbox.fs. */

  /* Omits mkdir and rm; Flue runs them through exec(). */

  /* Implements exec() with sandbox.exec(), rounding timeoutMs up to whole seconds. */
}

export function floo(sandbox: FlooSandbox): SandboxFactory {
  return {
    async createSandbox(request): Promise<ExecutionEnv> {
      const driver = new FlooSandboxDriver(sandbox);
      const sandboxCwd = (await driver.exec('pwd')).stdout.trim();
      return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
    },
  };
}
```

Pass an initialized Floo `Sandbox` to `floo(...)`, then return the factory from the agent's `useSandbox(() => ..., [])` function. Flue uses the directory the sandbox's commands start in as the workspace root, exposes Floo filesystem and process operations through the session, and rounds millisecond command deadlines up to whole-second execution timeouts. The adapter omits `mkdir` and `rm`, so Flue runs them in the sandbox's shell. Your application remains responsible for sandbox creation and lifecycle.

## Configure

| Variable         | Purpose                                        |
| ---------------- | ---------------------------------------------- |
| `FLOO_API_KEY`   | **Required** — Authenticates with the Floo API. |
| `FLOO_ORG_ID`    | Optional — Names the org a person's key acts in. |

| Requirement                 | Purpose                                                                                      |
| --------------------------- | -------------------------------------------------------------------------------------------- |
| `floo-sandbox` Python SDK   | **Required** — Creates the Floo sandbox adapted by Flue, or backs the bridge that does.     |
| Application-owned lifecycle | **Required** — Creates, retains, and deletes the sandbox, then passes it to `floo(sandbox)`. |

The generated adapter expects your application to create and own the Floo sandbox. It does not decide sandbox identity, retention, or cleanup for you.

## Typical use

```ts
import { useModel, useSandbox } from '@flue/runtime';
import { floo } from '../sandboxes/floo';

export function Assistant() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(
    () => ({
      // With `[]` deps, the factory is created once per agent instance, so
      // the Floo sandbox is created on first use, not on every render.
      async createSandbox(options) {
        // `createFlooSandbox` stands for the application's own Floo client
        // or bridge: it returns a sandbox created with FLOO_API_KEY set.
        const sandbox = await createFlooSandbox();
        return floo(sandbox).createSandbox(options);
      },
    }),
    [],
  );
}
```

Configure images, timeouts, environment variables, and network access through the Floo SDK before passing the sandbox to `floo(...)`. For a narrower working directory, change the `cwd` the adapter passes to `sandboxFromDriver()`.

See [Sandboxes](/docs/guide/sandboxes/#remote-sandboxes), [Sandbox Adapter API](/docs/reference/sandbox-api/), and [Floo's sandbox documentation](https://docs.getfloo.com).
