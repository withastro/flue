---
{
  "kind": "sandbox",
  "version": 2,
  "website": "https://developers.cloudflare.com/sandbox/",
  "aliases": []
}
---

# Add a Flue Blueprint: Cloudflare Sandbox

You are an AI coding agent helping a user give a Flue agent a Cloudflare
Sandbox: a Linux container that Cloudflare runs for each agent instance.
**This is not a normal adapter.** Read this whole file before you write or
install anything; the right action depends on the project's current target.

## The single most important thing to tell the user

On the Cloudflare target, every agent instance is its own Durable Object.
Cloudflare lets a Durable Object start and drive a container through
`this.ctx.container`, so a Cloudflare Sandbox is a container attached to the
agent's own generated Durable Object class. `cloudflareSandbox()` from
`@flue/runtime/cloudflare` turns that container into the agent's sandbox.
There is no adapter file, no extra Durable Object, and no sandbox package to
install.

It only exists inside a Cloudflare Worker. If the project is already on the
Cloudflare target, follow
["Path A"](#path-a-already-on-the-cloudflare-target). If it runs on Node (or
hasn't picked a target), adding Cloudflare Sandbox means moving the whole
project to Cloudflare Workers; follow
["Path B"](#path-b-currently-on-the-node-target) and **confirm with the user
before proceeding**.

For sandbox providers reachable from a Node-target project (Daytona, E2B,
Modal, Vercel, etc.), use `flue add` for those adapters instead.

## Figure out which path you're on

1. Check `vite.config.ts` for the `cloudflare()` plugin (from
   `@cloudflare/vite-plugin`) alongside `flue()`, and `flue.config.ts` for
   `target: 'cloudflare'`. Either is a strong signal for the Cloudflare
   target. (Dev and build are `vite dev` / `vite build` on both targets.)
2. Check for `cloudflare.config.ts` at the project root. Cloudflare-targeted
   Flue projects always have one.
3. Check `package.json` for `cf` and `@cloudflare/vite-plugin`.

Clear Cloudflare wiring: **Path A**. No Cloudflare wiring: **Path B**, and
confirm with the user first. Ambiguous: ask the user. Don't guess.

---

## Path A: Already on the Cloudflare target

Containers are a Workers Paid feature. `vite dev` builds and runs the
container in Docker, so a running Docker daemon is required locally.

1. Find the agent's generated Durable Object class name. It is
   `Flue<PascalName>Agent`, from the agent's identity (the exported
   function's name, or its `agentName` static): the `Assistant` agent's class
   is `FlueAssistantAgent`, an `IssueTriage` agent's is
   `FlueIssueTriageAgent`. `flueWorkerConfig()` (in `vite.config.ts`)
   declares it in the Worker's `exports` for you, so `cloudflare.config.ts`
   doesn't name it yet.

2. In the user's `cloudflare.config.ts`, define the container with
   `defineContainer()`, list it in the top-level `containers`, and attach it
   to the agent's class with an `exports` entry. An entry you write for a
   generated class replaces Flue's, so keep `storage: 'sqlite'`:

   ```ts
   import { defineConfig, defineContainer, exports } from 'cf/config';

   const sandbox = defineContainer({
     name: 'assistant-sandbox',
     schedulingPolicy: 'durable-object',
     images: { sandbox: { dockerfile: './Dockerfile' } },
   });

   export default defineConfig({
     worker: {
       // ...the existing name, compatibilityDate, env, triggers
       exports: {
         FlueAssistantAgent: exports.durableObject({ storage: 'sqlite', container: sandbox }),
       },
     },
     containers: [sandbox],
   });
   ```

   Merge it into the existing configuration. Each agent that needs a sandbox
   gets its own container (with its own `name`) and `exports` entry. The
   `images` key (`sandbox`) is how the agent reads the built image:
   `getDurableObjectContainer().images.sandbox`. When the agent can use
   Cloudflare's managed `cloudflare/debian-trixie` image (Node.js 24 on
   Debian Trixie, with no git, curl, or Python), omit `images` and skip
   step 3.

3. Add a `Dockerfile` at the project root. Commands and file operations run
   through bash and GNU coreutils, which Debian and Node images include
   (Alpine and BusyBox images don't). Add the tools the user's agent needs:

   ```dockerfile
   FROM node:24-trixie-slim

   RUN apt-get update \
       && apt-get install -y --no-install-recommends ca-certificates curl git python3 \
       && rm -rf /var/lib/apt/lists/*

   RUN mkdir -p /workspace
   CMD ["sleep", "infinity"]
   ```

   The main process must keep running: the container stops when it exits,
   which is why the image runs `sleep infinity`.

4. Attach the sandbox in the agent. Every option except
   `inactivityTimeoutMs` and `cwd` goes to `ctx.container.start()`
   unchanged. A named image is read inside the `useSandbox()` function,
   because `getDurableObjectContainer()` only works inside the agent's
   Durable Object:

   ```ts
   'use agent';
   import { useModel, useSandbox } from '@flue/runtime';
   import { cloudflareSandbox, getDurableObjectContainer } from '@flue/runtime/cloudflare';

   export function Assistant() {
     useModel('anthropic/claude-opus-4-7');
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
     return 'You are a helpful assistant with a Linux sandbox.';
   }
   ```

   With the managed image, the factory needs nothing from the Durable Object
   and can live at module scope:

   ```ts
   const sandbox = cloudflareSandbox({
     image: 'cloudflare/debian-trixie',
     entrypoint: ['sleep', 'infinity'],
     enableInternet: false,
     inactivityTimeoutMs: 10 * 60 * 1000,
   });

   export function Assistant() {
     useSandbox(sandbox);
     return '…';
   }
   ```

   Ask the user before choosing `enableInternet`. `true` lets commands
   (`git clone`, `npm install`) reach any host, and lets anything the
   sandbox can read leave it. `false` blocks the Internet; Cloudflare's
   outbound handlers can then allow specific hosts:
   https://developers.cloudflare.com/sandbox/network/

   `inactivityTimeoutMs` (at most 6 hours) is how long the container, with
   its files and processes, keeps running after the agent's Durable Object
   goes idle. Files end with the container. `instance` sets the size
   (`lite` when omitted; `standard-1` … `standard-4`). `cwd` is the sandbox's
   working directory (`/` when omitted); it must exist in the image.

   The `'use agent'` directive registers the agent. Mount its router in
   `app.ts` (`app.route('/agents/<name>', createAgentRouter(Assistant))`,
   with `createAgentRouter` from `@flue/runtime/routing`) if it needs an
   HTTP endpoint.

5. Typecheck the project (`npx tsc --noEmit`), then tell the user to run
   `vite dev` with Docker running, and to deploy with
   `cf deploy --secrets-file .env`. Auth is the user's normal Cloudflare
   account auth via `cf auth login`. To verify, send the
   agent a message that makes it run a shell command, such as
   `uname -a && pwd`.

---

## Path B: Currently on the Node target

**Stop. Confirm with the user first.**

A Cloudflare Sandbox is a container attached to a Durable Object, which only
exists inside a Cloudflare Worker. Using it means the whole Flue project
deploys to Cloudflare Workers instead of Node:

- `cloudflare({ config: flueWorkerConfig() })` (the plugin from
  `@cloudflare/vite-plugin`, the customizer from `@flue/vite`) goes in
  `vite.config.ts` after `flue()`; that plugin's presence selects the
  Cloudflare target.
- `cf` and `@cloudflare/vite-plugin` become dependencies.
- A `cloudflare.config.ts` holds the Worker config and the container
  definitions. Flue declares each agent's generated
  `Flue<PascalName>Agent` class there for you.
- `cf` authentication (`cf auth login`) and a Cloudflare account with
  Containers (a Workers Paid feature).
- Node-only code in the user's agents (`node:fs`, `net`, `child_process`,
  long-lived background work) needs rethinking on the Workers runtime.

Before doing any of this, **ask the user**:

1. Should this whole project deploy on Cloudflare Workers? (yes/no)
2. Do you have a Cloudflare account with Containers access?

If they say no to either, **stop and recommend an alternative** that keeps
the project on Node:

- **Daytona** (`flue add sandbox daytona`)
- **E2B** (`flue add sandbox e2b`)
- **Modal** (`flue add sandbox modal`)
- **Vercel Sandbox** (`flue add sandbox vercel`)
- **boxd** (`flue add sandbox boxd`)
- **exe.dev** (`flue add sandbox exedev`)

If they say yes, don't do it in one shot. Walk them through the Cloudflare
deploy guide section by section, confirming the basics work on the Cloudflare
target before adding the sandbox with Path A:

> https://flueframework.com/docs/ecosystem/deploy/cloudflare/

---

## Hard rules

- **Do not** write a Durable Object class, a `cloudflare.ts` export, or a
  Durable Object binding for the sandbox. The container attaches to the
  agent's existing generated class through that class's `exports` entry.
- **Do not** create a `sandboxes/cloudflare.ts` file. Import
  `cloudflareSandbox` and `getDurableObjectContainer` from
  `@flue/runtime/cloudflare`, never from `@flue/runtime/internal`.
- **Do not** call `getDurableObjectContainer()` at module scope; call it
  inside the `useSandbox()` function.
- **Do not** choose `enableInternet` silently. Ask the user.
- **Do not** silently move a Node-target project to Cloudflare. Always
  confirm first.
- **Do not** invent a Cloudflare account, API token, or `account_id`. The
  user authenticates with `cf auth login` (or `CLOUDFLARE_API_TOKEN` in
  CI); never guess values.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change, and preserve customizations. This blueprint has no primary marked file, so comparison is the durable update path; do not add a marker to an auxiliary or deployment file.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.

### Version 2 — 2026-12-08

Flue's Cloudflare target moved from `wrangler.jsonc` to `cloudflare.config.ts` (`@cloudflare/vite-plugin` 2 and `cf`). The container no longer goes in a `wrangler.jsonc` `containers` entry keyed by `class_name`. Define it with `defineContainer()`, list it in the top-level `containers`, and attach it to the agent's generated class with an `exports` entry that keeps `storage: 'sqlite'`. Deploy with `cf deploy --secrets-file .env` and authenticate with `cf auth login`. The agent code and the `Dockerfile` don't change.

```diff
--- a/wrangler.jsonc
+++ b/wrangler.jsonc
@@ -1,9 +1,0 @@
-  "containers": [
-    {
-      "class_name": "FlueAssistantAgent",
-      "scheduling_policy": "durable_object",
-      "images": {
-        "sandbox": { "dockerfile": "./Dockerfile" }
-      }
-    }
-  ]
--- a/cloudflare.config.ts
+++ b/cloudflare.config.ts
@@ -1,7 +1,17 @@
-import { defineConfig } from 'cf/config';
+import { defineConfig, defineContainer, exports } from 'cf/config';
+
+const sandbox = defineContainer({
+  name: 'assistant-sandbox',
+  schedulingPolicy: 'durable-object',
+  images: { sandbox: { dockerfile: './Dockerfile' } },
+});
 
 export default defineConfig({
   worker: {
     // ...
+    exports: {
+      FlueAssistantAgent: exports.durableObject({ storage: 'sqlite', container: sandbox }),
+    },
   },
+  containers: [sandbox],
 });
```
