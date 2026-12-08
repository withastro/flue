---
title: Deploy Agents on Render
description: Run the Flue Node server as a long-running Render web service.
lastReviewedAt: 2026-07-21
---

Flue's Node target is a long-running HTTP server, not a serverless function, so it deploys to Render as a web service that stays up between requests. This guide covers the Render-specific setup; the build itself is the same `node` target described in [Deploy Agents on Node.js](/docs/ecosystem/deploy/node/) — `npx vite build` (with the `flue()` plugin in `vite.config.ts`) produces `dist/server.mjs`, which you start with `node dist/server.mjs`.

The fastest start is the [Flue template](https://render.com/templates/flue): a one-click Blueprint that provisions a Node web service running the translation and assistant agents. The rest of this guide explains what it sets up.

## Deploy

Render reads a Blueprint — a `render.yaml` at the repo root — to provision the service as code. A Flue web service is a Node runtime with the build and start commands from the Node guide:

```yaml title="render.yaml"
services:
  - type: web
    name: flue-agents
    runtime: node
    plan: free
    buildCommand: npm ci && npx vite build
    startCommand: node dist/server.mjs
    healthCheckPath: /health
    envVars:
      - key: ANTHROPIC_API_KEY
        sync: false
```

- `buildCommand` compiles the Flue Node target. The build externalizes your dependencies rather than bundling them, so `node_modules` must be present at runtime — `npm ci` installs them, and `vite` plus `@flue/vite` must be available to the build command.
- `startCommand` runs the generated server, which binds the `PORT` Render injects and serves agent conversations at whatever paths `app.ts` mounts them.
- `healthCheckPath` lets Render verify each deploy before shifting traffic to it — but only if your application defines that route (see [Health and streaming](#health-and-streaming)).

Push the file and create a Blueprint from the Render Dashboard (**New > Blueprint**), or click **Deploy to Render** from a template. Render copies the template repo to your GitHub account, prompts for any `sync: false` secrets, and deploys. To auto-deploy on every push, set `autoDeployTrigger: commit` on the service (this replaces the deprecated `autoDeploy` field).

The template uses `plan: free`, so first deploys cost nothing. Free web services spin down after 15 minutes without inbound traffic, and the next request pays a cold start of about a minute while the Node process restarts. In-memory agent instances are also lost across that restart. For agents that see sporadic production traffic, move to `starter` or higher to keep the service warm, and add durable storage.

## Environment and secrets

The built server reads only the environment present when it starts — it does not load `.env` — so configuration lives in Render environment variables, set in the Dashboard or declared in `render.yaml`. Flue needs the API key for your model provider, plus an optional model specifier:

| Variable                               | Purpose                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | Authenticates calls to your model provider. Use the name your provider expects.                         |
| `MODEL_SPECIFIER`                      | Optional default model, e.g. `anthropic/claude-sonnet-4-6`, if your app reads one from the environment. |

Declare secret values with `sync: false` so they stay out of the Blueprint — Render prompts for them on first deploy and stores them on the service. Non-secret values like a model specifier can carry a literal `value`:

```yaml
envVars:
  - key: MODEL_SPECIFIER
    value: anthropic/claude-sonnet-4-6
  - key: ANTHROPIC_API_KEY
    sync: false
```

Render ignores `sync: false` variables when updating an existing Blueprint, so rotate those secrets from the Dashboard.

## Persistence

The Node target keeps agent instances in memory by default. That state is lost on every restart, deploy, and free-plan spin-down.

To keep instances on a paid single-instance service, attach a [persistent disk](https://render.com/docs/disks) mounted at `/data` and export a file-backed storage from `db.ts`:

```typescript title="src/db.ts"
import { sqlite } from '@flue/runtime/node';

export default sqlite('/data/flue');
```

`sqlite(directory)` writes one SQLite file per agent instance. A service with a disk cannot scale to multiple instances, and Render stops the old instance before starting the new one on each deploy.

For a database instead, add a Render Postgres database to the Blueprint and wire its connection string into the web service with `fromDatabase`:

```yaml title="render.yaml"
databases:
  - name: flue-db
    plan: basic-256mb

services:
  - type: web
    name: flue-agents
    runtime: node
    plan: starter
    buildCommand: npm ci && npx vite build
    startCommand: node dist/server.mjs
    healthCheckPath: /health
    envVars:
      - key: DATABASE_URL
        fromDatabase:
          name: flue-db
          property: connectionString
      - key: ANTHROPIC_API_KEY
        sync: false
```

`fromDatabase` supplies the database's internal connection string, the one Render recommends for services in the same account and region since it stays on the private network. Flue has no built-in Postgres storage, so build one for your project with the database blueprint and have it read `DATABASE_URL`:

```bash
flue add database https://node-postgres.com
```

A shared database does not enable active-active ownership of one agent instance: route each instance to one live Node process and avoid overlapping owners during replacement. See [Database](/docs/guide/database/) for `db.ts` and the storage contract. A `free` Postgres database expires 30 days after creation; use a `basic-256mb` or larger plan for anything you intend to keep.

## Health and streaming

Flue does not generate a `/health` route. If you set `healthCheckPath`, define the matching route in `app.ts` — otherwise the check never passes and Render holds the deploy back. Drop `healthCheckPath` if you don't want a health gate.

Clients observe a conversation with a long-lived `GET` on the instance URL that streams Server-Sent Events. Render imposes no fixed idle timeout and allows a request to run up to 100 minutes. Instance replacement can still close connections, so keep the receipt's `submissionId` and wait on the submission URL, which holds each request for up to 30 seconds, rather than holding one blocking request open. A reconnecting stream starts again from the current conversation view. The server's `SIGTERM` shutdown delay (default 30s, up to 300s via `maxShutdownDelaySeconds`) governs graceful shutdown. See the [HTTP Protocol](/docs/reference/http-protocol/).

## Going further

- **Scheduled agents.** Model periodic tasks as a Render cron job that calls the deployed application's authenticated agent endpoint with a `POST` to an agent instance URL with a `kind: 'signal'` message. Calling the deployed application avoids rebuilding and starting a second runtime for every fire. Render runs at most one instance of a given cron job at a time and stops a run after 12 hours. See [Schedules](/docs/guide/schedules/).
- **Background workers.** For continuous, queue-driven delivery, add a `type: worker` service. A worker has no public port; it runs `node dist/server.mjs` (or a custom entry), sends messages to agent instances and waits for their replies, or has application code call `dispatch(...)` for asynchronous delivery identified by the receipt's `submissionId`.

## References

- [Blueprint YAML reference](https://render.com/docs/blueprint-spec) — official `render.yaml` field reference: `type`, `runtime`, `buildCommand`, `startCommand`, `healthCheckPath`, `envVars` with `sync: false`, `autoDeployTrigger`, `databases`, and `fromDatabase`.
- [Free instances](https://render.com/docs/free) — official spin-down (15 min), cold-start, and free-Postgres expiry (30 days) behavior.
- [Persistent disks](https://render.com/docs/disks) — official single-instance and deploy-downtime behavior for services with a disk.
- [Connect to Render Postgres](https://render.com/docs/postgresql-creating-connecting) — official internal vs. external connection string guidance.
- [Cron jobs](https://render.com/docs/cronjobs) — official scheduling rules: UTC, standard cron syntax, single active run, 12-hour max.
- [Background workers](https://render.com/docs/background-workers) — official guide to no-public-port worker services.
- [Real-time AI chat infrastructure](https://render.com/articles/real-time-ai-chat-websockets-infrastructure) — Render's own write-up of the 100-minute max request duration and persistent-connection model for streaming.
