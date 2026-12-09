---
title: Deploy to Cloudflare
description: Build and deploy Flue agents on Cloudflare Workers with Vite.
lastReviewedAt: 2026-09-14
---

Build and deploy Flue agents on Cloudflare Workers. This guide walks you through the different kinds of agents you can build — from simple prompt-and-response endpoints to full coding agents backed by persistent storage and remote sandboxes.

By the end, you will have a Flue agent running on Cloudflare Workers, and you will know how to add subagents, R2-backed context, Cloudflare sandboxes, and Durable Object storage.

On Cloudflare, Flue is two Vite plugins side by side: `flue()` from `@flue/vite` plus the official `@cloudflare/vite-plugin`. `flue()` scans your `'use agent'` modules, generates the Worker entry (one Durable Object class per agent), and adds its contributions to the Worker config your `cloudflare.config.ts` declares; the Cloudflare plugin owns workerd dev and the deployable Worker output, and the `cf` CLI deploys it.

## Hello World

The simplest agent — no container, no storage, just a prompt and a reply.

### 1. Set up your project

```bash
mkdir my-flue-worker && cd my-flue-worker
npm init -y
npm install @flue/runtime hono
npm install -D @flue/vite @cloudflare/vite-plugin vite cf
```

Flue builds on `agents`, Cloudflare's Agents SDK: each generated Durable Object is the SDK's `Agent` class hosting one agent instance on the SDK's `PiHarness`, while Flue keeps ownership of application routing. `@flue/vite` ships the SDK as its own dependency, so each Flue release runs against the SDK version it was tested with and your project doesn't declare it. To run a different SDK version, add your own `agents` dependency; a copy installed in your project always wins.

```ts title="vite.config.ts"
import { cloudflare } from '@cloudflare/vite-plugin';
import { flue, flueWorkerConfig } from '@flue/vite';
import { defineConfig } from 'vite';

// flue() must come before cloudflare(): it scans the project before the
// Cloudflare plugin loads cloudflare.config.ts. Pass flueWorkerConfig() to
// cloudflare() so the plugin picks up the generated Worker entry and the
// per-agent Durable Object exports.
export default defineConfig({
  plugins: [flue(), cloudflare({ config: flueWorkerConfig() })],
});
```

```jsonc title="package.json"
{
  "type": "module",
  "scripts": {
    "dev": "vite dev",
    "build": "vite build",
    "deploy": "cf deploy",
  },
}
```

`"type": "module"` is required: `@cloudflare/vite-plugin` is ESM-only, and without it Vite loads `vite.config.ts` with `require()` and fails to resolve the plugin.

### 2. Create your first agent

An agent module is an ordinary TypeScript file plus one line: the `'use agent'` directive. The directive is how an agent joins the application — the build scans your source root for marked modules, every exported function with a capitalized name is an agent, and the build emits one Durable Object class per agent. The function's name becomes the agent's durable identity (an optional `Translator.agentName = '...'` string-literal static overrides it).

```typescript title="src/agents/translator.ts"
'use agent';
import { useModel } from '@flue/runtime';

export function Translator() {
  useModel('anthropic/claude-sonnet-4-6');
  return 'Translate the user message into the requested language. Reply with the translation only.';
}
```

Agents that need a filesystem attach one with `useSandbox(...)`. The lightest option is an in-memory sandbox powered by [just-bash](https://github.com/vercel-labs/just-bash), which needs no container; see [Sandboxes](/docs/guide/sandboxes/).

### 3. Create app.ts — the route map

`app.ts` is the only required file. Its default export owns the request pipeline; each mounted agent route forwards to that agent's Durable Object, and everything else is just a Hono app running in the Worker isolate:

```typescript title="src/app.ts"
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { Translator } from './agents/translator.ts';

const app = new Hono();

app.route('/agents/translator', createAgentRouter(Translator));
app.get('/api/ping', (c) => c.text('pong'));

export default app;
```

The mount path is yours to choose; the exported function's name (the agent's durable identity) is what keys its agent instances and the Durable Object class. See [Routing](/docs/guide/routing/).

### 4. Configure the Worker

