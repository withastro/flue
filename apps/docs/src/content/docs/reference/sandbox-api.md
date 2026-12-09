---
title: Sandbox Adapter API
description: The contract for building a sandbox adapter. SandboxFactory, ExecutionEnv, SandboxDriver, sandboxFromDriver(), bash(), and the built-in local() and cloudflareSandbox() factories.
lastReviewedAt: 2026-07-21
---

A sandbox adapter turns an execution environment (a provider SDK, a container, the host machine, an in-memory shell) into the `SandboxFactory` that [`useSandbox()`](/docs/reference/agent-hooks-api/#usesandbox) accepts. The environment an adapter produces is a Pi Durable `ExecutionEnv`. The model reaches it through the [sandbox tools](/docs/reference/agent-behavior/#sandbox-tools); application code reaches it through [`sandbox`](/docs/reference/agent-api/#sandbox) in `sandbox: true` tools and lifecycle hooks. For choosing a sandbox, see the [Sandboxes guide](/docs/guide/sandboxes/).

`SandboxFactory`, `ExecutionEnv`, `SandboxDriver`, `sandboxFromDriver()`, and `bash()` are exported from `@flue/runtime`. `local()` is exported from `@flue/runtime/node`, and `cloudflareSandbox()` from `@flue/runtime/cloudflare`.

## `SandboxFactory`

```ts
interface SandboxFactory {
  createSandbox(options: { id: string }): ExecutionEnv | Promise<ExecutionEnv>;
}
```

The value passed to `useSandbox(sandbox)` or returned by `useSandbox(create, deps)`'s function.

- `createSandbox(options)` — creates the sandbox: connects to or provisions it and returns its [`ExecutionEnv`](#executionenv). `id` is the agent instance id.

Lifecycle:

- An open instance holds one current sandbox, created from the newest render's factory object. Every conversation of the instance (root, delegates, `harness.prompt()` scratch conversations) and `sandbox` share it while renders keep producing the same factory object. A different factory object creates a new sandbox and drops the old one, cleaning up its environment in the background.
- Every conversation and lifecycle hook runs at the environment's working directory, which the factory sets.
- The runtime renders the agent when its inputs change (see [Rendering](/docs/reference/agent-hooks-api/#rendering-and-the-rules-of-hooks)). A static `useSandbox(sandbox)` factory, created at module scope, never changes, and `useSandbox(create, deps)` runs `create` only when a dep changes, so a factory is created once per open instance while its deps hold.
- A rejected `createSandbox()` is not cached; the next use calls it again.
- `id` is the same for every call on one instance and across process restarts. An adapter that keys provider resources on `id` must tolerate repeated calls with the same value; keying a workspace on `id` gives an instance a filesystem that outlives one process.
- There is no teardown callback. Provisioning and deletion of provider resources belong to the application.

```ts
import type { ExecutionEnv, SandboxFactory } from '@flue/runtime';

const myProvider: SandboxFactory = {
  async createSandbox({ id }): Promise<ExecutionEnv> {
    const connection = await connect(id);
    return new MyProviderEnv(connection, '/workspace');
  },
};
```

## `ExecutionEnv`

```ts
export type { ExecutionEnv } from '@earendil-works/pi-durable/env';
```

Pi Durable's execution environment, re-exported from `@flue/runtime`: a file system and a shell. The agent's sandbox is one, and Pi's coding tools run against it. The interface is defined and documented by [`@earendil-works/pi-durable/env`](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md).

- Every method takes a Pi `Context` (from `@earendil-works/chord`, re-exported as a type from `@flue/runtime`) as its last argument; its abort signal cancels the call. Inside a tool, pass `ctx.context`.
- Methods return a `Result`: `{ ok: true, value }`, or `{ ok: false, error }` with a `FileError` or `ExecutionError` carrying a `code`.
- `cwd` is the directory relative paths resolve against.
- File members: `absolutePath`, `joinPath`, `readTextFile`, `openTextLineReader`, `readTextLines`, `readBinaryFile`, `openBinaryReader`, `writeFile`, `appendFile`, `truncateFile`, `flushFile`, `flushDir`, `renameFile`, `fileInfo`, `listDir`, optional `listFiles`, `openDirReader`, `watch`, `canonicalPath`, `exists`, `createDir`, `remove`, `createTempDir`, `createTempFile`, `cleanup`.
- Shell member: `exec(command, options, context)`, where `command` is a shell string or an argv array and `options` holds `cwd`, `env`, `inheritEnv`, `timeout` (seconds), `onOutput`, `spill`, and `window`. It resolves with `{ exitCode, spillPath? }`; output is delivered through `onOutput`.

## `SandboxDriver`

```ts
interface SandboxDriver {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  stat?(path: string): Promise<FileStat>;
  readdir?(path: string): Promise<string[]>;
  mkdir?(path: string, options?: { recursive?: boolean }): Promise<void>;
  rm?(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  exec(
    command: string,
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<ShellResult>;
  dispose?(): void | Promise<void>;
}

interface FileStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink?: boolean;
  size?: number;
  mtime?: Date;
}

interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
```

The contract a remote sandbox provider implements. [`sandboxFromDriver()`](#sandboxfromdriver) builds an `ExecutionEnv` from it.

- Paths are absolute and normalized when they reach the driver.
- `readFile`, `writeFile`, and `exec` are required. `stat`, `readdir`, `mkdir`, and `rm` are optional: the environment runs an omitted one through `exec`, assuming a POSIX shell and GNU coreutils (`stat -c '%f %s %Y'`, then `stat -L` for a symlink's target; a NUL-separated listing; `mkdir [-p] --`; `rm [-r] [-f] --`). A failing exit rejects with the command's stderr. Implement them when the provider has a native file API.
- `dispose` is optional; the environment's `cleanup` calls it, to release what the driver holds, such as a connection.
- `readFile` returns the file's bytes; the environment decodes text as UTF-8.
- `readdir` returns entry names. `stat` describes the target of a symlink, with `isSymbolicLink` set when the provider reports it. Omit `isSymbolicLink`, `size`, and `mtime` when the provider does not expose them.
- `stat` of a missing path rejects with a not-found failure (see below); a `stat` that resolves to anything but an object is an `unknown` failure. The environment's `exists` is `stat`: `true` when it resolves, `false` when it rejects as not found, and the failure otherwise.
- `writeFile` need not create parent directories.
- `exec` runs a shell string and resolves once the command has ended. Honor `timeoutMs` (milliseconds; round up, never down) through the provider's native timeout, `signal` through mid-flight cancellation, or both; `timeoutMs` is the one most provider SDKs support. The contract has no deadline of its own: agent commands may run unbounded, and `timeoutMs` is the command's own deadline. A driver that honors neither still settles on time; its command keeps running as an orphan.
- Failures are classified by a string `code` property (`ENOENT`, `EISDIR`, `ENOTDIR`, `EACCES`, `EPERM`, `EINVAL`; any other code is `unknown`) or, without one, by errno wording in the message (`ENOENT`, `No such file or directory` or SFTP's `No such file`, `Is a directory`, `Not a directory`, `Permission denied`, `Operation not permitted`). A provider's own "not found" (an expired sandbox, a missing workspace) is `unknown`, not a missing file.
- A driver makes in-flight calls settle when the sandbox dies, through the provider SDK's own rejection or by polling a cheap status read while a call is pending. A driver that detects sandbox death rejects in-flight calls with [`SandboxDiedError`](/docs/reference/errors/#sandboxdiederror). The environment returns it as the `cause` of Pi's error result: an `ExecutionError` with code `shell_unavailable` from `exec`, a `FileError` with code `unknown` from file operations.

## `sandboxFromDriver()`

```ts
function sandboxFromDriver(driver: SandboxDriver, cwd: string): SandboxFactory;
```

A factory whose `createSandbox()` returns an environment over `driver`, with a new `id` for each call. Its working directory is `cwd`, normalized as an absolute POSIX path.

```ts
import { sandboxFromDriver, type SandboxDriver, type SandboxFactory } from '@flue/runtime';

export function myProvider(client: MyProviderClient): SandboxFactory {
  const driver: SandboxDriver = {/* map each method to the provider SDK */};
  return sandboxFromDriver(driver, '/workspace');
}
```

The environment:

- Resolves relative paths against its `cwd` and collapses `.` and `..` segments.
- Reads a whole file through the driver for every read; text line readers, binary readers, and directory readers serve from that copy.
- `writeFile` retries once after `mkdir -p` of the parent when the first write fails.
- `appendFile` and `truncateFile` read the whole file and write it back.
- `renameFile` (`mv`), `canonicalPath` (`realpath`), and `createTempDir` (`mktemp -d` under `$TMPDIR` or `/tmp`) run through `exec`. `createTempFile` creates a temp directory and an empty file in it.
- `watch` fails with `not_supported`. `listFiles` is absent. `cleanup` calls the driver's `dispose`.
- `exec` converts `timeout` seconds to `timeoutMs` (rounded up; at most 2147483647 ms), shell-quotes an argv array, reports exit code 127 for an argv command as `spawn_error`, and fails with `timeout` or `aborted` when the deadline or the context signal fires first. Output reaches `onOutput` after the command ends, stdout first. At the deadline, the environment waits up to 2 seconds for the driver, which received the same deadline as `timeoutMs`, to return the command's output, and delivers it before failing with `timeout`. `spill` writes the combined output to a temp file when it crosses the thresholds. `inheritEnv` and `window` are ignored.

## `bash()`

```ts
function bash(factory: BashFactory): SandboxFactory;

type BashFactory = () => BashLike | Promise<BashLike>;

interface BashLike {
  exec(
    command: string,
    options?: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal },
  ): Promise<ShellResult>;
  getCwd(): string;
  fs: {
    readFileBuffer(path: string): Promise<Uint8Array>;
    writeFile(path: string, content: string | Uint8Array): Promise<void>;
    stat(path: string): Promise<FileStat>;
    readdir(path: string): Promise<string[]>;
    mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
    rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  };
}
```

A factory over a [just-bash](https://github.com/vercel-labs/just-bash) runtime: `useSandbox(() => bash(() => new Bash({ fs })), [])`. `BashLike` is structural, and just-bash's `Bash` satisfies it; `@flue/runtime` does not depend on just-bash.

- Each `createSandbox()` calls `factory` and returns the environment of [`sandboxFromDriver()`](#sandboxfromdriver) over the runtime's `fs` and `exec`, reading files with `fs.readFileBuffer`.
- The working directory is the runtime's `getCwd()`.
- A `factory` result without `exec`, `getCwd`, and an `fs` object throws `[flue] BashFactory must return a Bash-like object.`
- just-bash has no timeout option; the environment's deadline aborts the `signal` passed to `exec`.

## `local()`

```ts
import { local } from '@flue/runtime/node';

function local(options?: LocalSandboxOptions): SandboxFactory;

interface LocalSandboxOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}
```

A factory over the host machine: Pi's `NodeExecutionEnv` from `@earendil-works/pi-durable/env/node`, on Node.js only.

- `cwd` — the working directory. Defaults to `process.cwd()`.
- `env` — variables layered over the allowlisted host variables. A key set to `undefined` removes an allowlisted variable. Anything other than a plain object throws a `TypeError`.

The shell does not inherit the host environment. It receives `PATH`, `HOME`, `USER`, `LOGNAME`, `HOSTNAME`, `SHELL`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TERM`, `TMPDIR`, `TMP`, and `TEMP` from `process.env` (on Windows also `SystemRoot`, `windir`, `SystemDrive`, `ComSpec`, `PATHEXT`, `USERPROFILE`, `HOMEDRIVE`, and `HOMEPATH`), read when the sandbox is created, then `options.env`, then the per-call `env`. `local({ env: { ...process.env } })` passes the whole host environment to the model's `bash` tool.

## `cloudflareSandbox()`

```ts
import { cloudflareSandbox, getDurableObjectContainer } from '@flue/runtime/cloudflare';

function cloudflareSandbox(options: CloudflareSandboxOptions): SandboxFactory;

type CloudflareSandboxOptions = ContainerStartupOptions & {
  inactivityTimeoutMs?: number;
  cwd?: string;
};

function getDurableObjectContainer(): Container;
```

A factory over the container of the Durable Object hosting the agent instance ([Cloudflare Sandbox](/docs/ecosystem/sandboxes/cloudflare/)). `cloudflare.config.ts` defines the container with `defineContainer({ schedulingPolicy: 'durable-object', ... })` and attaches it to the agent's generated class with an `exports.durableObject({ storage: 'sqlite', container })` entry. A named image comes from `getDurableObjectContainer()`, which works only inside the agent's Durable Object, so the factory is created in the `useSandbox()` function:

```ts
import { cloudflareSandbox, getDurableObjectContainer } from '@flue/runtime/cloudflare';

export function MyAgent() {
  useSandbox(
    () =>
      cloudflareSandbox({
        image: getDurableObjectContainer().images.sandbox,
        enableInternet: true,
        inactivityTimeoutMs: 10 * 60 * 1000,
        cwd: '/workspace',
      }),
    [],
  );
  return '…';
}
```

- `ContainerStartupOptions` and `Container` are the `@cloudflare/workers-types` types of [`ctx.container.start()`](https://developers.cloudflare.com/containers/api/durable-object-container/#start) and `ctx.container`. Every option except `inactivityTimeoutMs` and `cwd` goes to `start()` unchanged, with no defaults: `image` (a value from `getDurableObjectContainer().images`, or `'cloudflare/debian-trixie'`), `enableInternet`, `entrypoint`, `instance`, `env`, `labels`, `containerSnapshot`.
- The first call that finds the container stopped starts it. A container that stops is started again by the next call, from its image.
- `inactivityTimeoutMs` goes to `setInactivityTimeout()`, which accepts at most 6 hours, after each start, and once per Durable Object lifetime when the container is already running. Without it, Cloudflare stops the container shortly after the Durable Object becomes inactive.
- `cwd` is the sandbox's working directory, `/` by default. It is not created.
- File operations run `cat`, `tee`, `stat`, `mkdir`, `rm`, and bash through `ctx.container.exec()`, so the image needs bash and GNU coreutils. A failed operation rejects with the command's stderr, which classifies as `not_found`, `is_directory`, `not_directory`, or `permission_denied`.
- A command runs as `timeout --kill-after=5 <seconds> bash -c <command>`, with the call's `cwd` and `env`. Commands see only that `env` and `PATH`; the `env` passed to `start()` reaches the main process only. The deadline rounds up to whole seconds and exits with code 124. An aborted call sends SIGTERM to the command's process group, then SIGKILL 5 seconds later.
- A call that fails while the container is stopped rejects with `SandboxDiedError` (`reason: 'stopped'`).
- `getDurableObjectContainer()` returns the hosting Durable Object's `ctx.container`, whose `images` map holds the `containers` entry's named images. It throws outside an agent's Durable Object, and when the agent's class has no `containers` entry.
