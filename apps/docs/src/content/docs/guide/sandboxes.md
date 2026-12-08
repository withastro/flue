---
title: Sandboxes
description: Give your agent a workspace, the filesystem and shell where it reads, writes, and runs commands.
lastReviewedAt: 2026-07-21
---

A **sandbox** is an execution environment you attach to an agent: a filesystem and shell where it reads, writes, and runs commands. An agent has no sandbox until you give it one with `useSandbox()`.

This guide covers what attaching a sandbox brings, the in-memory virtual sandbox, binding an agent to the host machine with `local()`, remote provider sandboxes, and how an agent's environment can change over its life.

## What a sandbox adds

An agent has at most one environment, and attaching it adds several capabilities at once:

- **File and shell tools.** The agent's tool set gains Pi's `read`, `write`, `edit`, and `bash` tools, all operating on the sandbox. When the model runs `bash`, the command executes wherever the sandbox runs commands.
- **Project instructions.** Flue reads `AGENTS.md` and `CLAUDE.md` from the sandbox's working directory and adds their contents to the agent's system prompt.
- **Workspace skills.** Skill directories under `<cwd>/.agents/skills/` are discovered and offered to the agent by name, with no import. See [Skills](/docs/guide/skills/#workspace-skills).
- **Subagents.** Delegates share the parent's environment, with the same filesystem and tools. See [Subagents](/docs/guide/subagents/#what-a-subagent-inherits).
- **Your application code.** Tools declared with [`sandbox: true`](/docs/guide/tools/#harness-tools) and lifecycle hooks reach the same environment as `sandbox`, to move files in and out without a conversation record.

Without a sandbox, an agent has no file or shell tools, no project instructions, and reading `sandbox` throws. Custom tools, skills, subagents, and state work the same either way, and many agents never need a sandbox.

Choose the narrowest environment that supports the task. A wider environment widens what model-directed work can read, change, execute, and reach.

## Attaching a sandbox

The `useSandbox()` hook attaches an environment inside the agent function, like any other [agent hook](/docs/guide/agent-hooks/). It takes a **sandbox factory** created at module scope, or a function that returns one with a deps array:

```ts
const workspace = local({ cwd: '/srv/checkouts/flue' }); // module scope

useSandbox(workspace);
useSandbox(
  () =>
    cloudflareSandbox({ image: getDurableObjectContainer().images.sandbox, enableInternet: true }),
  [],
);
```

`useSandbox()` follows these rules:

- **At most once per render.** An agent has one environment. Call it in the agent body or inside a single custom hook. A second call in the same render throws, and so does a call inside a subagent's render, since delegates share the parent's environment.
- **A static sandbox never changes.** The agent re-renders whenever a message arrives or state changes. `useSandbox(sandbox)` must receive the same factory at every render while the sandbox is attached, and a different value throws. Create the factory at module scope: one built inline, like `useSandbox(local())`, is a new value at every render and fails the agent's renders.
- **The function follows its deps.** When the factory reads render values, such as the instance id or state, pass a function and a deps array, as with React's `useMemo`. The function runs on the first render and again only when a dep changes, so `[]` creates the factory once per instance. The deps are required.
- **The factory value is the sandbox's identity.** The runtime calls the factory's `createSandbox()` the first time the agent needs its environment and keeps the result while renders produce the same factory. A different factory, from a changed dep, replaces the sandbox, and the old one is cleaned up.
- **The factory receives the agent instance id.** Adapters can key provider resources on it, which is how a remote sandbox gives each instance its own durable workspace (see [Remote sandboxes](#remote-sandboxes)).
- **The factory sets the working directory**, such as `local({ cwd })` or `cloudflareSandbox({ cwd, ... })`. It is where commands run by default and where project instructions and workspace skills are discovered.

## The virtual sandbox

The lightest environment is a **virtual sandbox**: an in-memory filesystem paired with an emulated bash, implemented in TypeScript by the [just-bash](https://github.com/vercel-labs/just-bash) engine. Most of the standard unix toolbox works, including `ls`, `sed`, `awk`, `jq`, `sort`, pipes, and redirects, plus `curl` for HTTP. No real process is ever spawned.

Add `just-bash` to your project's dependencies and wrap an instance with the `bash(...)` helper:

```ts title="src/agents/scratch-worker.ts"
'use agent';
import { bash, useModel, useSandbox } from '@flue/runtime';
import { Bash, InMemoryFs } from 'just-bash';

const scratch = bash(() => new Bash({ fs: new InMemoryFs() }));

export function ScratchWorker() {
  useModel('anthropic/claude-haiku-4-5');
  useSandbox(scratch);
  return 'Fetch, reshape, and summarize the data the user points you at.';
}
```

The virtual sandbox has two defining properties:

- **It's isolated from the host.** Commands are emulated in-process, and the model cannot reach your host filesystem, processes, or environment variables. Network access is opt-in: pass `network: { allowedUrlPrefixes: [...] }` (or `dangerouslyAllowFullInternetAccess: true`) to let the emulated `curl` make requests.
- **It's ephemeral.** The filesystem starts empty and lives in memory while the instance is open. A restart or redeploy starts it empty again. Keep durable knowledge in [persistent state](/docs/guide/agent-hooks/#persisted-state), and use a real sandbox when files themselves must last.

The virtual sandbox covers many production agents: `curl`-and-`jq` data work, text reshaping, and anything else that only needs scratch space.

Application code reaches the same environment as `sandbox`. Its methods take the tool call's `context` and return a result object:

```ts title="src/shared/report-tools.ts"
import { defineTool } from '@flue/runtime';

export const readReport = defineTool({
  name: 'read_report',
  description: 'Return the contents of report.md once the report is written.',
  sandbox: true,
  async run({ sandbox, context }) {
    const result = await sandbox.readTextFile('report.md', context);
    return result.ok ? result.value : 'report.md has not been written yet.';
  },
});
```

### Seeding files and commands

The just-bash instance is yours to configure. Seed files, allowlist network access, or add custom commands:

```ts title="src/agents/catalog-analyst.ts"
'use agent';
import { bash, useModel, useSandbox } from '@flue/runtime';
import { Bash, InMemoryFs } from 'just-bash';
import { exportCatalogCsv } from '../shared/catalog.ts';

const catalog = bash(
  () =>
    new Bash({
      fs: new InMemoryFs({ '/data/catalog.csv': exportCatalogCsv() }),
      network: { allowedUrlPrefixes: ['https://api.example.com/'] },
    }),
);

export function CatalogAnalyst() {
  useModel('anthropic/claude-haiku-4-5');
  useSandbox(catalog);
  return 'Answer questions about the product catalog in /data/catalog.csv.';
}
```

The agent gets an in-memory filesystem with the catalog in place and a `curl` that only reaches your API.

## The local sandbox

On the [Node.js target](/docs/guide/node-target/), the built-in `local()` factory binds the agent directly to the host: file operations use the real filesystem, and `bash` commands run as real processes through the host shell. It provides no isolation. Use it for development tools, CI tasks, coding agents, and self-hosted automation where the host environment is the workspace or already provides the isolation (a container or a dedicated VM). Do not use it as an isolation boundary for untrusted requests or multiple tenants.

```ts title="src/agents/release-manager.ts"
'use agent';
import { useModel, useSandbox } from '@flue/runtime';
import { local } from '@flue/runtime/node';

const host = local({ env: { GH_TOKEN: process.env.GH_TOKEN } });

export function ReleaseManager() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(host);
  return 'Prepare the release: check CI status, draft the changelog, tag the release.';
}
```

The working directory defaults to `process.cwd()`. Override it with `local({ cwd })`.

The model's shell does **not** inherit your process environment. Only a short allowlist of shell essentials passes through by default, such as `PATH`, `HOME`, `USER`, `LANG`, `TERM`, and `TMPDIR`, and never API keys, tokens, or cloud credentials. Anything else is an explicit opt-in per variable through the `env` option, as `GH_TOKEN` is above. Set a key to `undefined` to drop one of the defaults. Passing `env: { ...process.env }` gives the model's shell your entire host environment, secrets included, so do that only in environments you fully trust.

Before widening the shell's credentials, consider whether a narrow application [tool](/docs/guide/tools/) can perform the privileged action instead. A model-directed shell should hold as little as possible.

See the [Node.js target guide](/docs/guide/node-target/#local-sandbox) for more on `local()`.

## Remote sandboxes

When agent work needs isolation per instance, a full Linux toolchain, or code you wouldn't run on your own host, attach a provider-managed sandbox through a **sandbox adapter**. An adapter is a small file in your project that wraps a provider's SDK into the sandbox factory contract.

Add one with the [`flue add`](/docs/cli/add/) blueprint command:

```bash
flue add sandbox e2b
```

The blueprint guides your coding agent through creating `<source-dir>/sandboxes/e2b.ts` and installing the provider SDK. The [Ecosystem](/docs/ecosystem/) catalog lists the supported providers, including [Daytona](/docs/ecosystem/sandboxes/daytona/), [E2B](/docs/ecosystem/sandboxes/e2b/), [Modal](/docs/ecosystem/sandboxes/modal/), [Vercel](/docs/ecosystem/sandboxes/vercel/), and [Cloudflare Sandbox](/docs/ecosystem/sandboxes/cloudflare/). For an unsupported provider, run `flue add sandbox <docs-url>` and your coding agent can build the adapter against the [Sandbox Adapter API](/docs/reference/sandbox-api/).

Your application creates, reuses, and deletes provider sandboxes. Flue connects to what you hand it and never destroys provider infrastructure. The usual pattern wraps the provider call in a factory of your own, so the sandbox is created or reconnected the first time the agent needs it:

```ts title="src/agents/code-runner.ts"
'use agent';
import { Daytona } from '@daytona/sdk';
import { type SandboxFactory, useModel, useSandbox } from '@flue/runtime';
import { daytona } from '../sandboxes/daytona.ts';
import { findOrCreateSandbox } from '../shared/daytona-workspaces.ts';

const workspaces: SandboxFactory = {
  async createSandbox(options) {
    const sandbox = await findOrCreateSandbox(new Daytona(), options.id);
    return daytona(sandbox).createSandbox(options);
  },
};

export function CodeRunner() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(workspaces);
  return 'Clone the repository the user names, run its test suite, and report results.';
}
```

`createSandbox({ id })` receives the agent instance id. A factory that looks up an existing provider sandbox by that id before creating one, as `findOrCreateSandbox` does here, gives each instance a durable workspace that survives across messages and process restarts. The runtime may call `createSandbox()` again with the same id after a restart, so the lookup must tolerate repeated calls.

Cancelling a running command, through the model's own `timeout` or an abort of the surrounding work, rejects promptly whatever the provider does. `local()` kills the command's process group. Many provider SDKs have no cancellation for a running command, so the remote command keeps running in the background and its eventual output is discarded.

## Conditional attachment

Like other hooks, `useSandbox()` may be called conditionally, so an agent can gain or lose its sandbox mid-conversation. Gate the call on [persistent state](/docs/guide/agent-hooks/#persisted-state) and let a tool set it:

```ts title="src/agents/support-engineer.ts"
'use agent';
import { useModel, usePersistentState, useSandbox, useTool } from '@flue/runtime';
import { local } from '@flue/runtime/node';

const repro = local({ cwd: '/srv/support/repro' });

export function SupportEngineer() {
  useModel('anthropic/claude-sonnet-4-6');
  const [investigating, setInvestigating] = usePersistentState('investigating', false);

  useTool({
    name: 'open_investigation',
    description: 'Call when the issue needs hands-on debugging in the repository.',
    async run() {
      setInvestigating(true);
      return 'Investigation opened. The repository workspace will be attached.';
    },
  });

  if (investigating) {
    useSandbox(repro);
  }

  return investigating
    ? 'Reproduce the issue in the workspace and report your findings.'
    : 'Diagnose the issue from the conversation. Open an investigation when you need hands-on debugging.';
}
```

The state write re-renders the agent, so a change takes effect at the next model request or tool call. Attaching adds the file and shell tools, project instructions, and workspace skills. Detaching removes them. Each change is recorded in the conversation, so the model's view of its tools stays consistent with the transcript. Changing the tool set can invalidate the provider's prompt cache.

Switching from one factory to another while staying attached also takes effect at the next model request or tool call, and nothing carries over between the two environments. Because the condition lives in persistent state, every later render attaches the same factory, and an adapter keyed on the instance id resolves back to the same workspace.

## Next steps

- [Agent Hooks](/docs/guide/agent-hooks/): the hook model `useSandbox()` belongs to.
- [Agent API](/docs/reference/agent-api/): the full `useSandbox(...)` and `sandbox` contracts.
- [Sandbox Adapter API](/docs/reference/sandbox-api/): build an adapter for your own sandbox provider.
- [Ecosystem](/docs/ecosystem/): the catalog of supported providers.
- [Node.js target](/docs/guide/node-target/#local-sandbox): `local()` and host deployment.
- [Cloudflare target](/docs/guide/cloudflare-target/#cloudflare-sandbox): container-backed sandboxes on Workers.
- [Durability](/docs/guide/durability/#keep-workspace-state-separate): conversation storage and workspace persistence are independent choices.
