---
title: Deploy Agents on Railway
description: Run the Flue Node server as a long-running Railway service.
lastReviewedAt: 2026-07-21
---

Flue's Node target is a long-running HTTP server, not a serverless function, so it deploys to Railway as a standard service that stays up between requests. This guide covers the Railway-specific setup; the build itself is the same `node` target described in [Deploy Agents on Node.js](/docs/ecosystem/deploy/node/) — `npx vite build` (with the `flue()` plugin in `vite.config.ts`) produces `dist/server.mjs`, which you start with `node dist/server.mjs`.

Railway owns the platform: building the repo, injecting `PORT`, running the start command, provisioning volumes and databases. Flue owns the server it starts. The two meet at the build command, the start command, and a handful of environment variables.

## Build and start

Railway builds a connected repo with [Railpack](https://railpack.com), which auto-detects Node projects with zero configuration. Set the build and start commands so Railpack compiles the Flue Node target and launches the generated server:

- **Build command** — `npm ci && npx vite build`
- **Start command** — `node dist/server.mjs`

The build externalizes your dependencies rather than bundling them, so `node_modules` must be present at runtime. `npm ci` installs them; keep `vite` and `@flue/vite` available to the build command. The built server reads only the environment present when it starts — it does not load `.env` — so configuration lives in Railway variables, not a committed file.

To build from a container instead, drop the Dockerfile from [Deploy Agents with Docker](/docs/ecosystem/deploy/docker/) at the repo root. Railway detects a root `Dockerfile` (capital `D`) and builds with it in place of Railpack; point at a non-standard path with the `RAILWAY_DOCKERFILE_PATH` variable.

## Config as code

Pin the build and deploy settings in a `railway.json` (or `railway.toml`) at the repo root so they travel with the code rather than living only in the dashboard:

```json title="railway.json"
{
  "$schema": "https://railway.com/railway.schema.json",
  "build": {
    "builder": "RAILPACK",
    "buildCommand": "npm ci && npx vite build"
  },
  "deploy": {
    "startCommand": "node dist/server.mjs",
    "healthcheckPath": "/health",
    "restartPolicyType": "ON_FAILURE"
  }
}
```

Set `build.builder` to `DOCKERFILE` (with `build.dockerfilePath` if non-standard) to use the Docker path instead. `deploy.healthcheckPath` only works if your application exposes that route — see [Health and streaming](#health-and-streaming) below.

## Environment variables

Set variables on the service's **Variables** tab. Flue needs the API key for your model provider, plus an optional model specifier:

| Variable                               | Purpose                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | Authenticates calls to your model provider.                                                             |
| `MODEL_SPECIFIER`                      | Optional default model, e.g. `anthropic/claude-sonnet-4-6`, if your app reads one from the environment. |

Use the variable name your provider expects, and **seal** the provider key so its value is supplied to builds and deploys but never readable back through the dashboard or API (sealing is one-way — a sealed variable cannot be un-sealed). Railway injects `PORT` automatically and the server binds it on `0.0.0.0` (defaulting to `3000` only when unset), so leave `PORT` unset and let Railway choose it — binding to `0.0.0.0` rather than `localhost` is what lets Railway's proxy reach the service.

## Persistence

The Node target keeps agent instances in memory by default. That state is lost on every restart and redeploy.

To keep instances on a single service, attach a [volume](https://docs.railway.com/reference/volumes) mounted at `/data` and export a file-backed storage from `db.ts`:

```typescript title="src/db.ts"
import { sqlite } from '@flue/runtime/node';

export default sqlite('/data/flue');
```

`sqlite(directory)` writes one SQLite file per agent instance. Railway services with a volume cannot use replicas, and a redeploy briefly stops the old deployment before the new one mounts the volume.

For a database instead, add a Railway Postgres service (**+ New > Database > PostgreSQL**) to the same project. The database exposes a `DATABASE_URL`; wire it into your Flue service with a reference variable rather than copying the value:

```
DATABASE_URL=${{Postgres.DATABASE_URL}}
```

Flue has no built-in Postgres storage, so build one for your project with the database blueprint and have it read `DATABASE_URL`:

```bash
flue add database https://node-postgres.com
```

A shared database does not enable active-active ownership of one agent instance: route each instance to one live Node process and avoid overlapping owners during replacement. See [Database](/docs/guide/database/) for `db.ts` and the storage contract.

## Health and streaming

Flue does not generate a `/health` route. If you set `deploy.healthcheckPath`, define the matching route in `app.ts` — otherwise Railway's check never passes and the deploy is held back. Without a health check, Railway considers the deploy ready once the process binds `PORT`.

Clients observe a conversation with a long-lived `GET` on the instance URL that streams Server-Sent Events, and wait for replies on the submission URL, which holds each request for up to 30 seconds. A client that reconnects receives a fresh snapshot of the conversation before new events. Railway's edge proxy keeps active streams open, but treat any single request as bounded; move genuinely long work to a scheduled trigger or separate worker. See the [HTTP Protocol](/docs/reference/http-protocol/).

## Going further

- **Scheduled agents.** Invoke the deployed application's authenticated agent endpoint from a **Cron Schedule** with a `POST` to an agent instance URL with a `kind: 'signal'` message. This avoids rebuilding and starting a second application runtime for every fire. Railway enforces a minimum interval of five minutes, evaluates schedules in UTC, and skips a fire if the previous run is still active. See [Schedules](/docs/guide/schedules/).
- **Queue-backed workers.** For continuous, queue-driven delivery, run a second always-on service that sends messages to agent instances and waits for their replies, or have application code call `dispatch(...)` for asynchronous delivery identified by the receipt's `submissionId`. A worker service has no public port; it just runs `node dist/server.mjs` (or a custom entry) and processes work.

## References

- [Config as code](https://docs.railway.com/reference/config-as-code) — official `railway.json`/`railway.toml` field reference (`build.builder`, `buildCommand`, `startCommand`, `healthcheckPath`, `restartPolicyType`).
- [Variables](https://docs.railway.com/guides/variables) — official guide to variables, sealed secrets, and the `${{Service.VAR}}` reference syntax.
- [Volumes](https://docs.railway.com/reference/volumes) — official volume limits, including no replicas on a service with a volume.
- [Cron jobs](https://docs.railway.com/reference/cron-jobs) — official scheduling rules: UTC, five-minute minimum, skip-if-active.
- [Deploy an Express app](https://docs.railway.com/guides/express) — Railway's worked example of deploying a standard Node server.
