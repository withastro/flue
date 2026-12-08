---
title: flue run
description: Reference for running one agent module locally, transport-free, from the command line.
lastReviewedAt: 2026-10-18
---

## Synopsis

```bash
flue run <path> --message <text> [--name <agent>] [--id <id>] [--initial-data <json>] [--request-id <id>] [--env <path>] [--json]
```

## Description

`flue run` executes one agent module in the local Node.js process. It submits one message to one agent instance, follows the conversation with the SDK's [`watch()`](/docs/sdk/flue-client/#watch) and streams its progress to stderr, prints the final assistant text to stdout, and exits. No server is created, no port is bound, and no build artifacts are written. Only the agent module and its imports are loaded, never `app.ts`. A module that imports a `cloudflare:*` specifier fails with the import chain and a pointer at `vite dev`.

Instances persist between invocations, so `--id` continues an instance an earlier run created. Storage comes from the project's `db` entry when one resolves (see [Configuration](/docs/reference/configuration/)), otherwise from `sqlite()` in `node_modules/.cache/flue/run/`, one SQLite file per instance, never wiped. `flue.config.*` is discovered from the current working directory, and only its `target`, `app`, `db`, `cloudflare`, and `agents` fields are read. The `.env` file next to the config file (or in the current directory without one) is loaded before the run; a variable already set in the shell wins over the file.

## Options

| Option                  | Description                                                                                                                                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<path>`                | The agent module, resolved from the current working directory. The `'use agent'` directive is not required. A value that is not a file and does not look like a path is rejected as a name.                                                     |
| `-m, --message <text>`  | The user message. Required.                                                                                                                                                                                                                     |
| `--name <agent>`        | The agent to run when the module exports several. Matches the agent's `agentName` static when set, otherwise its exported function name. Required when the module exports more than one agent.                                                  |
| `--id <id>`             | Instance id to create or continue. Defaults to a fresh `instance_<ULID>`, as `init()` mints, printed on stderr.                                                                                                                                 |
| `--initial-data <json>` | Creation data, read with [`useInitialData()`](/docs/reference/agent-hooks-api/#useinitialdata). Applied only when this run creates the instance and ignored on continues.                                                                       |
| `--request-id <id>`     | A deduplication key for this message, scoped to the instance. A run that repeats the key on the same instance admits nothing new: it reads the original submission's reply, so a retried CI job converges instead of sending its message twice. |
| `--json`                | Print one JSON envelope to stdout instead of the reply text.                                                                                                                                                                                    |
| `--env <path>`          | Load this `.env`-format file instead of the default `.env`. Relative paths resolve from the config file's directory. A path that does not exist is rejected.                                                                                    |

## Output

The final assistant text prints to stdout. Progress (the assistant's streamed text and thinking, each tool call as it starts and ends, retries, compactions, and failed responses), status rows, and the agent's own `console.log`, `console.info`, and `console.debug` output go to stderr, so stdout stays pipeable. With `--json`, stdout is exactly one envelope. When the submission settles, it is the [`AgentReply`](/docs/sdk/flue-client/#agentreply) plus the instance `id` and the `agent`:

```json
{
  "id": "support-4821",
  "agent": "Support",
  "submissionId": 3,
  "requestId": "triage-17307",
  "status": "done",
  "text": "The final assistant reply.",
  "data": {}
}
```

- `status` is `"done"` when the agent answered, or `"unanswered"` with a `reason` (`"aborted"` for an abort) and, when there is one, a `detail`.
- `data` holds the run's [`useDataWriter()`](/docs/reference/agent-hooks-api/#usedatawriter) parts by name, and `metadata` the response's metadata when it has any.
- A failure before the submission settles (module resolution, config, storage, admission) prints `{ "error": { message, type?, details?, dev? } }`, with no `status`. The typed fields are present when the error is a [`FlueError`](/docs/reference/errors/).

The exit code is `0` for a `done` reply, `1` for an `unanswered` reply with any reason but `aborted` and for setup or admission errors, `130` for an aborted reply or `SIGINT`, and `143` for `SIGTERM`. A signal aborts the instance's work and waits up to five seconds for the aborted reply before exiting.

## Examples

```bash
# Run an agent once and print its reply
flue run src/agents/hello.ts -m "Hi there"

# Continue the same instance across invocations
flue run src/agents/support.ts -m "It fails on startup." --id support-4821
flue run src/agents/support.ts -m "Node 22, macOS."      --id support-4821

# Pick one agent from a multi-agent module
flue run src/agents/team.ts --name SecondShift -m "Take over."

# CI: seed creation data, send once across retries, capture the envelope
flue run src/agents/triage.ts -m "Triage this." --id "issue-$N" --initial-data '{"issue": 17307}' --request-id "triage-$N" --json

# Extract the reply text from the envelope
flue run src/agents/hello.ts -m "Run the demo." --json | jq -r .text

# Load staging credentials for one run
flue run src/agents/hello.ts -m "Hi" --env .env.staging
```