`cloudflare.config.ts` at the project root holds the Worker's configuration: its name, compatibility date, bindings, and triggers. Create it before running any `cf` command in the project, because `cf` otherwise runs Cloudflare's automatic project configuration and writes a configuration of its own:

```ts title="cloudflare.config.ts"
import { defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
  },
});
```

Flue declares every agent's Durable Object class in the Worker's `exports`, so the file names no agents. Class names derive from agent identities (the exported function's name, or its `agentName` static override): the `Translator` agent produces the class `FlueTranslatorAgent`, and an `IssueTriage` agent would produce `FlueIssueTriageAgent`. Flue adds the `nodejs_compat` flag and requires a `compatibilityDate` of `2026-04-01` or newer.

**Adding an agent is a pair**: the `'use agent'` file and the `app.route(...)` mount. Renaming an agent **function** is a storage-identity change, because the class name follows the identity, which follows the function name unless an `agentName` static pins it. The next deploy fails until `cloudflare.config.ts` declares the old class `renamed` to the new one, which keeps the deployed Durable Objects. Renaming the file alone changes nothing, and re-mounting an agent at a different URL is not an identity change. See [Renaming and removing agents](/docs/guide/cloudflare-target/#renaming-and-removing-agents).

### 5. Add your API key

Declare each provider API key as a secret in `cloudflare.config.ts`. Only declared secrets reach the Worker:

```ts title="cloudflare.config.ts"
import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    env: {
      ANTHROPIC_API_KEY: bindings.secret(),
    },
  },
});
```

For local development, put the value in `.env` at the project root:

```bash
cat > .env <<'EOF'
ANTHROPIC_API_KEY="your-api-key"
EOF

printf '\n.dev.vars*\n.env*\n' >> .gitignore
```

Use the variable name your provider expects — `ANTHROPIC_API_KEY` for Anthropic, `OPENAI_API_KEY` for OpenAI, and so on. Do not commit local secret files. The Cloudflare plugin also reads `.env.local` and the mode-specific `.env.<mode>` files. A `.dev.vars` file takes precedence: when it exists, the Worker's secrets come from it alone.

Alternatively, route model traffic through the [Workers AI binding](/docs/guide/models/) (`cloudflare/...` model specifiers) and skip API keys entirely.

A deployed Worker reads its secrets from Cloudflare, not from a local file. Upload them with a deploy:

```bash
npx cf deploy --secrets-file .env
```

`cf workers secrets update <NAME> --worker my-flue-worker` adds a single secret to the deployed Worker.

### 6. Try it locally

`vite dev` runs the Worker in local workerd through the official Cloudflare Vite integration, with Flue's generated entry and Worker config:

```bash
npx vite dev
```

Then talk to the agent. An agent instance lives at the mount path plus any id you choose, and each instance is one Durable Object:

```bash
curl -X POST 'http://localhost:5173/agents/translator/demo-1' \
  -H "Content-Type: application/json" \
  -d '{"message": "Translate to French: Hello world"}'
# → 202 { "submissionId": 1 }

# wait up to 30 seconds for the settled reply
curl 'http://localhost:5173/agents/translator/demo-1/submissions/<submissionId>?wait=30'
```

Application code should use the [Flue Agent SDK](/docs/sdk/overview/). `createFlueClient({ url }).dispatch(...)` admits the message, `read()` resolves with the settled reply, and `watch()` follows the conversation.

Adding or removing an agent file regenerates the Worker entry and its Durable Object exports automatically; body edits inside an agent are ordinary hot updates.

Route middleware (plain Hono middleware applied at the agent's mount path in `app.ts`, before the `createAgentRouter(...)` mount) sees the original inbound HTTP request before Flue forwards it to the agent's Durable Object. Agent processing happens after admission and does not persist or reconstruct the caller's original headers, cookies, query parameters, URL, or body. Authenticate before admission and carry any non-secret correlation you need later in application-owned input or storage.

`flue run` does not emulate Cloudflare: it is Node-local, and agent modules that import `cloudflare:*` fail under it with a pointer at `vite dev`.

### 7. Build and deploy

```bash
npx cf auth login
npx cf deploy
```

`cf deploy` runs `vite build`, validates the output the Cloudflare plugin writes into `.cloudflare/output/`, and deploys it to the account you signed in to. Run `cf deploy --dry-run` first to build and check without uploading. `vite build` alone produces the same output without deploying.

Flue never rewrites your `cloudflare.config.ts`. The Cloudflare plugin loads it, and `flueWorkerConfig()` adds Flue's contributions to the loaded config: the generated Worker entry, the `nodejs_compat` flag, and one Durable Object export per scanned agent.

### Serving assets from the same Worker

Workers static assets are served before your Worker script unless `assets.runWorkerFirst` says otherwise. If a single Worker serves a front-end build and application routes that invoke Flue, include every application-owned API prefix — including every prefix where `app.ts` mounts agents or channels — in `runWorkerFirst` so those requests reach Hono instead of the asset handler or SPA fallback:

```ts title="cloudflare.config.ts"
import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    env: { ASSETS: bindings.assets() },
    assets: {
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api/*', '/agents/*', '/channels/*'],
    },
  },
});
```

Adjust the prefixes to match your `app.ts` route map.

### Extending the Worker

Add an optional `src/cloudflare.ts` module (path configurable via the `cloudflare` field in `flue.config.ts`) when your deployment needs native Cloudflare capabilities outside Flue's generated agent classes. Named exports become top-level Worker exports, which lets the same Worker define application-owned Durable Objects:

```ts title="src/cloudflare.ts"
import { DurableObject } from 'cloudflare:workers';

export class SalesforceAuthCache extends DurableObject {
  async refreshIfNeeded() {
    return await this.ctx.storage.get('token');
  }
}
```

Declare the class in the Worker's `exports` and bind it in `env`, in your project-root `cloudflare.config.ts`:

```ts title="cloudflare.config.ts"
import { bindings, defineConfig, exports } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    env: {
      SALESFORCE_AUTH_CACHE: bindings.durableObject({
        worker: 'my-flue-worker',
        exportName: 'SalesforceAuthCache',
      }),
    },
    exports: {
      SalesforceAuthCache: exports.durableObject({ storage: 'sqlite' }),
    },
  },
});
```

Your agents receive the namespace through `env.SALESFORCE_AUTH_CACHE`. A Durable Object class without an `exports` entry fails when the Worker starts. Keep bindings, exports, and containers in `cloudflare.config.ts`; `cloudflare.ts` provides the Worker code exports but does not infer deployment topology.

An optional default export adds non-HTTP Worker handlers:

```ts
export default {
  async scheduled(_controller, env) {
    await env.SALESFORCE_AUTH_CACHE.getByName('default').refreshIfNeeded();
  },
};
```

Use `app.ts` for custom HTTP routes and middleware. `cloudflare.ts` must not export a default `fetch` handler because Flue keeps HTTP composition in `app.ts`.

## Subagents

`useSubagent(...)` declares a named delegate the model can hand focused work to via a task:

```typescript title="src/agents/assistant.ts"
'use agent';
import { useModel, useSubagent } from '@flue/runtime';

function Triager() {
  return 'Search thoroughly, cite sources, and stay concise.';
}

export function Assistant() {
  useModel('anthropic/claude-sonnet-4-6');
  useSubagent({
    name: 'triager',
    description: 'Researches a topic thoroughly and reports back with cited sources.',
    agent: Triager,
  });
  return 'Delegate research to the `triager` subagent via a task.';
}
```

## Using the sandbox

An agent without `useSandbox(...)` has no filesystem or shell tools, which is fine for stateless prompt-and-response agents like the translator above. Agents that need files can attach an in-memory [just-bash](https://github.com/vercel-labs/just-bash) sandbox, which runs inside the Worker with no container. A tool declared with `sandbox: true` receives the sandbox and can seed it with context:

```typescript title="src/agents/support.ts"
'use agent';
import { bash, useModel, useSandbox, useTool } from '@flue/runtime';
import { Bash } from 'just-bash';

const articles = bash(() => new Bash());

export function Support() {
  useModel('anthropic/claude-sonnet-4-6');
  useSandbox(articles);
  useTool({
    name: 'load_articles',
    description: 'Load the help-center articles into /workspace/articles.',
    sandbox: true,
    async run({ sandbox, context }) {
      const created = await sandbox.createDir('/workspace/articles', { recursive: true }, context);
      if (!created.ok) throw created.error;
      const written = await sandbox.writeFile(
        '/workspace/articles/reset-password.md',
        '# Reset your password\n\nUse the account settings page to request a password reset email.',
        context,
      );
      if (!written.ok) throw written.error;
      return 'The articles are in /workspace/articles.';
    },
  });
  return 'Before answering a support request, call `load_articles`, search the articles, and answer from them.';
}
```

The agent searches and reads these files with its built-in `read` and `bash` tools. A just-bash sandbox is fast and cheap. Its filesystem lives in memory, so seed it again whenever the agent needs the files. If an application needs durable external storage or a full Linux environment, choose and own a sandbox adapter appropriate to that requirement.

## Adding a Cloudflare Sandbox

For agents that need a full Linux environment with git, Node.js, Python, or system packages, run a [Cloudflare Sandbox](/docs/ecosystem/sandboxes/cloudflare/): a container on the agent's own Durable Object, one per agent instance.

If you'd rather connect to an external provider, such as Daytona, see [Connect a Daytona Sandbox](/docs/ecosystem/sandboxes/daytona/).

Containers are a [Workers Paid](https://developers.cloudflare.com/containers/platform/pricing/) feature, and `vite dev` needs the Docker daemon running to build and start the image.

Define the container in `cloudflare.config.ts`, list it in `containers`, and attach it to the agent's generated class with an `exports` entry. The entry replaces the one Flue generates for the class, so it keeps `storage: 'sqlite'`:

```ts title="cloudflare.config.ts"
import { defineConfig, defineContainer, exports } from 'cf/config';

const sandbox = defineContainer({
  name: 'assistant-sandbox',
  schedulingPolicy: 'durable-object',
  images: { sandbox: { dockerfile: './Dockerfile' } },
});

export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    exports: {
      FlueAssistantAgent: exports.durableObject({ storage: 'sqlite', container: sandbox }),
    },
  },
  containers: [sandbox],
});
```

Commit a `Dockerfile` at the project root. Its main process must keep running, and the image needs bash and GNU coreutils:

```dockerfile
FROM node:24-trixie-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git python3 \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace
CMD ["sleep", "infinity"]
```

Attach the container in the agent. The named image is read with `getDurableObjectContainer()` inside the `useSandbox()` function:

```typescript title="src/agents/assistant.ts"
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
  return 'You have a full Linux sandbox. Use it to complete whatever the user asks.';
}
```

Each agent that needs a sandbox gets its own container and `exports` entry, so different agents can run different images. To keep credentials out of the container, keep `enableInternet: false` and route requests through an outbound handler in your Worker; see Cloudflare's [Credentials and network access](https://developers.cloudflare.com/sandbox/network/).

### When to use a Cloudflare Sandbox

A **just-bash sandbox** starts in milliseconds, works from files the agent or its tools write, provides the file tools and a basic shell, and suits high-traffic, high-scale agents. A **Cloudflare Sandbox** takes seconds to start in exchange for a full Linux environment (git, Node.js, Python, browsers), whose files last as long as its container keeps running.

Most agents don't need a container. Start with a just-bash sandbox, or none, and only add a Cloudflare Sandbox when you need the full environment.

## Conversation persistence

Each agent instance is one Durable Object, and everything Flue stores for it (conversations, submissions, and agent state) lives in that object's SQLite database. `db.ts` is a Node-only convention; on Cloudflare, Durable Object SQLite is the storage, and a `db.ts` in the source root is a build error.

Filesystem durability remains a separate decision. A just-bash sandbox keeps its filesystem in memory and must not be treated as durable because conversation state is stored in a Durable Object. A Cloudflare Sandbox keeps its files while its container runs; files that must outlive the container belong in storage such as R2.

Clients read the conversation snapshot with a `GET` on the instance URL, or follow its events as Server-Sent Events; see the [HTTP Protocol](/docs/reference/http-protocol/).

## Interruption and recovery semantics

A deployment or code update can reset a Durable Object while an agent is running. Accepted messages are stored in the object's SQLite before they run, and the Agents SDK's `PiHarness` schedules a wake-up that restarts an evicted object to finish its work, so the interrupted run continues without a new request. Direct HTTP messages and dispatched input to one agent instance share one queue. Losing an HTTP response does not cancel accepted work; read its reply later with the receipt's `submissionId`.

A tool call that was running when the object reset reruns only when the tool is declared `replay: 'safe'`. Any other interrupted tool call ends with an interrupted error result that the model sees, and the run continues from there. External effects remain application-owned: a rerun replay-safe tool or an explicit caller retry can repeat them, so correlate effects with `submissionId` or an application-level idempotency key.

Submitted messages are durable application data and are retained with the conversation. Treat them as sensitive: do not submit secrets unless your application retention and access policy permits storing them.

For jobs that require durable step-level continuation outside an agent, implement those steps with [Cloudflare Workflows](https://developers.cloudflare.com/workflows/).

## Sandbox context

`AGENTS.md` and skills are optional workspace-context files that the agent reads from its sandbox. They live at conventional paths inside whatever sandbox the agent is using: Flue looks for `<cwd>/AGENTS.md` (or `CLAUDE.md`) and `<cwd>/.agents/skills/<name>/SKILL.md`. Whatever's there gets loaded; whatever isn't, doesn't. Most agents don't need either to do useful work.

If you want to use them, put them in your sandbox. How you do that depends on which sandbox you're using: write them in through a `sandbox: true` tool for a just-bash sandbox, or `COPY` them in for a container.

**Skills** are reusable agent tasks defined as markdown files in `.agents/skills/`:

`.agents/skills/greet/SKILL.md`:

```markdown
---
name: greet
description: Generate a personalized greeting for a given name.
---

Given the name provided in the arguments, generate a warm, personalized
greeting. Keep it to one or two sentences.
```

**`AGENTS.md`** in the sandbox's working directory joins the agent's system prompt and provides global context about the project.

The model loads a skill with its `activate_skill` tool when a request matches the skill's description, and the agent's instructions can name a skill to direct it.

## Building and deploying

```bash
# Local development (reads declared secrets from .dev.vars or .env)
npx vite dev

# Build the deployable Worker output into .cloudflare/output/
npx vite build

# Build and deploy, uploading the declared secrets from .env
npx cf deploy --secrets-file .env
```

Every mounted agent's instances are addressable at your chosen mount path:

```bash
curl -X POST 'https://my-agent.<your-subdomain>.workers.dev/agents/translator/customer-123' \
  -H "Content-Type: application/json" \
  -d '{"message": "Translate to French: Hello world"}'
```

Read the conversation snapshot with `GET .../agents/translator/customer-123`, or send `Accept: text/event-stream` to follow its events live (see the [HTTP Protocol](/docs/reference/http-protocol/)).

### Choosing a sandbox strategy

Here's the progression of sandbox types available on Cloudflare, from simplest to most powerful:

1. **No sandbox**: an agent function without `useSandbox(...)`. The agent has no file or shell tools. Good for prompt-and-response agents.
2. **just-bash sandbox**: `useSandbox(() => bash(() => new Bash()), [])`, with an in-memory filesystem and shell. Use a `sandbox: true` tool's `sandbox` to write files and configure the workspace. Fast and cheap, good for agents that need small amounts of static context.
3. **Cloudflare Sandbox**: a full Linux container on the agent's own Durable Object, via `cloudflareSandbox()`. For coding agents, complex dev environments, and anything that needs real system tools.

Start simple. Move up when you need to.

## Logs

Enable [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) for the deployed Worker in `cloudflare.config.ts`:

```ts title="cloudflare.config.ts"
export default defineConfig({
  worker: {
    name: 'my-flue-worker',
    compatibilityDate: '2026-06-01',
    observability: { enabled: true },
  },
});
```

Console output from `app.ts`, agent tools, and the agent Durable Objects then appears in the [Workers Observability](https://developers.cloudflare.com/workers/observability/) dashboard. See Cloudflare's documentation for sampling, retention, and pricing.
