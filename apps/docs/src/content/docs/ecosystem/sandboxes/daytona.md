---
title: Daytona
description: Connect a Flue agent to an application-owned Daytona sandbox.
lastReviewedAt: 2026-11-18
---

The Daytona adapter adapts an already-initialized Daytona v2 sandbox from `@daytona/sdk` 2.20 or later into Flue's sandbox interface. Use it when a Node-hosted application needs a provider-managed Linux environment with filesystem and shell operations.

## Quickstart

Add provider-managed Linux sandbox capability to an existing Flue project with the [Daytona](https://daytona.io) blueprint. Run the following command in your terminal or coding agent of choice:

```bash
flue add sandbox daytona
```

## Overview

The blueprint installs `@daytona/sdk` 2.20 or later when needed and creates `sandboxes/daytona.ts` in your source-root. That file adapts a Daytona sandbox that your application has already created; it does not choose its image, identity, retention, or cleanup policy.

```ts title="<source-root>/sandboxes/daytona.ts (abridged)"
// flue-blueprint: sandbox/daytona@4
import { sandboxFromDriver } from '@flue/runtime';
import type { SandboxDriver, SandboxFactory, ExecutionEnv, FileStat } from '@flue/runtime';
import type { Sandbox as DaytonaSandbox } from '@daytona/sdk/v2';

class DaytonaSandboxDriver implements SandboxDriver {
  constructor(private sandbox: DaytonaSandbox) {}

  /* Implements file reads, writes, stat, and listing with sandbox.fs. */

  /* Omits mkdir and rm; Flue runs them through exec(). */

  /* Implements exec() with sandbox.exec(), rounding timeoutMs up to whole seconds. */
}

export function daytona(sandbox: DaytonaSandbox): SandboxFactory {
  return {
    async createSandbox(request): Promise<ExecutionEnv> {
      const driver = new DaytonaSandboxDriver(sandbox);
      const sandboxCwd = (await driver.exec('pwd')).stdout.trim();
      return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
    },
  };
}
```

Pass an initialized Daytona v2 `Sandbox` to `daytona(...)`, then return the factory from the agent's `useSandbox(() => ..., [])` function. Flue uses the directory the sandbox's commands start in as the workspace root, exposes Daytona filesystem and process operations through the session, preserves Daytona's available file metadata, and rounds millisecond command deadlines up to the SDK's whole-second execution timeout. Daytona's file API has no `mkdir -p` or forced removal, so Flue runs `mkdir` and `rm` in the sandbox's shell. Your application remains responsible for sandbox creation and lifecycle.

## Configure

| Variable          | Purpose                                            |
| ----------------- | -------------------------------------------------- |
| `DAYTONA_API_KEY` | **Required** — Authenticates with the Daytona API. |

| Requirement                  | Purpose                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| `@daytona/sdk` 2.20+ package | **Required** — Creates the Daytona sandbox adapted by Flue.                                     |
| Application-owned lifecycle  | **Required** — Creates, retains, and deletes the sandbox, then passes it to `daytona(sandbox)`. |

The generated adapter expects your application to create and own the Daytona sandbox. It does not decide sandbox identity, retention, or cleanup for you.

## Typical use

```ts
import { Daytona } from '@daytona/sdk';
import { useModel, useSandbox } from '@flue/runtime';
import { daytona } from '../sandboxes/daytona';

export function Assistant() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(
    () => ({
      // With `[]` deps, the factory is created once per agent instance, so
      // the Daytona sandbox is created on first use, not on every render.
      async createSandbox(options) {
        const client = new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
        // Daytona can queue a create until it has capacity. Have it give up on
        // a create it cannot place within two minutes, and wait a little
        // longer than that so the SDK reports Daytona's answer.
        // Flue keeps this one sandbox for the whole agent instance, but
        // Daytona's default lifetime deletes a sandbox about five minutes
        // after it starts, busy or not. Set the lifetime explicitly: pause the
        // sandbox after 15 idle minutes (the next command wakes it), and delete
        // it a day after it last started or woke.
        const sandbox = await client.v2.create({
          createTimeoutSeconds: 120,
          waitSeconds: 130,
          persistent: true,
          lifecyclePolicy: {
            idleExpirySeconds: 900,
            onIdleTimeout: 'pause',
            wakeOnRequest: true,
            timeoutSeconds: 86_400,
            onTimeout: 'delete',
          },
        });
        try {
          if (sandbox.state !== 'started') await sandbox.wait();
          return await daytona(sandbox).createSandbox(options);
        } catch (error) {
          // Flue calls `createSandbox()` again on the next use: delete this
          // sandbox so a failed attempt leaves nothing queued or running.
          await sandbox.delete().catch(() => {});
          throw error;
        }
      },
    }),
    [],
  );
}
```

Without a `lifecyclePolicy`, the sandbox gets Daytona's default lifetime (unless the Daytona project's lifecycle defaults set another): Daytona deletes it about five minutes after it starts, even while a command is running, and Flue keeps using the deleted sandbox until the agent instance closes. With `persistent: true`, Daytona pauses an idle sandbox and keeps its files, and `wakeOnRequest: true` resumes it on the agent's next command. A command that arrives while Daytona is still pausing the sandbox, or while it takes more than about a minute to wake it, may fail; sending it again should work. Daytona cannot pause a sandbox that has volumes attached, and it caps `timeoutSeconds`: if it rejects the create as out of range, lower it. To delete an idle sandbox instead, leave out `persistent` and `wakeOnRequest` and use `onIdleTimeout: 'delete'`. Nothing is kept then, and the agent's later commands fail until the instance is reopened.

`client.v2.create()` without an image boots Daytona's platform default Linux image. Configure images, snapshots, regions, environment variables, and volumes through the Daytona SDK before passing the sandbox to `daytona(...)`. `create()` takes a registered image name, so register a registry image with `client.v2.images.pull()` first. For a narrower working directory, change the `cwd` the adapter passes to `sandboxFromDriver()`.

See [Sandboxes](/docs/guide/sandboxes/#remote-sandboxes), [Sandbox Adapter API](/docs/reference/sandbox-api/), and [Daytona's TypeScript SDK](https://github.com/daytona/clients/tree/main/sdk-typescript).
