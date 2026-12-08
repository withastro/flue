# Flue

Flue is a TypeScript framework for building autonomous AI agents and running them anywhere. An agent is a plain exported function: hooks in its body compose its capabilities — model (`useModel`), tools, skills, sandboxes, state — and its return value is its instruction. Agents live in durable conversations: accepted input survives crashes, restarts, and redeploys, and interrupted work recovers to a deterministic state. Applications build with Vite (the `flue()` plugin plus an explicit `app.ts` route map) and deploy to Node.js or Cloudflare Workers from the same source, with persistence adapters (SQLite, Postgres, MySQL, MongoDB, Redis, and more), channel blueprints that turn provider webhooks (Slack, GitHub, Telegram, ...) into agent conversations, and clients — the Flue Agent SDK (`@flue/sdk`), `@flue/react`, and the `flue` CLI — for driving conversations over HTTP or from code. The model layer is [Pi](https://pi.dev)'s provider protocol, used directly.

## Contributing

See `CONTRIBUTING.md` for the full picture. In short:

- **Bug reports** → https://github.com/withastro/flue/issues
- **Feature requests** → https://github.com/withastro/flue/discussions
- **Pull requests** are not accepted; they are automatically closed and converted into one of the two contribution types above.

## Vocabulary

Prefer Pi Durable's own terms wherever Pi has one; never invent a Flue name for a Pi concept.

```
Agent             — a capitalized exported function in a 'use agent' module; hooks in its body
                    attach tools, instructions, and state; its name is its durable identity
└─ AgentInstance  — URL `<id>`; one Pi Durable storage holding the instance's conversations
   └─ Conversation — the root Pi conversation; delegates and harness.prompt() calls own child conversations
      └─ Submission — one delivered message (dispatch(), HTTP POST), identified by its submissionId
         └─ Run    — Pi's generation run answering one or more submissions (steered messages join it)
            └─ Turn — one LLM round-trip
```

There are no workflows: a bounded code job is a tool with `harness: true`, whose `run` receives `harness`. "Run" means only Pi's generation run, never a job or a workflow execution. Agent instances have ids; submissions have generated `submissionId`s. Channels are plain Hono routes the app owns (scaffolded from `channel` blueprints) that verify the provider request and call `dispatch()`. Use "sandbox adapter" for project-owned sandbox implementations.

## Development

```
pnpm install
pnpm build          # turbo build across the workspace
pnpm check:types    # typecheck (excludes apps-www)
pnpm format         # format your work
```
