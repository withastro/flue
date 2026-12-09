# Flue

Flue is a TypeScript framework for building autonomous AI agents and running them anywhere. An agent is a plain exported function: hooks in its body compose its capabilities — model (`useModel`), tools, skills, sandboxes, state — and its return value is its instruction. Agents live in durable conversations: accepted input survives crashes, restarts, and redeploys, and interrupted work recovers to a deterministic state. Applications build with Vite (the `flue()` plugin plus an explicit `app.ts` route map) and deploy to Node.js or Cloudflare Workers from the same source, with persistence adapters (SQLite, Postgres, MySQL, MongoDB, Redis, and more), channel blueprints that turn provider webhooks (Slack, GitHub, Telegram, ...) into agent conversations, and clients — the Flue Agent SDK (`@flue/sdk`), `@flue/react`, and the `flue` CLI — for driving conversations over HTTP or from code. The model layer is [Pi](https://pi.dev)'s provider protocol, used directly.

## Flue follows Pi

Flue 3 is built on Pi (Pi Durable) and follows it by default. Where Pi supports something, Flue supports it the way Pi does: with Pi's own implementation and APIs rather than a Flue version of them, and with Pi's defaults (what is opt-in in Pi is opt-in in Flue). Before adding a Flue option or API, check whether Pi's own pieces already do it through `useExtension()` or by passing them through; if they do, document that instead. The same holds for types: use Pi's type when one exists, keep it as wide as Pi declares it rather than narrowing it to how Flue calls it, and treat a Flue type that mostly duplicates a Pi one as a candidate to replace. On a Pi upgrade, adopt Pi's behavior changes instead of adding Flue-side layers that preserve the old behavior. Breaking from Pi is rare and needs a reason.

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

## Working in this repo

```
pnpm install
pnpm build          # turbo build across the workspace
pnpm check:types    # typecheck (excludes apps-www)
pnpm format         # format your work
pnpm run check      # the full check bar: build, lint, knip, types, tests, Cloudflare integration
```

- `pnpm run check` at the repo root must pass before work is done.
- `demo/` is a live test bed: large changes to client-visible behavior (streaming, conversation projection, the SDK wire contract) should be verified in it in a browser. See `demo/README.md`.
- Write plans to `plans/` (gitignored) with a `YYYY-MM-DD` filename prefix.
- Treat code-review feedback as input, not requirements. Act only on a concrete correctness or durability risk within the requested scope, supported by a failure scenario or violated invariant and `file:line` evidence. Don't accept a reviewer's severity label, proposed fix, or scope expansion at face value, and don't make changes solely to satisfy repeated reviews. One review is enough for most work; spot-check post-review fixes instead of re-reviewing, and give any fresh reviewer the context it lacks.
- After adding a docs page, run `node scripts/prepare-publish.mjs` and commit the regenerated `skills/flue/SKILL.md`. The CLI test suite fails until the tracked catalog is back in sync.

## Releases

Maintainers cut releases with the release skill (`.opencode/skills/release`), which is the authority on the steps: every public package is versioned in lockstep, the changelog is updated, the full check bar runs, and the release is committed as `chore: release v<VERSION>`, tagged, and pushed. Pushing the tag runs the Release workflow (`.github/workflows/release.yml`), which publishes to npm with trusted publishing and provenance. The sites deploy afterwards with `pnpm run deploy` in `apps/www` and `apps/docs` (`beta.flueframework.com` unless `--mode production`).

## Errors

Flue uses a deliberate two-tier error model — match the tier to whether a caller could reasonably catch the failure:

- **Structured `FlueError` subclasses** (from `packages/runtime/src/errors.ts`) for failures a developer or SDK consumer could catch and branch on: wire/HTTP errors, admission rejections, and any runtime failure that crosses a programmatic boundary. If no existing class fits, add one following the structured-constructor pattern: machine-readable fields in `meta`, caller-safe prose in `details`, developer-only guidance (filesystem paths, setup mechanics) in `dev` — never in the caller-visible message. Consumers distinguish these via `instanceof` checks against exported classes and structured fields; error message strings are not API, and tests should assert on class and structured data rather than message text.
- **Plain `throw new Error('[flue] ...')` is acceptable** for failures nobody catches programmatically because hitting them means the _code_ is wrong, not the input: authoring-time misuse of a programmatic entry point (`dispatch()`/`init()` called wrong), render-time hook misuse (a hook used outside a render, `useModel` used twice), and internal should-never-happen invariants. Converting these to `FlueError` subclasses is churn, not an improvement — do not do it, and do not flag them as violations. Every public error class the runtime defines extends `FlueError` and exposes its `meta` fields as typed instance fields too; the one exception is `FlueApiError`, the `@flue/sdk` class `@flue/runtime` re-exports, which extends `Error` and carries the HTTP rendering of a `FlueError`.

## Testing

Tests live in `<package>/test/`. Keep the suite small. A test earns its place only when it protects behavior a Flue user (app developer, SDK consumer, CLI user) would notice breaking, a plausible change could break it, and nothing else already guarantees it: Pi's own behavior, the type system, or a Flue test at a higher level. Aim for one representative test per user-facing feature. Don't test misuse the types already forbid, re-verify what Pi does, enumerate option or parser permutations, or pin variants of an error message.

Design tests from observable contracts, not implementation structure. Prefer the highest practical public interface: user-facing behavior for public APIs and explicit consumer-facing behavior for stable internal subsystem boundaries. Do not test private helpers directly when their behavior is already exercised through a meaningful interface.

Do not add a regression test for every change. Before adding coverage, ask whether a reasonable suite designed from scratch would intentionally protect this behavior and whether the test is likely to catch a plausible future regression. Prefer tests for durable contracts and meaningful failure modes. Skip tests for incidental implementation details, rare edge cases, and fixes whose corrected form is already the natural result of the surrounding design. Every test makes a behavior harder to change before 1.0, so add one only when that constraint is valuable.

Use `describe('someFunction()')` or `describe('SomeManager')` for the subject under test. Nested `describe()` blocks may name methods or narrower interface states. Name every test with the explicit `it('X when Y')` format so the expected behavior and condition are clear. A reasonable internal refactor should not require test changes unless the observable contract changes.

Prefer explicit, self-contained `it()` blocks over deduplication. Copy-paste in tests is acceptable when it keeps each behavior readable in isolation and makes failures obvious. Avoid `it.each()` unless the cases are genuinely linear and remain clearer as a table. Avoid complex or nested helpers and dynamic test data flow.

Use small fixture helpers only for incidental plumbing that is not under test, such as creating a default environment or initializing a session harness. Do not introduce helpers merely to save a few repeated lines when they construct the subject under test, behavior-relevant inputs, or expected outputs. Keep those values inline in each `it()` block so a reviewer can understand the behavior without following indirection and later edits cannot silently change several tests at once.

Avoid extensive mocking, especially mocks of entire files, packages, or modules. Prefer testing through a real lightweight boundary, a small explicit fake for an injected interface, or a narrow transport fixture. If an existing design makes broad mocking unavoidable, treat that as a design smell: record the cleanup opportunity and document the temporary mock in the test.

When adding or redesigning coverage, create and review behavior stubs before implementing assertions. Do not map old tests one-for-one: retain only behaviors that protect an intentional contract. Do not add tests solely to preserve deprecated behavior, migration guidance, or backwards-compatibility shims unless explicitly requested.

Prefer changes that simplify the system over narrow patches that preserve accidental complexity. When fixing a bug or adding a feature, look for shared abstractions or obsolete branches that can be removed as part of the change, especially when this reduces distinct code paths or semantics. Do not expand into speculative redesign; call out meaningful user-facing behavior or migration tradeoffs before simplifying them away.
