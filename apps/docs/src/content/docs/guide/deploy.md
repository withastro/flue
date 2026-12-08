---
title: Deploy
description: Build your Flue application into a deployable artifact and ship it to the Node.js or Cloudflare target.
lastReviewedAt: 2026-07-21
---

Deploying a Flue application means building it with [Vite](https://vite.dev/) and shipping the result to a host. `vite dev` serves the application during development, `vite build` produces the deployable artifact, and shipping that artifact works like shipping any other Vite application to your hosting platform.

This guide covers the build and the deploy path for each target. For each target's runtime behavior in depth, see the [Node.js](/docs/guide/node-target/) and [Cloudflare](/docs/guide/cloudflare-target/) guides.

## Build with Vite

Adding `flue()` from `@flue/vite` to `vite.config.ts` makes a Vite project a Flue application:

```ts title="vite.config.ts (Node)"
import { flue } from '@flue/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [flue()],
});
```

```ts title="vite.config.ts (Cloudflare)"
import { cloudflare } from '@cloudflare/vite-plugin';
import { flue, flueWorkerConfig } from '@flue/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [flue(), cloudflare({ config: flueWorkerConfig() })],
});
```

The plugin does three jobs on both targets:

1. **Resolves the project.** It discovers [`flue.config.ts`](/docs/reference/configuration/) and locates your entry modules: `app.ts` (required), and `db.ts` and `cloudflare.ts` (optional).
2. **Scans for agents.** The [`'use agent'` scan](/docs/guide/building-agents/#use-agent-directive) over your source root defines the application's agent set, and the generated server bootstrap registers every scanned agent.
3. **Transforms agent modules.** The build stamps each agent's identity (the function name, or its `agentName` static override) as a string literal on its `agentName` static (unless the module already assigns one), so a minified production bundle cannot corrupt the durable identity.

`flue()` also accepts inline configuration merged over `flue.config.ts`. See [Configuration](/docs/reference/configuration/).

## Choose a target

Flue builds for two targets:

- **Node.js** produces a self-starting server you can run anywhere Node runs: a VM, a container, or a managed host.
- **Cloudflare** produces a Worker where each agent instance runs inside its own Durable Object, with its own storage.

When `target` is unset, `flue()` detects it from the Vite plugin array: with `@cloudflare/vite-plugin` present the target is `'cloudflare'`, and otherwise it is `'node'`. An explicit `target` in [Configuration](/docs/reference/configuration/) overrides detection.

## Deploy on Node.js

`vite build` bundles the application into two Node entries: the self-starting `dist/server.mjs`, and the non-listening `dist/app.mjs` chunk it imports:

```bash
vite build
node dist/server.mjs
```

Check these before shipping the artifact:

- **Environment.** The built server does not load `.env`, so supply provider keys and other configuration when you start it. It listens on port `3000` by default. Set `PORT` to change it.
- **Dependencies.** Application dependencies are externalized from the bundle. Deploy the artifact alongside its `node_modules`, or in a container that installs them.
- **State.** Without a [`db.ts`](/docs/guide/database/), agent instances live in process memory and a restart loses them. Configure durable storage before deploying anything you care about.

`vite preview` serves the built artifact locally with production behavior, which makes it a reliable check before deploying.

For runtime details, including state and durability, process ownership, multi-replica rules, and environment and secrets, see the [Node.js target guide](/docs/guide/node-target/). For step-by-step hosting walkthroughs, see [Deploy Agents on Node.js](/docs/ecosystem/deploy/node/), [Docker](/docs/ecosystem/deploy/docker/), and the other platform guides in the ecosystem section.

## Deploy on Cloudflare

On Cloudflare, `flue()` works with the official `@cloudflare/vite-plugin`, which owns workerd dev, build output, preview, and deploy. `flue()` must come **before** `cloudflare()` in the plugins array, and the wrong order fails with an error. Flue generates a Worker entry that registers your scanned agents and exports one Durable Object class per agent. `flueWorkerConfig()` passes the Cloudflare plugin that entry, one Durable Object binding per agent, and the `nodejs_compat` compatibility flag. Flue never writes your `wrangler.jsonc`.

The **Durable Object migrations** in `wrangler.jsonc` stay yours to author. They are an append-only record of your deployments. Every deployed agent needs a migration entry for its generated class, so adding an agent takes three changes: the agent, its mount in `app.ts` (skip it for dispatch-only agents), and a new migration tag:

```jsonc title="wrangler.jsonc"
{
  "name": "my-flue-worker",
  "compatibility_date": "2026-06-01",
  "compatibility_flags": ["nodejs_compat"],
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["FlueTriageAgent"] }],
}
```

Renaming or removing a deployed agent is also a storage migration (`renamed_classes` or `deleted_classes`). Read [Managing migrations](/docs/guide/cloudflare-target/#managing-migrations) before changing anything already deployed.

Build and deploy through the Cloudflare plugin: run `vite build`, then deploy with the config it emits into `dist/`. For the full walkthrough, see [Deploy Agents on Cloudflare](/docs/ecosystem/deploy/cloudflare/). For runtime behavior, including generated classes and bindings, durable execution, and service bindings, see the [Cloudflare target guide](/docs/guide/cloudflare-target/).

## Report background failures

Failures with no caller waiting, such as a hook that throws during a run, print to the console. Register an [`onReport()`](/docs/reference/agent-api/#onreport) handler in `app.ts` to send them to an error tracker; [Observability](/docs/guide/observability/) covers it with logs and token usage.

## Next steps

- [Node.js](/docs/guide/node-target/) and [Cloudflare](/docs/guide/cloudflare-target/): each target's runtime behavior in depth.
- [Deploy Agents on Node.js](/docs/ecosystem/deploy/node/) and [Deploy Agents on Cloudflare](/docs/ecosystem/deploy/cloudflare/): step-by-step walkthroughs, plus [Docker](/docs/ecosystem/deploy/docker/) and other platforms.
- [Database](/docs/guide/database/): durable instance storage for the Node target.
- [Configuration](/docs/reference/configuration/): every `flue.config.ts` field and the Vite plugin's options.
