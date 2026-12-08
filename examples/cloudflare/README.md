# Cloudflare example agents

This directory exercises Flue's Cloudflare-specific surfaces. Each agent's
instances live in their own Durable Object class, hosted on the Agents SDK's
`PiHarness`, which wakes an evicted object to finish interrupted work.

The app is built with Vite: `flue()` from `@flue/vite` plus the official
`@cloudflare/vite-plugin` in `vite.config.ts` (flue first — it prepares the
generated Worker entry and merged wrangler config the Cloudflare plugin
consumes). Agent modules carry the `'use agent'` directive, `src/app.ts`
mounts each agent's routes explicitly, and `src/cloudflare.ts` holds the
non-HTTP Worker handlers.

## What is here

| File                                    | Demonstrates                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| `src/agents/with-cloudflare-binding.ts` | Routing model traffic through the Workers AI binding (no API keys).                  |
| `src/cloudflare.ts`                     | A `scheduled` handler reaching an agent instance from Worker code with `dispatch()`. |

## Setup

Install deps:

```bash
pnpm install
```

Build the workspace packages once (a fresh checkout has stale `dist/`
directories):

```bash
pnpm run build -F @flue/runtime -F @flue/vite
```

The agent uses the Workers AI binding, so no provider API keys are required;
`vite dev` reaches Workers AI through your `wrangler login` session. The
binding is remote-only, so `vite dev` needs either `wrangler login` or
`cloudflare({ remoteBindings: false })` in `vite.config.ts`. If you
switch it to a non-Cloudflare model, put the matching provider key in `.env`
at the project root (see
[the Cloudflare deployment guide](https://flueframework.com/docs/ecosystem/deploy/cloudflare/) for the full story).

## Running

```bash
# Dev server (local workerd via the Cloudflare Vite plugin)
pnpm run dev

# Production build (deployable Worker output under dist/)
pnpm run build
```

Deliver a message (202 with a receipt), then read the settled reply or follow
the conversation's events (port printed by `vite dev`):

```bash
curl -X POST 'http://localhost:5173/agents/with-cloudflare-binding/test-1' \
  -H 'Content-Type: application/json' -d '{"message": "Say hello."}'
# → { "submissionId": 1 }

curl 'http://localhost:5173/agents/with-cloudflare-binding/test-1/submissions/1?wait=30'
curl -H 'Accept: text/event-stream' 'http://localhost:5173/agents/with-cloudflare-binding/test-1'
```

Trigger the scheduled handler in dev:

```bash
curl 'http://localhost:5173/cdn-cgi/handler/scheduled'
curl 'http://localhost:5173/agents/with-cloudflare-binding/daily-briefing/submissions/1?wait=30'
```

## Adding an agent

Export a capitalized function from a module whose first statement is
`'use agent'`, mount it in `src/app.ts`, and append a migration tag for its
generated class (`Flue<PascalName>Agent`) to `wrangler.jsonc`. Removing one
appends a `deleted_classes` tag instead.
