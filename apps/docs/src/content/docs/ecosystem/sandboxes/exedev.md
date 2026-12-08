---
title: exe.dev
description: Connect a Node-target Flue application to an exe.dev VM over SSH.
lastReviewedAt: 2026-07-21
---

The exe.dev adapter adapts an existing exe.dev VM into Flue's sandbox interface using SSH for commands and SFTP for files. Because it depends on Node.js APIs and `ssh2`, use it with the Node target rather than a Cloudflare Worker target.

## Quickstart

Add SSH-backed sandbox capability to an existing Flue project with the [exe.dev](https://exe.dev) blueprint. Run the following command in your terminal or coding agent of choice:

```bash
flue add sandbox exedev
```

## Overview

The blueprint installs `ssh2` and its TypeScript declarations, then creates `sandboxes/exedev.ts` in your source-root. The generated Node adapter uses SSH and SFTP for an existing VM and also exports optional helpers for explicit VM creation, cloning, readiness checks, and deletion.

```ts title="<source-root>/sandboxes/exedev.ts (abridged)"
// flue-blueprint: sandbox/exedev@2
import { sandboxFromDriver } from '@flue/runtime';
import type { FileStat, SandboxDriver, SandboxFactory, ExecutionEnv } from '@flue/runtime';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client as SSHClient } from 'ssh2';
import type { ConnectConfig, SFTPWrapper } from 'ssh2';

/* ... generated VM and option interfaces, error type, and HTTPS lifecycle helpers ... */
/* ... generated SSH authentication, retry, connection, and stream interfaces ... */

export class ExeDevSandboxDriver implements SandboxDriver {
  /* ... generated SFTP connection, file reads, writes, stat, and listing ... */

  /* Closes the SSH connection when Flue cleans up the environment. */
  dispose(): void {
    this.disconnect();
  }

  async exec(
    command: string,
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    /* ... generate the SSH command from env, cwd, and command ... */
    /* ... collect both output streams and close the stream after timeoutMs ... */
    /* ... return exit code 124 when the timeout closes the stream ... */
  }
}

export function exedev(vm: ExeDevVm | string, options?: ExeDevAdapterOptions): SandboxFactory {
  const resolvedVm = typeof vm === 'string' ? { host: vm } : vm;
  return {
    async createSandbox(request): Promise<ExecutionEnv> {
      const { ssh, disconnect } = await sshConnect(resolvedVm, options ?? {});
      const driver = new ExeDevSandboxDriver(ssh, disconnect);

      let sandboxCwd = '/home/user';
      try {
        const { stdout } = await driver.exec('echo $HOME');
        const detected = stdout.trim();
        if (detected) sandboxCwd = detected;
      } catch {
        /* ... retain /home/user when home-directory detection fails ... */
      }

      return sandboxFromDriver(driver, sandboxCwd).createSandbox(request);
    },
  };
}
```

Pass an SSH-reachable VM hostname or `ExeDevVm` to `exedev(...)` and return the factory from the agent's `useSandbox(() => ..., [])` function. Flue uses the detected remote home directory when available; `timeoutMs` remains in milliseconds and closes the SSH command stream at the deadline, returning exit code 124. File removal uses SFTP directly; a removal with the recursive or force option runs `rm` over SSH.

## Configure

| Variable        | Purpose                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------- |
| `EXE_VM_HOST`   | **Required** — Identifies the exe.dev VM used to wire the sandbox adapter.                    |
| `EXE_SSH_KEY`   | **Optional** — Points to a private SSH key file.                                              |
| `SSH_AUTH_SOCK` | **Optional** — Authenticates through an SSH agent instead of `EXE_SSH_KEY`.                   |
| `EXE_API_TOKEN` | **Required for lifecycle examples** — Authenticates helpers that manage exe.dev VM lifecycle. |

| Requirement                       | Purpose                                                                   |
| --------------------------------- | ------------------------------------------------------------------------- |
| Node.js target                    | **Required** — Provides the Node APIs used by the adapter and SSH client. |
| `ssh2` package                    | **Required** — Provides SSH command execution and SFTP file access.       |
| Existing SSH-reachable exe.dev VM | **Required** — Supplies the remote sandbox resource.                      |
| SSH configuration                 | **Required** — Authenticates access to the VM.                            |

## Choose this adapter when

Use exe.dev when a Node-hosted Flue application should operate inside a VM you reach through SSH/SFTP. The adapter blueprint includes optional lifecycle helpers, but the sandbox adapter itself is designed around a VM your application owns.

Treat SSH keys and provider tokens as server-side secrets. Decide whether agent instances share or allocate VMs, and clean up application-owned VMs according to your retention policy.

See [Deploy on Node.js](/docs/ecosystem/deploy/node/), [Sandboxes](/docs/guide/sandboxes/), and [Sandbox Adapter API](/docs/reference/sandbox-api/).
