---
title: Deploy Agents on Fly.io
description: Deploy Flue agents to Fly.io as a long-running Docker app on Fly Machines.
lastReviewedAt: 2026-07-21
---

A Flue server is a long-running HTTP service, not a serverless function, so deploy it to Fly Machines that stay up rather than scaling to zero between requests. `fly launch` builds the [Flue Docker image](/docs/ecosystem/deploy/docker/) and runs it on Machines, which suit a stateful, always-on server well.

## Launch from the Dockerfile

With a [Flue Dockerfile](/docs/ecosystem/deploy/docker/) at the project root, `fly launch` detects it, registers the build, and generates a `fly.toml`. The image is built and deployed by `fly deploy` — `fly launch` only records how to build it.

```bash
fly launch
fly deploy
```

The Dockerfile builds `dist/server.mjs` (`npx vite build`, with the `flue()` plugin in `vite.config.ts`) and starts it with `node dist/server.mjs`. The server binds `PORT` (default 3000), so set `ENV PORT` in the image — or whatever port the image exposes — and make `internal_port` in `fly.toml` match it. The build externalizes dependencies, so `node_modules` must be present in the image at runtime.

## fly.toml essentials

`fly launch` writes a starter `fly.toml`. The fields that matter for a Flue server:

```toml
app = "my-flue-agents"
primary_region = "iad"

[http_service]
  internal_port = 8080         # must match the image's PORT / EXPOSE
  force_https = true
  auto_stop_machines = "off"   # keep the server up; see below
  auto_start_machines = true
  min_machines_running = 1

  [[http_service.checks]]
    method = "GET"
    path = "/health"           # must be defined in app.ts; Flue adds none
    interval = "30s"
    timeout = "5s"
    grace_period = "10s"

[[vm]]
  size = "shared-cpu-1x"
  memory = "512mb"
```

`auto_stop_machines` and `auto_start_machines` are meant to move together. Leaving auto-stop on (`"stop"` or `"suspend"`) with `min_machines_running = 0` is scale-to-zero, which suits stateless web apps and not a Flue server: a stopped Machine severs any in-flight streaming connection and discards in-memory agent instances. Keep at least one Machine running with `auto_stop_machines = "off"` (or `min_machines_running = 1`), and keep durable state on a volume or in a database.

## Secrets

Provider keys and model configuration are secrets, exposed to the app as environment variables on every Machine. `fly secrets set` restarts the Machines to apply them; the built server reads only this start-time environment, so a `.env` file is not used in production.

```bash
fly secrets set ANTHROPIC_API_KEY=sk-ant-...
fly secrets set MODEL_SPECIFIER=anthropic/claude-sonnet-4-6
```

Use the env var your provider expects — `ANTHROPIC_API_KEY` for Anthropic, `OPENAI_API_KEY` for OpenAI, and so on. `MODEL_SPECIFIER` is optional and only read if your app consults it.

## Persistence

On Node.js, agent instances live in memory by default, which is lost whenever the Machine restarts. To keep them, create a [Fly Volume](https://docs.fly.io/launch/volume-storage) and mount it into the Machine:

```bash
fly volumes create flue_data -r iad
```

```toml
[mounts]
  source = "flue_data"
  destination = "/data"
```

Then export a file-backed storage from `db.ts`:

```typescript title="src/db.ts"
import { sqlite } from '@flue/runtime/node';

export default sqlite('/data/flue');
```

`sqlite(directory)` writes one SQLite file per agent instance. A volume belongs to one Machine and its data is not replicated, so this layout fits a single Machine, or several Machines that each serve their own set of agent instances.

To share state across Machines, provision [Fly Managed Postgres](https://fly.io/docs/mpg/) (MPG) instead. `fly mpg create` prompts for a name, region, and plan (or pass `--name` / `--region` / `--plan`); `fly mpg attach` sets `DATABASE_URL` as a secret on the app and restarts it:

```bash
fly mpg create
fly mpg attach <cluster-id> -a my-flue-agents
```

Flue has no built-in Postgres storage, so build one for your project with the database blueprint and have it read `DATABASE_URL`:

```bash
flue add database https://node-postgres.com
```

Each agent instance still needs one live owner: route every request for an instance to the same Machine. See [Database](/docs/guide/database/) for `db.ts` and the storage contract.

## Health and streaming

Flue does not generate a `/health` route — define one in `app.ts` for the `[[http_service.checks]]` path above, or drop the check. Fly's HTTP checks expect a 2xx and do not follow redirects, so with `force_https = true` either run the check over `https` or add `X-Forwarded-Proto = "https"` to its headers.

Clients observe a conversation with a long-lived `GET` on the instance URL that streams Server-Sent Events. Keep at least one Machine running so auto-stop does not cut these connections. For long-running work, keep the receipt's `submissionId` and wait on the submission URL, which holds each request for up to 30 seconds, instead of holding one blocking request; a reconnecting stream starts again from the current conversation view. See the [HTTP Protocol](/docs/reference/http-protocol/).

## Going further

- **Regions and scaling.** `fly scale count` adds Machines and `fly scale vm` resizes them. Multi-Machine deployments need routing that keeps each agent instance on one live Machine, plus shared storage when another Machine must take an instance over.
- **Scheduled agents.** Use Fly [scheduled Machines](https://fly.io/docs/machines/) to call the deployed application's authenticated agent endpoint with a `POST` to an agent instance URL with a `kind: 'signal'` message. Calling the deployed application avoids building and starting another local runtime for every fire. See [Schedules](/docs/guide/schedules/).

## References

- [fly.toml configuration reference](https://fly.io/docs/reference/configuration/) — `[http_service]`, `[[http_service.checks]]`, `[[vm]]` fields and accepted values
- [Deploy an app](https://fly.io/docs/launch/deploy/) — the `fly launch` / `fly deploy` flow and Dockerfile detection
- [Add volume storage](https://docs.fly.io/launch/volume-storage) — `fly volumes create` and the `[mounts]` section
- [Managed Postgres: create and connect](https://fly.io/docs/mpg/create-and-connect/) — `fly mpg create` / `fly mpg attach` and the `DATABASE_URL` secret
- [Deploying Node.js apps to Fly.io](https://sevic.dev/nodejs-deployment-flyio/) — a community walkthrough of the same Node/Docker deploy path
