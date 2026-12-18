# Changelog

## Unreleased

### Fixes & Other Changes

- **Cloudflare agents run on the Agents SDK 0.37 (`agents` `^0.37.1` in `@flue/vite`), and Flue moves to Pi 1.10.0.** A project could not add a newer `agents` itself: from 0.36 the SDK needs Pi 1.9 or 1.10, and Flue pinned Pi 1.8.0. With 0.37, Pi tracing records content by default: when you export `piHarness` with `tracing`, spans now carry messages, system instructions, tool definitions, tool call arguments and results, and error text. To keep them out as before, add `content: false` to `tracing` (`{ exporter: env.OTLP, content: false }`). See [Trace agent runs](https://beta.flueframework.com/docs/guide/cloudflare-target/#trace-agent-runs) (#993).
- **The Pi upgrade is one-way for saved state.** Pi 1.10.0 migrates conversations and tasks saved by Pi 1.8.0 forward when it opens them, but Pi does not support opening state written by a newer release with an older one. Once you deploy this release, rolling back to a Flue release on Pi 1.8.0 is not supported.
- Updated Pi to 1.10.0.

## 3.0.0-beta.4 - 2026-12-11

### Fixes & Other Changes

- **On Cloudflare, a message, `initialData`, or persistent state too large to store is refused before anything is saved, and the instance stays usable.** Durable Object SQLite stores at most 8 MiB in one value, and a larger record failed in storage: a 500 for the caller, or a lost `usePersistentState` write with the tool recovered as interrupted. Flue now refuses a record over 8,323,072 bytes first. A message (whose text is stored twice, so from about 4 MB of text) or `initialData` over the limit is `payload_too_large` (413); a state write that would take the instance's state over it fails the tool call or hook that made it, saving none of its writes. See [Limits](https://beta.flueframework.com/docs/reference/agent-behavior/#limits) (#984).
- **Image attachments up to the documented 4,718,592 base64 characters are accepted.** The base64 check could overflow the stack on large images below that limit; an attachment over the limit is still `invalid_request` (400).

## 3.0.0-beta.3 - 2026-12-10

### New Features

- **Cloudflare agents can be traced with the Agents SDK's OpenTelemetry tracing.** Export `piHarness` from `cloudflare.ts` with a `tracing` option, and Flue passes it unchanged to the harness of every agent class in the Worker. Each run becomes an `invoke_agent` span named by the agent (`invoke_agent TriageAgent`), with a `chat` span for each model request and an `execute_tool` span for each tool call. The SDK marks this tracing as experimental. Its options and spans are the SDK's, and without the export nothing is traced. See [Trace agent runs](https://beta.flueframework.com/docs/guide/cloudflare-target/#trace-agent-runs) (#982).

  ```ts
  // src/cloudflare.ts
  import { env } from 'cloudflare:workers';

  export const piHarness = {
    tracing: { exporter: env.OTLP }, // an OTLP binding declared in cloudflare.config.ts
  };
  ```

### Fixes & Other Changes

- **`flue add` and `flue update` on a prerelease CLI fetch blueprints from `https://beta.flueframework.com/cli/blueprints/`.** A Flue 3 beta CLI read the stable site, which serves the Flue 2 blueprints, so it printed guides that reference removed packages and exports. Stable CLIs still read `https://flueframework.com/cli/blueprints/`.
- **A built Cloudflare Worker that exports its own Durable Object class from `cloudflare.ts` starts again.** The check that each such class is declared in `worker.exports` ran before the Worker's namespaces existed, so it threw `cloudflare.ts exports the Durable Object class "…", but cloudflare.config.ts declares no namespace for it` even for declared classes, and the Worker failed to start under `vite preview`. The check now uses the classes your `cloudflare.config.ts` declares (#978).
- **Reopening an agent instance reads only as far back as its newest delivered message.** It loaded up to 50 of the newest entries in full, inline images included, even ones compaction had dropped (#531).

## 3.0.0-beta.2 - 2026-12-09

### Headline changes

- **The Cloudflare target moves from Wrangler to `@cloudflare/vite-plugin` 2, the `cf` CLI, and `cloudflare.config.ts`.** Flue declares every agent's Durable Object in the Worker's `exports`, so the `migrations` history and the generated `FLUE_*_AGENT` bindings are gone; see [`wrangler.jsonc` becomes `cloudflare.config.ts`](https://beta.flueframework.com/docs/guide/migration/#wranglerjsonc-becomes-cloudflareconfigts) in the migration guide before your first `cf deploy`.

### Fixes & Other Changes

- **Gemini tool calls work through the Cloudflare binding.** The binding keeps each Gemini tool call's thought signature and sends it back on the next request, so the tool-result turn no longer fails with 400 / 7003.
- **`reply.data` includes data parts written by tools that end the run** with `control: { terminate: true }`.
- **The unknown-provider error says where to register a provider for both the server and `flue run`.**

## 3.0.0-beta.1 - 2026-12-07

Flue 3 is a beta, published to the `next` dist-tag (`npm i @flue/runtime@next`). It rebuilds Flue on [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable): every agent instance is a Pi Durable storage, and conversations, submissions, and runs are Pi's. Agent functions, hooks, routing, and `dispatch(...)` keep their shape. The [migration guide](https://beta.flueframework.com/docs/guide/migration/) covers every change from Flue 2 with before-and-after code, and the beta docs are at [beta.flueframework.com](https://beta.flueframework.com/docs/).

### Headline changes

- **Flue 2 data is not carried over.** Flue 3 reads nothing written by Flue 2; export what you need before upgrading.
- **Storage.** `db.ts` default-exports a storage that opens one Pi storage per instance: `sqlite(directory)`, `jsonl(directory)`, or `memory()` from `@flue/runtime/node`. The Flue 2 database packages are removed; generate a storage for any other backend with the database blueprint.
- **Sandboxes are Pi's `ExecutionEnv`,** and the built-in tools are Pi's coding tools (`read`, `write`, `edit`, `bash`).
- **A new wire protocol and SDK.** `@flue/sdk` and `@flue/react` follow the rebuilt instance HTTP surface: `POST /:id` answers `{ submissionId }`, `GET /:id` serves Pi's conversation view, and `init()` returns the SDK client.
- **Channels are blueprints.** The `@flue/<provider>` channel packages are removed; `flue add channel <provider>` generates a plain Hono route that calls `dispatch(...)`.
- **Telemetry is removed.** `observe()`, `instrument()`, `@flue/opentelemetry`, and Cloudflare tracing are gone; background failures go to `onReport()`.
- **Cloudflare** agents run on the Agents SDK's Pi harness, configured through `flueWorkerConfig()`.
- **MCP connections** use Pi's MCP client (Streamable HTTP).
- Updated Pi to 1.8.0.

## 2.3.1 - 2026-11-18

### Fixes & Other Changes

- **Updated `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to 1.5.2, fixing builds that picked up pi-ai 1.5.** `@flue/runtime` 2.3.0 imported TypeBox through `@earendil-works/pi-ai`, which stopped re-exporting it in 1.5.0, so a fresh install failed `vite build`. Flue now depends on `typebox` directly and requires pi `^1.5.0`; remove any overrides that held pi at 1.4. If your own code imports `Type` or `Static` from `@earendil-works/pi-ai`, import them from `typebox` instead. Pi now validates tool arguments with its own JSON Schema validator, which coerces a little more (for example `"3"` for a number) and words its validation errors differently. OpenAI-compatible requests with no tools no longer send `"tools": []`; set `compat.requiresToolsWithToolHistory: true` on models behind proxies that require it, such as older LiteLLM versions in front of Anthropic.
- **Workers AI binding models on the Responses API declare tools the way pi's own OpenAI provider does.** Since pi 1.4, the binding passed a boolean where pi expected a tool-support mode, so a model without deferred tool loading could leave tools added mid-conversation out of its request. Models that support mid-conversation tool additions now declare every tool through `additional_tools` input items.

## 2.3.0 - 2026-10-12

### New Features

- **Updated `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to 1.1.0.** New models resolve with no configuration, including Claude Sonnet 5.5 (`anthropic/claude-sonnet-5-5`), Claude Haiku 5.5 (`anthropic/claude-haiku-5-5`), and GPT-6.1 Sol (`openai/gpt-6.1-sol`). **Azure users must update:** Pi renamed the Azure provider from `azure-openai-responses` to `azure`, so change `azure-openai-responses/...` model specifiers and `providers` config entries to `azure`. The `AZURE_OPENAI_*` environment variables are unchanged. Tool and turn `durationMs` values now come from Pi's monotonic timing, so a tool's duration covers only its execution, not Flue's hooks or result storage.

### Fixes & Other Changes

- **`useAgentFinish` callbacks once again see state written during the response.** Since 2.2.0, finish hooks ran against the agent render from before the response's final turn, so a durable guard set by a finish callback — the documented `usePersistentState` pattern for appending a reminder once — was never observed: the callback re-appended on every cycle until the response failed at the runaway-loop ceiling. The agent now re-renders before each finish-hook cycle (#818).
- **`read_skill_resource` accepts a packaged skill path without its leading `/`.** Models often echo the advertised `/.flue/packaged-skills/...` path without the slash, and the read failed as not found (#781).
- **The local sandbox SIGKILLs a command's whole process group after the grace period, even when the shell exits first.** On an `exec()` timeout or abort, the pending SIGKILL was cancelled once the shell's pipes closed, so a process that ignored SIGTERM and held none of the shell's output kept running after `exec()` returned (#809).
- **Execution interceptors see `agentName` on model, tool, and shell steps, not only on the outer `agent` operation.** The root harness's execution context carried only the instance id, so an interceptor that branches per agent took its default branch on every step (#785).
- **`flue init --target cloudflare` scaffolds the Workers AI binding that keyless `cloudflare/...` models need, commented out in `wrangler.jsonc`.** The generated agent suggested switching to a keyless Cloudflare model but nothing declared `env.AI`; it now points at the binding to uncomment. The binding stays off by default because it reaches your Cloudflare account even in local dev (#739).
- **The E2B sandbox blueprint returns a non-zero exit from `exec()` instead of throwing.** E2B's `commands.run()` throws `CommandExitError` on a non-zero exit, so a failing command rejected with no command or stderr instead of resolving with its `exitCode`. The blueprint is bumped to version 2; run `flue update sandbox e2b` to update an existing integration (#805).

## 2.2.2 - 2026-09-28

### Fixes & Other Changes

- **Claude models on the `cloudflare-ai-gateway` provider are registered under Anthropic's dashed ids, fixing `404 not_found_error: model: claude-sonnet-4.6 was not found`.** Since Pi 0.84.3 the gateway catalog lists Claude models with dotted versions (`claude-sonnet-4.6`), but the gateway's native Anthropic endpoint forwards the model id to Anthropic, which only accepts dashed ids. Flue now registers these models under Anthropic's ids (`cloudflare-ai-gateway/claude-sonnet-4-6`); dotted specifiers still resolve to them. The `cloudflare` binding provider, which uses Cloudflare's dotted catalog names, is unchanged (#793).

## 2.2.1 - 2026-09-28

### Fixes & Other Changes

- **Model specifiers that stopped resolving after the Pi 0.87.1 upgrade resolve again.** Pi renamed the `cloudflare-ai-gateway` Claude model ids from dashed to dotted versions (`claude-sonnet-4-6` → `claude-sonnet-4.6`), so existing specifiers such as `cloudflare-ai-gateway/claude-sonnet-4-6` failed with `Unknown model ID`. When a model id is not in the catalog but matches exactly one catalog id that differs only in `-` versus `.` between version digits, Flue now resolves to that model and logs a one-time warning suggesting the current id (#791).

## 2.2.0 - 2026-09-28

### New Features

- **Bounded conversation history reads: long-running chats no longer transfer the whole transcript on every page load or reconnect.** `client.history({ limit })` reads only the newest messages — the snapshot keeps the head `offset`, the `incarnation`, and every settlement, and adds a `before` cursor. `client.historyBefore(cursor, { limit })` reads older messages one page at a time (the page size is required). `client.observe({ limit })` hydrates only the newest messages, then grows forward with live updates; rehydration after a reconnect reads from the window's oldest message so no gap opens, the runtime cuts `conversation-reset` snapshots to the same window, the observed state's `before` cursor feeds `historyBefore()`, and a changed cursor means the window re-based. A window never cuts out a message that can still receive live updates (such as a response still streaming above messages delivered after it), so it may hold more than `limit` messages. Cursors are opaque and bound to one stream generation: after the stream is reset and regrown, reads with an old cursor are rejected with `history_cursor_not_found` (410), even when message ids repeat, and `observe()` re-bases. `readSubmissionReply()` now requires `settlements`, so history pages are not accepted; it falls back to the latest assistant message only on a complete conversation, never on a bounded window where that message may belong to another submission. Unbounded reads are unchanged, and `@flue/react` still observes the whole conversation (#767).
- **Document attachments (PDFs) on user messages.** `DeliveredAttachment` is now a union of image and document attachments — `{ type: 'document', data, mimeType: 'application/pdf', filename? }` — accepted on `dispatch()`, the `init()` handle, and direct HTTP prompts. `session.prompt()`, `skill()`, and `task()` gain a `documents` option alongside `images`, and `@flue/react`'s `sendMessage()` gains a `documents` option. Documents are forwarded to the model as native document content: Anthropic `document` blocks, OpenAI (and Azure OpenAI) Responses `input_file` parts, and Google `inlineData`; on other model APIs the document is replaced in model context with a text placeholder saying it was omitted. Documents are stored like images — as canonical attachments projected as `file` parts with `mediaType: 'application/pdf'` — so existing conversations and persistence adapters need no migration. The SDK also exports `DeliveredImageAttachment` and `DeliveredDocumentAttachment` (#766).
- **Conversation messages carry a server-authored `timestamp`.** The ISO 8601 capture time of the underlying durable record is exposed in `history()`, `observe()`, and `useFlueAgent` for every role, including existing conversations; `metadata` remains entirely agent-authored. Conversation settlements carry the same `timestamp` for when the submission settled (#772).

### Fixes & Other Changes

- Updated `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to 0.87.1, adding support for GPT-6 Sol, GPT-6 Luna, and Claude Opus 5.5 — pass these models to `useModel()` without extra configuration. The model list at `https://flueframework.com/models.json` also includes them. There are no public API changes (#771).
- **Cloudflare-routed Anthropic models (`cloudflare/anthropic/*`) no longer fail with `betas: Extra inputs are not permitted` when the agent has tools.** Anthropic beta features are now sent in the `anthropic-beta` request header instead of the request body (#777).
- **Markdown and skill imports written as Node subpath imports now transform correctly.** Specifiers resolved through package.json `imports` (e.g. `import core from '#src/prompts/core.md'`) now transform like relative and package specifiers in both dev and production builds: `.md` imports load as markdown text and `SKILL.md` imports package the skill directory. Previously the leading `#` was mistaken for a fragment marker, the import was left untransformed, and Vite tried to parse the Markdown file as JavaScript. Queried forms (`?raw`, `?url`, ...) continue to be delegated to Vite (#780).

## 2.1.1 - 2026-09-23

### Fixes & Other Changes

- **`useFlueAgent`'s `status` stays `streaming` after a reload for an unsettled submission.** The reducer now derives active (unsettled) submission ids from the observed conversation — message `submissionId`s minus settled ids — instead of relying only on the in-memory admission receipt, which does not survive a reload. Previously a fresh hook would report `idle` for an admitted-but-silent prompt or a running tool call until the next assistant text part streamed (#756).
- **`useFlueAgent`'s `status` contract is clarified to match the reducer's actual aggregate behavior.** `status` reflects the observed conversation's activity — including submissions admitted out-of-band (webhooks, dispatches, other clients) — combined with the hook's in-memory local admission recollection. The README now documents the full precedence order (failed-local-settlement `error` → streaming text → `submitted` → active/recollected submission `streaming` → retained-failed-send `error` → `idle`) and notes that a locally-admitted submission that has not yet settled keeps `streaming` across empty or absent observations until it settles. A submission admitted but not yet materialized into a message at reload time is documented as a residual window (#757).
- **Tool arguments and results of every payload shape are recorded on the standard `gen_ai.tool.call.arguments` / `gen_ai.tool.call.result` attributes, so OTel backends can display them.** The shape-based diversion to the vendor `flue.tool.call.*` fallback keys is removed — those keys are no longer emitted, and their constants are retained for source compatibility. Payloads record exactly as before: objects/arrays as JSON strings, strings byte-for-byte within the content budget, other scalars as their JSON form (#748).
- **Trace content truncation now scales linearly for long message arrays.** Large traced conversations no longer repeatedly serialize the remaining history while fitting `gen_ai.input.messages` to the attribute budget, avoiding request latency and Cloudflare Durable Object CPU-limit resets (#743).
- **Flue packages and newly scaffolded applications can share a compatible Hono installation.** Hono dependencies now use `^4.12.32`, preventing fresh projects from installing a newer root Hono alongside the runtime's older exact version and failing typecheck (#741).
- A skill's `allowed-tools` field is documented as guidance. Flue accepts it for Agent Skills spec compatibility and does not enforce it; enforce authorization in your own tools and approval gates (#746).

## 2.1.0 - 2026-09-18

### New Features

- **Tools can declare a `timeoutMs` execution bound.** On expiry the harness aborts the tool's `context.signal` and settles the call with a `ToolTimeoutError` (the model sees `Tool "<name>" timed out after <ms>ms` and the conversation continues) instead of letting one hung call consume the submission's durability budget. The Tools guide and agent API reference document the option (#726).

  ```ts
  export const lookupCatalog = defineTool({
    name: 'lookup_catalog',
    description: 'Query the upstream catalog API.',
    input: v.object({ sku: v.string() }),
    timeoutMs: 15_000,
    async run({ data, signal }) {
      // Past 15s, `signal` aborts and the call settles with a ToolTimeoutError
      // the model sees — it can retry or change approach.
      const response = await fetch(`https://catalog.example.com/${data.sku}`, { signal });
      return { output: await response.json() };
    },
  });
  ```

- **Tools returned by `createMcpConnection()` retain the metadata the MCP server sent in its `tools/list` response, available as `tool.annotations`.** `defineTool()` and `useTool()` also accept `annotations`, so wrappers can carry the metadata forward. Flue does not automatically change a tool's behavior based on these server-supplied values; the MCP guide and Agent API reference document how trusted applications can inspect them and why server-supplied hints are not a security boundary (#732).

  ```ts
  const connection = await createMcpConnection(definition);
  const deleteIssue = connection.tools.find((tool) => tool.name.endsWith('delete_issue'));
  console.log(deleteIssue?.annotations?.destructiveHint); // true
  ```

- **Trace content budgets are configurable.** `createCloudflareTracing({ contentBudgetBytes })` and `createOpenTelemetryInstrumentation({ contentBudgetBytes })` override the default 56 KiB per-span content pool — raise it (e.g. `contentBudgetBytes: 200_000`) to ship fuller prompts and tool results to an observability backend that is not bound by workerd's 64 KiB span-attribute cap, or tighten it. The 128-byte sentinel floor and the shared-pool semantics are unchanged. On the Cloudflare target it is a tightening control only, since workerd's span-attribute cap is a platform limit no setting raises; the OpenTelemetry ecosystem page and Cloudflare target guide document the option (#727).
- **`@flue/react`'s `sendMessage` passes through every send control `client.send()` accepts (`idempotencyKey`, `initialData`, `uid`, `signal`, …) and resolves with the admission receipt (`AgentSendResult`) instead of `void`.** Retry a send safely by persisting a key before sending and reusing it when the request's outcome is uncertain — `receipt.submissionId` correlates with settlements, and `receipt.deduplicated` is true when a retry converged on an already-admitted send; a network failure does not prove the server rejected the prompt, so retrying later with the same key converges on the original submission (#724).

### Fixes & Other Changes

- **Two fixes in the configurable content budget.** An invalid `contentBudgetBytes` value (non-integer, too small, or too large) now throws a `TypeError` at setup instead of producing confusing trace content later, and the span that records conversation compaction now honors the configured budget, so its content is truncated or shipped consistently with every other span (#729).

## 2.0.8 - 2026-09-16

### Fixes & Other Changes

- **Interrupted submissions no longer retry forever when the recovery render throws.** Once the submission's durability deadline passes, a submission whose classification render keeps failing is settled as timed out instead of being re-rendered on every supervisor wake without ever consuming an attempt (#711).
- **Duplicate responses no longer appear after a model stream fails partway through and Flue retries it successfully.** Clients now see only the successful replacement response instead of the incomplete first attempt followed by the complete retry (#571).
- **The first streamed delta is no longer delayed by the full coalescing interval.** After a quiet period, the first delta now flushes to the durable stream immediately, so observers see output as soon as the model starts responding.
- **The Cloudflare binding's Anthropic gateway path maps the agent's `thinkingLevel` to an adaptive-thinking effort (`output_config.effort`).** `useModel` thinking levels now take effect on adaptive-thinking models instead of always running at Anthropic's default (#713).
- **The Cloudflare binding provider accepts a `cacheRetention` option (`'short'` or `'long'`) to enable Anthropic prompt caching for `anthropic/…` gateway models.** Repeated prefixes are served from cache at the cached input rate instead of paying full input price every turn. The default `'none'` keeps the previous behavior (#662).
- **Models synthesized from a dynamic model template are detectable via the exported `isDynamicModel()` helper, and the runtime warns once when such a model is first resolved.** Providers that serve model ids beyond their catalog (such as Workers AI) previously had their cost silently read as $0 with no way to tell "free" apart from "unknown" (#671).
- **GenAI trace content stays schema-valid when it cannot be fully represented.** Oversized, unserializable, or transform-failing messages under `gen_ai.input.messages` / `gen_ai.output.messages` fall back to a shape-preserving `role: "flue"` message (output fallbacks keep `finish_reason`) instead of a bare diagnostic string or an array element that violates the message schema (#686).
- The Cloudflare Sandbox documentation page now presents `flue add sandbox cloudflare` as a copyable prompt for your coding agent, with an explainer of what the blueprint-driven agent may do — installing `@cloudflare/sandbox`, wiring the Durable Object binding, migration, and container `Dockerfile`, and updating the agent to use the sandbox (#582).

## 2.0.7 - 2026-09-15

### Fixes & Other Changes

- **Installed packages once again include the bundled Flue documentation**, so commands such as `flue docs read guide/sandboxes` work out of the box.
- **Conversations no longer error with `Cannot continue from message role: assistant` after context compaction.** A completed response is now preserved through overflow compaction, so the next turn continues normally; only genuine provider overflow errors trigger a retry (#600).
- **Sessions that end through a terminating tool now compact their context as expected**, so the next turn starts from a manageable context instead of continuing to grow (#692).
- **Submissions no longer fail when a model length limit truncates a tool call batch.** Truncated batches now resume cleanly with their outcomes reconstructed instead of erroring out (#548).
- **Tool results are no longer lost when a submission is aborted mid-batch.** Completed tool calls keep their stored outcomes, and unexecuted calls are recorded as interrupted instead of being dropped (#683).
- **A harness tool invoking another harness tool, directly or indirectly, no longer recurses infinitely.** Parallel tool calls remain independent, and unrelated tools sharing a public name are still allowed (#561).
- **Tools without an output schema can return union-shaped results and still typecheck.** Inferred branch unions, optional object properties, readonly arrays, and explicit `undefined` now match what the runtime actually serializes (#617).
- **Workers AI conversations no longer stall on tool-call-only turns.** `null` or missing assistant content is treated as an absent text delta, and malformed non-string content is rejected with a clear error instead of being silently dropped (#639).
- **Cloudflare Anthropic gateway models keep catalog compatibility.** Completions through `anthropic-gateway` continue to work with the full catalog of model options (#689).
- **Cloudflare sandbox directory listings no longer collapse into a single entry.** `readdir` results are now correctly separated (#698).
- **Cloudflare traces carry submission, operation, and turn identifiers on agent, task, model, tool, and shell spans**, so trace fragments can be correlated across durable invocations (#624).
- Telemetry now marks model requests whose context includes a compaction summary, so compacted turns are distinguishable from ordinary ones (#623).
- Terminal telemetry for persisted submissions now includes the agent's output text, matching what direct prompts report (#621).
- **`@flue/sdk`'s `observe()` no longer applies a stale reconnect delay.** After a stream has been healthy for a full stream lifetime, the reconnect backoff resets, so a subsequent disconnect reconnects promptly (#696).
- **`useFlueAgent` callbacks no longer change identity on every store update.** They stay stable until the underlying session changes, preventing unnecessary re-renders and stale-effect churn (#555).
- **Markdown importers written in JSX (`.tsx`/`.jsx`) are now scanned correctly.** `SKILL.md` imports that belong to the Agents SDK's virtual skill registry are left to its owning plugin instead of being claimed by Flue's transform (#638).

## 2.0.6 - 2026-09-14

### Fixes & Other Changes

- **Published packages once again include the bundled Flue documentation.** The 2.0.4 and 2.0.5 releases omitted the generated `docs/` directories from `@flue/cli`, `@flue/runtime`, and `@flue/sdk`, causing commands such as `flue docs read guide/sandboxes` to fail.

## 2.0.5 - 2026-09-11

### Fixes & Other Changes

- **Published packages once again resolve internal Flue dependencies to the release version.** The 2.0.4 release accidentally shipped raw pnpm `workspace:` dependency specifiers, making affected packages impossible to install outside the workspace. The complete lockstep package set is republished as 2.0.5 through pnpm so every internal dependency resolves to 2.0.5 (#657).

## 2.0.4 - 2026-09-09

### Fixes & Other Changes

- **`"Connection error."` is now classified as a retryable model error.** The retryable-error matcher recognized `connection reset`/`connection refused`/`connection lost` but not a bare `connection error` — a transient "Connection error." (with its trailing period) fell through the pattern and terminated the submission as a hard failure. The matcher now also accepts `connection error` and the run retries it under the transient-error budget (#629).

## 2.0.3 - 2026-08-04

### Fixes & Other Changes

- **The Cloudflare Agents SDK (`agents`) is now a dependency of `@flue/vite` — projects no longer declare it.** The generated Worker entry is the only code that imports the SDK, so the package that generates it ships it, and every project runs the SDK version Flue was tested against instead of whatever a scaffolded range resolves to on install day; `flue init --target cloudflare` stops writing the dependency, and existing projects can delete theirs. A project that declares its own `agents` dependency still wins — the plugin only falls back to its bundled copy when the project's `node_modules` chain has none. This also unbreaks fresh installs, which failed on an `ai` peer conflict internal to `agents@0.14.5`, the newest version the scaffolded `^0.14.2` range had come to resolve (reported by Ben Buzbee). The scaffolded `wrangler` range moves to `^4.113.0`.

## 2.0.2 - 2026-08-04

### Fixes & Other Changes

- **Conditional tool additions are now cache-safe on models with deferred tool loading.** A tool mounted by the rerender that follows a settled tool batch is anchored to that batch's final tool result, so current first-party Anthropic models (Claude 4.5 and later, excluding Haiku) keep the added definition out of the cached prompt prefix instead of invalidating it; other providers ignore the anchor and their requests are unchanged. The anchor persists with the run and is restored on rehydration, so a rehydrated context matches the live loop exactly (the internal reduced-state format counter bumps to 2). The [Tools guide](https://flueframework.com/docs/guide/tools/) now states the actual cache contract: tool-set changes rewrite the native tools array and invalidate the provider prompt cache, except additions unlocked by a completed tool call on the models above (#545).
- **The `cloudflare-shell` blueprint is replaced by `cloudflare-computer`**, built on `@cloudflare/computer` — the successor to `@cloudflare/shell` that hosts a durable SQLite-backed workspace in the agent's own Durable Object with a `just-bash` shell backend, and can escalate to a container backend where a JavaScript shell isn't enough. The adapter provides a real `exec()` and keeps the framework's standard tool set instead of substituting a code tool. `flue add cloudflare-shell` and the old docs URLs redirect to the successor.
- Cloudflare trace spans whose terminal event never arrives (their operation orphaned by deadline force-settlement or recovery) are force-closed when the submission settles, so the run's `invoke_agent` root span no longer vanishes from the trace. Forced closes carry a `flue.span.forced_close` attribute, and span-close failures are reported instead of swallowed.
- **The sandbox types are renamed to match their roles; the old names remain as deprecated aliases.** `SessionEnv` → `Sandbox` (the live environment handle behind `harness.sandbox` and the standard tools), `SandboxApi` → `SandboxDriver` (the per-provider interface a sandbox adapter implements), `createSandboxSessionEnv()` → `sandboxFromDriver()`, `SessionToolFactory`/`SessionToolFactoryOptions` → `SandboxToolFactory`/`SandboxToolFactoryOptions`, and `SandboxFactory.createSessionEnv()` → `createSandbox()`. No action is required: the old type names and `createSandboxSessionEnv` are exported as deprecated aliases, and a factory implementing only the legacy `createSessionEnv()` method still initializes (with a one-time deprecation warning). Blueprints, examples, and docs emit the new names.
- **New docs reference page: [Agent Behavior](https://flueframework.com/docs/reference/agent-behavior/)** — the out-of-the-box runtime contract in one place: the built-in tools' parameters and truncation limits, environment defaults, message admission and turn-boundary joining, context composition and compaction, and the enforced limits.

## 2.0.1 - 2026-08-01

### Fixes & Other Changes

- Reasoning effort sent through the Workers AI binding's Responses wire format is now clamped to the `/run` endpoint's `none|low|medium|high` ceiling. A gateway model whose catalog maps the `xhigh`/`max` thinking levels verbatim (for example `openai/gpt-5.6-luna`) previously hard-400ed after admission for a thinking level Flue itself accepts — those catalog mappings are written for the model's own API, which does accept them over the HTTP gateway path; the ceiling is the binding transport's, and the chat-completions path already applied it. The emitted effort now always comes from the catalog's own `low`/`medium`/`high` mappings (#544).
- A durable submission can no longer sit unsettled forever behind a hung await. On Cloudflare the wake handler previously both executed and supervised — it awaited every attempt, so one stalled model stream or sandbox RPC wedged the only loop that evaluates durability timeouts, and a backstop alarm firing mid-drain was silently consumed without re-arming. The coordinator now separates the roles: supervisor passes run bounded and storage-only (arming their successor heartbeat before any failable work, so no pass failure breaks the wake chain), and attempt fibers run detached, settling their own submissions. Deadline enforcement is structural on both targets: each pass fires the attempt's abort controller at `timeoutAt` (or on an unhonored durable abort) so signal-aware awaits unwind through the normal settle paths, and once the first signal outlives a 60-second grace the pass force-settles the submission over the hung fiber, orphaning it — the Node coordinator gets the same sweep from its lease scan, whose expired-lease branch was previously unreachable while a live process renewed a hung attempt's lease forever. A new `FlueEvent` operation, `enforce_deadline`, marks the signaled grace window and the force; the per-drain attempt cap is retired as vestigial (#538).
- The awaits that could stall an attempt now bound themselves, so a stall recovers in seconds-to-minutes instead of failing at the durability deadline. Model streams on the Workers AI binding provider get an idle deadline: a chunk gap past the cap fails the read as a retryable interruption — the exact reported shape, a 200 that never speaks again, becomes a retried turn under the transient-error budget. The default is 5 minutes (long-thinking models can be legitimately silent), configurable per provider via `streamIdleTimeoutMs`, with `0` disabling it, and the timer only runs while a source read is outstanding so consumer backpressure never trips it. `GatewayOptions.requestTimeoutMs` — previously declared but never sent — is now emitted as the `cf-aig-request-timeout` header, a gateway-enforced bound on time to first response. Tools are abandoned on abort: every tool run races the attempt signal, so a signal-deaf tool (a sandbox file operation with no abort plumbing) rejects at abort instead of wedging the turn past every deadline, under the same orphaned-work contract as an orphaned exec (#538).
- Settlement events no longer vanish in an invocation's final moments. `observe()` subscriber deliveries were fire-and-forget on the emit path, so a `submission_settled` emitted late in a Cloudflare alarm invocation could be torn down mid-POST before a host's bridge saw it; in-flight deliveries are now handed to the platform at every invocation boundary (emission still never awaits subscribers). And a settlement reservation refused while its row stays unsettled — the class that used to loop the heartbeat with completely empty logs — now writes a structured error log and publishes a `submission_recovery` event on every occurrence, so the condition alerts at wake cadence instead of staying invisible (#538).

## 2.0.0 - 2026-07-31

### Breaking Changes

- **Flue is now a Vite plugin — `flue dev` and `flue build` are removed.** Adopt Flue by adding `flue()` from the new `@flue/vite` package to `vite.config.ts`; `vite dev` and `vite build` own the deployable application. The Node target emits `dist/server.mjs` (run it with `node dist/server.mjs`; `vite preview` for Node is deferred). The Cloudflare target is the official `@cloudflare/vite-plugin` as an explicit sibling — `plugins: [flue(), cloudflare({ config: flueWorkerConfig() })]` — with the target auto-detected from `cloudflare()`'s presence; `wrangler.jsonc` stays user-owned, and Flue's contributions (the generated Worker entry, served as the `virtual:flue/worker` module, and the per-agent Durable Object bindings) are applied in memory by the `flueWorkerConfig()` customizer — nothing is generated into the project tree. `flue.config.ts` survives as the host-independent project config: `defineConfig` moves to `@flue/runtime/config` (the `@flue/cli/config` export is removed), the accepted fields are `target`, `app`, `db`, `cloudflare`, `agents` (a glob narrowing the `'use agent'` scan), `providers`, and `tracing`, and the `root`/`output` fields and named `vite` export are dropped. See the [migration guide](https://flueframework.com/docs/guide/migration/) for the full before/after.
- **File-based routing is removed — `app.ts` is the route map.** The `src/agents/*`, `src/workflows/*`, and `src/channels/*` directory conventions no longer create routes or registrations. An agent module joins the application through the `'use agent'` directive (the module's first statement); the build scans source files for the directive and registers every capitalized exported function as an agent, deriving each agent's durable storage identity from the exported function's name — or an `agentName` static pinning it — never from the file (on Cloudflare, one generated `Flue<PascalName>Agent` Durable Object class per exported agent function; renaming an unpinned function is the storage-identity change, expressed with wrangler-native `renamed_classes`, and colliding identities are a build error — renaming the file changes nothing). Every HTTP route is mounted explicitly in `app.ts`: `app.route('/agents/triage', createAgentRouter(Triage))` for agents (`createAgentRouter` from `@flue/runtime/routing`), `app.route('/channels/slack', slack.route())` for channels (hand-rolled channels mount via `createChannelRouter`). The router factory is pure and side-effect-free — registration comes from the scan, so dispatch-only agents need no mount, and the same agent can be mounted at two URLs. The agent module's named exports `route` (middleware), `attachments`, and `description` are removed along with the convention that read them: protect a mount with ordinary middleware layered in `app.ts` before it, and the attachment byte route is part of every agent router rather than opt-in. `createDefaultFlueApp()` and the runtime `flue()` router are removed; a missing `app.ts` is a build error.
- **Workflows are removed.** `defineWorkflow`, `invoke`, run stores and run event streams, the `/runs/:runId` and `POST /workflows/:name` routes (including `?wait=result`), `listRuns`/`getRun`, the SDK `client.workflows`/`client.runs` namespaces, the React workflow hooks, and the dev-console run UI are all deleted, with no compatibility stubs. Conversations are the only durable unit: a workflow becomes a program that drives an agent — `flue run` in a shell or CI step, the `start()`/`init()` JS API from Node, the Agent SDK over HTTP, or an external durable-workflow engine (Cloudflare Workflows, Inngest, Temporal) that checkpoints the dispatch receipt in one step and reads the settled reply in another. A deterministic code-first entrypoint (the old no-model `run()` body) has no direct replacement. The [migration guide](https://flueframework.com/docs/guide/migration/) covers the conversion.
- **Agent authoring is rewritten: an agent is a plain exported function configured with hooks, and `defineAgent` is removed.** A beta agent was a `defineAgent(initializer)` default export whose initializer returned a config object (`model`, `instructions`, `tools`, `actions`, `skills`, `subagents`, `sandbox`, …); now the capitalized exported function in a `'use agent'` module _is_ the agent. It runs fresh before every model call (a render), its return string is the instruction document, and everything else is declared by calling hooks during the render: `useModel(model, { thinkingLevel?, compaction? })` (required, exactly once — the old `model`/`thinkingLevel`/`compaction` config fields), `useInstruction(text)`, `useTool(tool)`, `useSkill(skill)`, `useSubagent(subagent)`, `useMcpConnection(definition)`, `useSandbox(factory, { cwd? })`, `usePersistentState(name, default?)` (durable per-instance state with React-style functional updates), `useInitialData()` (instance-creation data), `useDelivery()` (the delivered message in front of the model), `useDataWriter(name, { schema })` (named client-facing data parts), `useDispatchMessage()` (an instance-bound dispatcher), and the lifecycle and response-boundary hooks `useAgentStart(run)`, `useAgentFinish(run)` (whose `ctx.append` can send the model back to work in the same response), `useResponseStart(fn)`, and `useResponseFinish(fn)` (response metadata). Because the render re-runs each turn, declarations may be conditional: a tool, skill, subagent, MCP connection, or sandbox that appears or disappears between renders takes effect at the next turn boundary and is narrated to the model as a structured delta signal. Custom hooks are ordinary `use*` functions — composition needs no registration. The contract the platform reads without running the function lives in statics on the function itself: `agentName` (the durable-identity override), `initialData` (a Valibot schema for creation data), and `durability` (`{ maxAttempts, timeoutMs }`, previously a config field). Deleted with the old model: `defineAgent`, `createAgent`, `defineAgentProfile` and `AgentProfile`, and the whole Actions surface (`defineAction`, the `actions: [...]` list, and their error types) — a model-invoked job is a `useTool` tool now, with `harness: true` for one that needs to prompt the harness. Subagents are declared values too: `useSubagent(defineSubagent({ name, description, agent, model?, thinkingLevel? }))` renders a delegate for the always-present `task` tool, `GeneralSubagent` is the exported general-purpose delegate, and a `task` call can only name a declared subagent. See the [migration guide](https://flueframework.com/docs/guide/migration/).
- **The tool `run()` context and the harness are reshaped.** `ToolContext` is now `{ toolCallId, log, signal? }` plus `data` — the schema-parsed arguments, renamed from `input` — when the tool declares an `input` schema, `harness` when it declares `harness: true`, and `step` when it declares `durable: true`; every tool gets `log` for structured progress events. The harness handed to `harness: true` tools and to the `useAgentStart`/`useAgentFinish` contexts flattens to `{ name, prompt(), compact(), sandbox }`: `session()`, `sessions`, `shell()`, and `fs` are removed, and `harness.sandbox` is the live `SessionEnv` (`exec`, `readFile`, `writeFile`, `stat`, `readdir`, `mkdir`, `rm`, …), present only when the agent declared a sandbox. The six built-in tools (`bash`, `read`, `write`, `edit`, `grep`, `glob`) are composable per-tool factories (`createBashTool(env)`, `createReadTool(env)`, …) that a `SandboxFactory`'s optional `tools()` can reassemble, extend, or replace wholesale.
- **Sandboxes are opt-in: an agent that declares no `useSandbox()` has no execution environment.** The beta gave every agent an implicit in-memory virtual sandbox with full network access; now the six built-in shell/filesystem tools are added only when the render declares a sandbox, `harness.sandbox` and workspace-skill reads throw a clear declare-a-sandbox error otherwise, and workspace discovery contributes nothing to the prompt. Framework tools — `task`, `activate_skill`, packaged-skill reads — are environment-independent, so skills and subagents work sandbox-less. `useSandbox(factory, { cwd? })` is the only way to attach an environment: `local()` (`@flue/runtime/node`) runs commands on the host, `cloudflareSandbox(stub)` (`@flue/runtime/cloudflare`) runs them in a Cloudflare Sandbox container, and the beta default's equivalent is `useSandbox(bash(() => new Bash({ fs: new InMemoryFs() })))` with `just-bash` added to your own dependencies — the same you-import-the-library pattern as model providers. The declaration is submission-scoped and may be conditional: presence is re-read at every turn boundary, and a flip attaches or detaches the environment before the next model call, announced to the model as one full `environment` signal (new cwd, complete tool roster, a warning that the previous environment's files may be inaccessible). Not constructing the default environment also slims deploys that never opted in: the cloudflare example's main chunk drops from 5,481 kB to 3,482 kB.
- **Skill and markdown imports drop their import attributes — the specifier decides.** Importing a path that resolves to a `SKILL.md` packages that skill directory at build time and yields a `SkillReference` for `useSkill(...)` (static imports only; frontmatter validated against the Agent Skills spec); importing any other `.md` file yields the markdown text as a plain string, which `defineSkill({ name, description, instructions })` turns into a skill. The `with { type: 'skill' }` and `with { type: 'markdown' }` attribute forms are removed. `defineSkill` now validates and freezes instead of packaging — `instructions` is required, packaging happens lazily, and the runtime writes the frontmatter — and `useSkill(...)` accepts a `SkillReference` or a `SkillDefinition` directly. Manual skill invocation is gone: skills mount into the agent's disclosure catalog (or join it via workspace discovery under a sandbox's `.agents/skills/`), and the model activates them through the framework's `activate_skill` tool.
- **MCP servers are declared as connection definitions; `connectMcpServer` is removed.** One flat `McpConnectionDefinition` (`{ name, url, transport?, auth?, headers?, tools?, optional?, timeoutMs?, … }`) drives the whole surface: `useMcpConnection(definition)` declares a server from the agent render — its tools mount as `mcp__<server>__<tool>`, read once per submission and cached per agent instance — `defineMcpConnection(definition)` is the validating, freezing typing helper for the exportable unit (spread it for per-mount overrides), and `createMcpConnection(definition)` is the imperative factory replacing the beta's `connectMcpServer(name, options)` for module-scope use on the Node target (`McpServerConnection` is renamed `McpConnection`). New in the definition: `auth` — a static bearer token or a function resolved freshly on every request, the seam for per-user and rotating credentials (a 401 retries once after the credential resolver is consulted); `tools` — an allowlist by the server's own tool names, where a name the server doesn't expose is a hard error; and `optional: true` — a server that fails to resolve mounts zero tools for that submission instead of failing it, announced to the model once as a `resources` signal naming each unavailable server and surfaced to observers as a warning event (failures are never cached, so the next submission retries). Underneath, the adapter runs on the v2 MCP SDK (`@modelcontextprotocol/client`, a direct dependency of `@flue/runtime`): structured tool output is validated by the client itself with a workerd-compatible validator, and existing v1 servers interoperate unchanged.
- **Model providers are Pi-native: `registerProvider` and `registerApiProvider` are removed, and the `providers` list is exhaustive.** A custom or customized provider is a pi-ai `Provider` object registered with `setProvider(provider)` — built with `createProvider(...)` and the built-in factories from `@earendil-works/pi-ai`, which you depend on directly — replacing the beta's option-bag `registerProvider(id, { ... })`, `registerApiProvider`, and the deprecated `pi-ai/compat` layer under them (model capabilities such as `reasoning`, `input`, `contextWindow`, and `cost` are plain fields on the `Model` objects a provider declares). Model specifiers keep the `'provider-id/model-id'` format. The new `providers?: string[]` config (in `flue.config.ts` or inline on the `flue()` plugin) selects which built-in providers exist: omitted, every pi built-in registers as before; set, only the listed providers — catalogs and protocol implementations included — are bundled and resolvable, and the narrowing is real bundle weight: `examples/cloudflare` with `providers: ['anthropic']` deploys 5.8 MB instead of 9.6 MB (#359). `'cloudflare'` in the list selects the Workers AI binding provider — `cloudflareBindingProvider({ binding, gateway? })` from `@flue/runtime/cloudflare/workers-ai`, auto-registered on Cloudflare builds when the list is omitted, with its wire-protocol implementations now loaded lazily so Durable Object cold starts stop paying for them — and naming it on the Node target is a config error pointing at the HTTP alternatives (`cloudflare-workers-ai` / `cloudflare-ai-gateway`). Programmatic runs get the same selection as `start({ providers })`, taking `Provider` objects.
- **Channel helper APIs are renamed `instanceId`/`parseInstanceId`.** The value these helpers produce was always the agent instance id, so every channel package renames `conversationKey` → `instanceId` and `parseConversationKey` → `parseInstanceId` (zendesk's `ticketKey`/`parseTicketKey` included), with the `Invalid*ConversationKeyError` classes following as `Invalid*InstanceIdError` — a clean break, no aliases. `parseInstanceId` is also demoted from showcase to escape hatch: agents receive structured facts as creation data (`useInitialData()`) rather than parsing them back out of the id.
- **The SDK and React hooks address one conversation by URL.** The framework no longer knows where agents live — `app.ts` is the map — so the client collapses to the resource it talks to: `createFlueClient({ url: 'https://host/agents/triage/123456' })` (the agent's mount URL plus a caller-chosen conversation id) with `send()`, `wait()`, `history()`, `observe()`, `abort()`, and `attachmentUrl()`. The `baseUrl` + agent-name/id addressing, the `client.agents` namespace, and `listAgents()` are removed; a new conversation is the caller appending a fresh id to the mount URL. `@flue/react`'s `useFlueAgent({ url })` replaces `useFlueAgent({ name, id })`.
- **Assistant output projects as one conversation message per response.** An assistant response spanning multiple model steps (text, tool calls, tool results, more text) previously projected one message per step; history snapshots and live updates now fold every assistant step of a submission into one message — parts accumulate in record order, usage sums across steps, identity fields stay the first step's — matching how the AI SDK ecosystem assembles one `UIMessage` per response. Clients that keyed logic on per-step assistant messages see fewer, larger messages; the chunk wire vocabulary is unchanged.
- **The `@flue/dev-console` TUI package is removed.** The terminal chat console is not a direction Flue is investing in; local manual testing lives in the in-browser demo chat app (`demo/` in the repository), which is the basis for a future `flue dev` experience.
- **`flue run` is rewritten as transport-free local execution, and the CLI slims to `run`/`init`/`add`/`update`/`docs`.** `flue run <path-to-agent-module> --message "..."` compiles and runs one agent module under Node with no HTTP listener or Cloudflare emulation: product events stream to stderr, the final reply (or a `--json` envelope) prints to stdout, and the conversation id is printed so `--id` can continue the same conversation across invocations. Persistence honors the project's `db.ts` when configured, else a project-local cache database. Removed flags: `--server`, `--header`, `--target`, `--root`, `--output`, `--config`, and `--input` (superseded by `--message`); `flue run <name>` (a bare agent name) is replaced by the module path form. `flue dev` and `flue build` error with pointers to the Vite commands.
- **`dispatch()` takes a structured `message`, not an opaque `input`.** `AgentDispatchRequest.input: unknown` is replaced by `message: DeliveredMessage`, the same unified shape a direct HTTP prompt uses internally: `{ kind: 'user', body: string, attachments?: DeliveredAttachment[] }` for a real chat turn, or `{ kind: 'signal', type: string, body: string, attributes?: Record<string, string>, tagName?: string }` for a structured event/webhook payload. `body` is always a string — JSON-stringify structured payloads yourself. `dispatch()` can now deliver a `kind: 'user'` message with image attachments, the same way a direct HTTP prompt does (attachments on `kind: 'signal'` are not supported). `message` is validated the same way as a direct prompt's body (a malformed `message` throws `InvalidRequestError`) instead of being forwarded unchecked. On the adapter surface, the submission input types collapse into one `AgentSubmissionInput` interface (`{ kind: 'dispatch' | 'direct', submissionId, agent, id, message, acceptedAt }`) — `DispatchAgentSubmissionInput` and `DirectAgentSubmissionInput` are removed, a dispatched submission's persisted input carries only `submissionId` (no separate dispatch-scoped id), and the persisted-attachment helpers exported from `@flue/runtime/adapter` are renamed: `prepareDirectSubmission` → `prepareSubmissionAttachments`, `hydratePersistedDirectSubmission` → `hydratePersistedSubmissionAttachments`, `matchesPersistedDirectSubmission` → `matchesPersistedSubmissionAttachments`. Every first-party channel example and blueprint is updated to the new shape, following one convention: `body` carries the message itself and structured metadata (sender identity, ids, titles) goes in `attributes` as flat strings.
- **`dispatch()` targets an agent definition, not a name string.** The single signature is `dispatch(agent, { id, message })`, where `agent` is the default export of a `'use agent'` module. The `dispatch({ agent: '<name>', id, message })` named-string form is removed — a non-definition first argument throws `InvalidRequestError` — and the `NamedAgentDispatchRequest` type is no longer exported from `@flue/runtime`.
- **The direct agent HTTP wire body is a `DeliveredMessage`.** `POST /agents/:name/:id` now accepts the same validated `DeliveredMessage` shape `dispatch()` admits — `{ "kind": "user", "body": "...", "attachments"?: [...] }` for a chat turn (or a `kind: 'signal'` event) — replacing the `{ message, images? }` wire body and the internal mapping layer behind it. `@flue/sdk`'s `AgentPromptOptions.message` is now a `DeliveredMessage` (was `string`; the `images` option folds into `attachments`), and `AgentPromptImage` is renamed `DeliveredAttachment` in `@flue/sdk` and `@flue/react`. The `DirectAgentPayload` type is removed from `@flue/runtime`. `flue run` delivers its `--message` text as a `kind: 'user'` message.
- **Signal `tagName` must be a valid XML tag name.** The optional `tagName` on a `kind: 'signal'` message is rendered as the signal's XML envelope in model context, so it is now validated (letters, digits, `_`, `-`, `.`; must not start with a digit, `-`, or `.`, and must be non-empty) and a malformed value throws `InvalidRequestError` at admission instead of injecting markup past the body/attribute escaping.
- **Direct agent prompts are fire-and-forget only.** The `?wait=result` synchronous mode on agent HTTP POSTs is removed; agent prompts always return a 202 admission. The in-process observer registry (`createAgentSubmissionObserverRegistry`, `AgentSubmissionObserver`, `AgentSubmissionObserverRegistry`), the `DirectAttachedOptions`/`invokeDirectAttached`/`runDirectSyncMode` admission path, and the `result` field on `SubmissionSettledRecord`, `AgentConversationSettlement`, `AgentSubmissionSettledEvent`, and the `submission_settled` FlueEvent variant are all removed. Callers that need the actual assistant reply should read it from the conversation transcript via the conversation client's `history()` or the live conversation stream.
- **The SDK's `prompt()` is removed.** Use the conversation client's `send()` (fire-and-forget) plus `wait()` (completion-await, now `Promise<void>`) plus `history()` (to read the reply). `AgentPromptResult` and `AgentPromptResponse` types are removed from `@flue/sdk`.
- **The SDK's `wait()` no longer resolves with a result.** It resolves `void` on completion and throws `FlueExecutionError` on failure or abort. A remote abort is now distinguishable from a real failure: `FlueExecutionError.failure` is `'aborted'` for an aborted settlement (previously both classified as `'failed'`).
- **`AttachedAgentEventCallback` type removed from `@flue/runtime`.** The `onEvent` callback parameter on admission no longer exists.
- **`reconcileInterruptedSubmission` return type simplified.** Returns `AgentSubmission | undefined` (the replacement submission, or `undefined`) instead of the 5-variant `ReconciliationResult` discriminated union. Custom coordinator implementations that inspected `.disposition` should branch on truthiness instead.
- **The `init()` handle's `dispatch()` is enqueue-only; awaiting the reply is the new `read()`.** `handle.dispatch(request)` now resolves at admission with the durable `DispatchReceipt` — the same contract as the top-level `dispatch()`, so the verb means one thing everywhere — instead of awaiting the settled reply, and it no longer takes an options argument. The settled reply moves to `handle.read(receipt | submissionId, { onEvent?, signal? })`, which resolves with the `AgentReply` (rejecting with `AgentRunError` on a failed or aborted settlement) and re-attaches from any process at any later time: settlement and reply are durable conversation records, so a receipt persisted across a crash — for example as a workflow step's durable result — is all a retry needs, and a submission that settled long ago resolves immediately. `read()`'s `signal` stops only the read (a local cancel; previously the dispatch signal requested a durable abort of the run) — the durable abort intent is the new explicit `handle.abort()`, which covers the running head and every queued submission. A read addressed to an instance that does not exist rejects with `AgentInstanceNotFoundError` on every target rather than waiting for work that can never settle. The `AgentDispatchOptions` type is renamed `AgentReadOptions` and belongs to `read()`.
- **One id vocabulary end to end: `dispatchId` is renamed `submissionId`.** `DispatchReceipt.dispatchId` (the field `dispatch()`, `handle.dispatch()`, and `useDispatchMessage()` resolve with) is now `DispatchReceipt.submissionId`; `handle.read(receipt)` and `handle.read(submissionId)` are unaffected, and a bare-string read target is still the receipt's id, just spelled `submissionId`. New dispatch submission ids are `sub_`-prefixed (previously `dispatch_`); ids remain opaque and old `dispatch_`-prefixed ids stay valid.
- **`FlueEvent` no longer has a `dispatchId` correlation field.** `submissionId` alone identifies a submission's activity — dispatched and direct alike — on every event and on `FlueExecutionContext`; code that branched on `dispatchId` should read `submissionId` instead. See the [Events Reference](https://flueframework.com/docs/reference/events/#flueevent).
- **The `flue.dispatch.id` telemetry attribute is removed.** `@flue/opentelemetry` and the native Cloudflare tracing adapter (`createCloudflareTracing()`) no longer emit it; `flue.submission.id`, already emitted alongside it, is the replacement.
- **Trace content is captured by default, and `@flue/opentelemetry`'s content surface collapses to `content?: false | { transform }`.** Both trace adapters — `createOpenTelemetryInstrumentation()` and the native Cloudflare `createCloudflareTracing()` — now emit conversation content (`gen_ai.input/output.messages`, system instructions, tool definitions/arguments/results) unless you pass `content: false`; installing an instrumentation with `instrument(...)` is the consent (on Cloudflare, enabling Workers Traces), and a `transform` is the policy hook. On `@flue/opentelemetry` this removes `GenAIContentPolicy` as a public type along with `enabled`, `inline`, `externalContent` (a side-effecting transform is the replacement — `GenAIContentScope` now carries `traceId`/`spanId` for correlation), `limits` (slice in the transform, or use the exported `truncateContent(content, { maxBytes })`), and the `diagnostic` callback. Exception message and stack now ship by default through the same gate (strip them with a transform on `exception_message`/`exception_stacktrace`, or disable content); the Cloudflare adapter continues to exclude them unconditionally. The `flue.telemetry.content.*.truncated/.omitted` marker attributes are gone: truncation is structural and in-band — payloads stay valid JSON under a 56 KiB per-span content budget (every content attribute a span carries shares one pool, with a reserve so response content always has room beside large prompts), with oldest messages dropped behind a `role: "flue"` sentinel message and oversized strings cut with a `[flue:truncated, …]` suffix (`FLUE_TELEMETRY_EXTENSION_REVISION` is now `4`). `@flue/opentelemetry` requires a `@flue/runtime` version shipping the `./telemetry` subpath.
- **`GEN_AI_SCHEMA_URL` is removed, and `@flue/opentelemetry`'s tracer/meter no longer declare a `schemaUrl`.** The URL was fabricated — the OpenTelemetry GenAI semantic-conventions repository has not published a schema URL — so exporting it and stamping it on the wire handed schema-aware tooling a dead link with defined semantics. The pinned upstream revision the `gen_ai.*` keys were read from remains exported as `GEN_AI_SEMCONV_REVISION`.
- **Persisted stores are stamped `format_version` 1, and stores written by 1.0.0-beta.x are rejected.** Every persisted Flue store durably records the format version it was created with — a `format_version` key in the SQL backends' `flue_meta` table, the equivalent on the non-SQL adapters — and refuses to open anything else, throwing `PersistedFormatVersionError` (`type: 'persisted_format_version_unsupported'`). The persisted shapes changed incompatibly across the 2.0 line (one unified `message` input for both transports, the `submission_id` column naming, chunked attachment storage), so a beta-era store must be cleared; there is no migration. For adapter authors, the stamp contract is exported from `@flue/runtime/adapter` as `FLUE_FORMAT_VERSION` and `assertSupportedFlueFormatVersion()` (replacing `FLUE_SCHEMA_VERSION` and `PersistedSchemaVersionError`), and `defineStoreContractTests` exercises the stamping rules on every backend.
- **A tool's `run()` returns a result envelope — `{ output?, terminate? }` — and bare non-string values are rejected.** `output` is the tool's result value, validated against the declared `output` schema and serialized for the model exactly as before; `terminate: true` ends the agent's turn once the current tool batch settles — the same loop-ending contract the built-in `finish`/`give_up` tools use, so a custom tool can conclude a response without another model round-trip (the turn ends only when every result in the batch terminates, and a throwing tool never terminates). Returning a bare `string` remains shorthand for `{ output: <string> }`, and returning nothing is still allowed for tools without an `output` schema; any other bare value (number, boolean, array, null) or an object with keys beyond `output`/`terminate` now throws an error telling you to wrap it — `return { output: <value> }` — which is what makes plain-object returns unambiguous. Termination is durable: the flag is recorded on the tool's canonical outcome (additive — no storage schema bump), so a crash between a terminal tool batch's commit and settlement now recovers to the live outcome — the submission settles without an extra model turn — closing the same recovery gap for turns ended by `finish`/`give_up`.
- **`SessionEnv.exec` now rejects promptly on abort — an un-cancellable sandbox command becomes a documented orphan.** When `options.signal` aborts mid-command, the returned promise rejects with `AbortError` immediately instead of waiting for the remote command to settle. Previously, aborting agent work during a command on a signal-blind provider SDK (E2B, Daytona, Modal, and most others expose no mid-flight cancellation) blocked the entire abort path — the error tool result, the batch commit, the `submission_aborted` advisory, and the next queued prompt — until the command finished on its own. The guarantee is implemented once, in the runtime's wrappers (`createSandboxSessionEnv` and the `bash()` factory adapter), so `SandboxApi` itself is structurally unchanged and every adapter built on the wrappers gets the behavior for free; the first-party Cloudflare adapter's own local abort race is removed in favor of the shared one (its container death detector now handles liveness only). The still-running remote command is an explicit, named state — an _orphaned command_: its eventual settlement is consumed, never recorded (no conversation records, no tool events; a late `SandboxDiedError` from an orphan is swallowed into the settlement), and is observable through the new optional `createSandboxSessionEnv(api, cwd, { onOrphanSettled })` callback with the exported `OrphanedExecSettlement` type. The abort-time error message — which reaches the model as the error tool result — now carries the suffix "The sandbox command could not be confirmed cancelled and may still be running.", and a subsequent command may run in the same sandbox while an orphan is still executing (whether the provider serializes or interleaves is provider-defined; this was already the reality on Cloudflare). Deliberately breaking in two ways: callers that relied on an abort rejection implying the remote command had finished lose that (it was already false on Cloudflare), and hand-rolled `SessionEnv` implementations built without the wrappers are now out of contract if they late-reject. The sandbox reference's "do not simulate mid-flight cancellation with `Promise.race`" guidance is withdrawn and inverted: the wrapper owns the abort race, and adapters must not add their own. No persisted-schema or record-shape changes — the abort path emits the same records, just without the wait.

- **`AgentSubmissionStore` gains a required method: `settleQueuedSubmission(submissionId, outcome, error)`.** Terminal settlement for a queued submission that can never be claimed — atomic and queued-gated (the first terminal state wins against a racing claim), no attempt is created, and no canonical settlement record exists for it (the same already-tolerated class as the SQL stores' malformed-row termination: the row's outcome is authoritative when no stream record exists). Custom `AgentSubmissionStore` implementations must add it; every first-party backend (the built-in SQLite stores plus `@flue/libsql`, `@flue/postgres`, `@flue/mysql`, `@flue/mongodb`, and `@flue/redis`) ships it in lockstep, and `defineStoreContractTests` now exercises it unconditionally.

### New Features

- **Idempotent delivery: name a send with `idempotencyKey` and retries converge instead of duplicating turns.** Every real inbound channel is at-least-once — Slack redelivers events, webhook providers retry, a browser resends after a lost response — and until now each redelivery admitted a brand-new submission. Both transports now accept an optional caller-chosen key (≤256 chars): `dispatch(agent, { id, message, idempotencyKey })` (and the `init()` handle's dispatch), a reserved `idempotencyKey` body sibling beside `initialData`/`uid` on the direct `POST /agents/:name/:id`, and `send({ message, idempotencyKey })` in `@flue/sdk`. Two admissions to the same agent instance with the same key are the same submission — delivered and answered at most once, every admission returning the same receipt, with replays marked `deduplicated: true` and echoing the original `acceptedAt` (direct replays re-attach from the stream origin offset). The key names the delivery, not the outcome: a submission that settled `failed` stays failed — retry with a fresh key to ask again. Reusing a key with a different payload rejects with the new structured 409, `SubmissionConflictError` (`type: 'submission_conflict'`, the existing submission's id in `meta.submissionId`), identical on both targets — the Cloudflare internal dispatch conflict body is now structured JSON rehydrated Worker-side instead of bare text. No storage schema change and nothing new asked of persistence adapters: the key deterministically derives the submission id (`sub_ik_` + SHA-256 over agent/instance/key, a frozen wire format), so the existing idempotent admission machinery does the rest, and custom stores get the feature for free. Channel packages stay stateless — pass the provider's redelivery-stable id through (`idempotencyKey: payload.event_id` for Slack); the channel READMEs and guide show the mapping.
- New `@flue/runtime/telemetry` subpath: the backend-neutral GenAI content machinery shared by the native Cloudflare tracing adapter and `@flue/opentelemetry` — the role/parts message projection (`inputMessages`, `outputMessages`, `systemInstructions`, `toolDefinitions`, …), the content pipeline, the `truncateContent(content, { maxBytes })` helper (same structural in-band truncation and `[flue]` sentinels as the built-in safety net, for tighter policy budgets inside a transform), the `CONTENT_ATTR` vocabulary, and the semconv revision constants. Dependency-free and Node-evaluable; the runtime stays free of `@opentelemetry/api`.
- `createCloudflareTracing()` now captures conversation content into Workers Traces by default — input/output messages, system instructions, and tool definitions/arguments/results on the same `gen_ai.*` attributes the OTel adapter emits, so Flue conversations read directly in the Traces dashboard. `content: false` restores content-free spans; `content: { transform }` redacts or drops in code. Raw error messages and stacks never ship on this backend, caller-origin `bash` is traced as the same flue-owned `flue.operation shell` span `@flue/opentelemetry` emits — no `gen_ai.*` claims and no content, since a user's shell operation is not a model tool call — and all content projection runs only on sampled invocations.
- Agents deployed to Cloudflare are traced with no wiring: enable [Workers Traces](https://developers.cloudflare.com/workers/observability/traces/) and each response's trace carries the `invoke_agent`/`chat`/`execute_tool` spans, no `instrument(...)` line needed. Installing `createCloudflareTracing(...)` yourself customizes as before; `tracing: false` in `flue.config.ts` opts out.
- Public conversation messages now expose typed `purpose` (`user`, `assistant`, `dispatch`, or `advisory`) and `display` (`visible`, `hidden`, or `diagnostic`), plus optional `turnId` grouping and a `signal` descriptor, so clients can distinguish public chat from internal, control, and advisory activity without parsing message text, timestamps, or ordering. The classification is applied identically across conversation `history()` snapshots and live updates, and `@flue/sdk` / `@flue/react` shapes are updated in lockstep (#404).
- `vite preview` now works on the Node target. `vite build` emits two entries — the self-starting `dist/server.mjs` and the non-listening `dist/app.mjs` application chunk it imports — and preview serves the built `app.mjs` natively (no Vite transformation), so what preview serves is exactly what `node dist/server.mjs` would serve, including production persistence defaults and the real process environment. Running preview without an artifact fails with "Run `vite build` first."
- `vite dev` on the Node target now loads the project's `.env` file set (`.env`, `.env.local`, `.env.<mode>`, `.env.<mode>.local`) into the application's environment, with shell-exported values taking precedence — matching `flue run`, so model-provider keys work without a shell export. The built server still reads only the real environment, and Cloudflare `.dev.vars`/`.env` handling stays with the Cloudflare plugin.
- The Node dev server's 503 "runtime unavailable" envelope now carries the underlying application load failure in its dev-only field, so a request tells you WHY the app failed to load without tailing the terminal, and load-failure stacks are remapped to authored sources (`ssrFixStacktrace`).
- `flue init` is now interactive and scaffolds the full project skeleton for the new surface instead of only `flue.config.ts`: missing choices are prompted, with `--target` and `--deploy` answering them for scripted runs, and when the HTTP server setup is included it also writes a `vite.config.ts` with the `flue()` plugin (plus `cloudflare()` on the Cloudflare target), a starter `src/app.ts` route map, and — on the Cloudflare target — a `wrangler.jsonc` with `nodejs_compat`, `observability.traces` enabled, and commented migration guidance. `--force` still applies only to `flue.config.*`; the other files are created only when absent and never overwritten.
- `@flue/react`'s `useFlueAgent()` now exposes `refresh()`, so apps observing an agent conversation that may be created out-of-band (a server-side wakeup, queue worker, or webhook) can re-check on their own schedule instead of faking an empty history snapshot. Retry policy stays in userland (#403).
- Internally-logged error responses now carry a correlation ref. When the runtime renders a 500-class internal error (a non-`FlueError`, or a non-HTTP `FlueError` that escaped to a route), it mints an `err_`-prefixed ULID and stamps it in three places: the envelope's new `error.ref` field, a new `flue-error-ref` response header (which survives body-less HEAD responses and body-swallowing intermediaries), and the matching server-side log line's `[flue] [err_…]` prefix — so a caller reporting a production 500 can point operators at the exact log entry, and the ULID alone brackets the time window. Caller-mistake 4xx envelopes stay unlogged and ref-free ("ref iff logged"). When the failing request carried a W3C `traceparent`, it is logged beside the ref (never echoed on the response). `@flue/sdk`'s `FlueApiError` exposes the ref as `ref` (envelope body first, header fallback) and includes it in the composed message — `Flue API error 500 [internal_error] (ref err_…): …` — so the ref lands in calling services' own logs with no extra code. The failed-submission settlement text now also directs callers to quote the `submissionId`, the async-path counterpart of the ref.
- **Queue activity and recovery failures are first-class runtime events.** Three additions complete the `observe()` submission vocabulary (`queued → running → settled`): `submission_queued` is emitted immediately after durable admission on both targets (at-least-once — idempotent replays re-emit); `submission_running` is emitted from the attempt's own context on **every** attempt, carrying `attemptCount`/`maxAttempts`, so a recovery replacement re-announces itself with the incremented count; and `submission_recovery` surfaces every contained coordinator recovery failure — admission-side materialization, settlement finalization, interrupted-attempt reconciliation, attempt start/processing, and pass-wide failures — with `operation`/`outcome` discriminators, the same stackless error shape as `submission_settled` (the live observation adds the classified `errorInfo` with throw-site stack), and re-emission on every failed wake while the condition persists, closing the alerting hole where a submission stuck in a retry loop was visible only in stderr (each site's structured `console.error` remains). Deriving per-instance busy/idle by keying `queued`/`running` against `settled` on `submissionId` is now a documented **stable pattern** that converges across process restarts and Durable Object eviction; a delivery that joins a busy conversation emits queued + settled but never running. All three are live-only events like the rest of the stream — no conversation records, no schema change — and existing observers that branch on specific `event.type`s are unaffected (exhaustive `switch` statements need a default arm). See the [Events Reference](https://flueframework.com/docs/reference/events/).
- **`start()` and `init()`: the programmatic agent client.** `start({ agents, db?, env?, providers? })` (from `@flue/runtime/node`) assembles a transport-free Flue runtime in any Node process — agents passed as the functions themselves, an optional `PersistenceAdapter` (default: in-memory), and `stop()`/`await using` for drain-and-dispose — so scripts, cron jobs, and tests drive agents without an HTTP server. `init(agent, { id?, uid? })` (from `@flue/runtime`, on both targets) returns the durable handle for one agent instance — an address, not a resource: it creates nothing and does no I/O, so it is safe at module scope — with `dispatch()` (enqueue-only, resolving at admission with the durable `DispatchReceipt`; a bare string is shorthand for a user message, `{ message, initialData?, idempotencyKey? }` the full payload), `read()` (await the settled `AgentReply`, re-attachable from any process at any later time), and `abort()`. On Cloudflare the handle works inside cron callbacks, queue consumers, and Cloudflare Workflow steps — checkpoint the receipt as one step's durable result and read the reply in the next — the recommended shape for durable multi-step orchestration now that workflows live outside the framework.
- **`durable: true` tools get checkpointed steps.** A tool declared `durable: true` receives `ctx.step`, and `step.do(name, fn)` runs `fn` once per name per tool call, durably recording the result before resolving. An interrupted `durable: true` call is re-executed on recovery with completed steps replaying their recorded values — the code between steps re-runs, memoized steps do not — instead of being settled with an unknown-outcome interrupted error like an ordinary tool. The guarantee is exactly-once-recorded, at-least-once-executed (a crash in the window between `fn` completing and the record landing re-runs that one step), so steps around external effects should be individually idempotent; step values must be JSON-serializable and small, names deterministic and unique within a call. A thrown error is not an interruption — a durable tool that throws settles as an ordinary tool error the model sees, with no retry-budget burn — and the flags compose: `durable: true, harness: true` receives both `step` and `harness`, with `harness.prompt(...)` wrapped in a step so recovery doesn't re-prompt.
- **Instance creation data and incarnation-conditional sends.** An agent instance can be born with typed data: declare a Valibot schema as the agent's `initialData` static, read the parsed value with `useInitialData()`, and seed it from any sender — `dispatch(agent, { id, message, initialData })`, the `init()` handle's `dispatch({ message, initialData })`, a reserved `initialData` body sibling on the direct HTTP `POST`, `send({ message, initialData })` in `@flue/sdk`, and `flue run --data '<json>'`. Validation runs synchronously at admission, before anything durable is admitted — a mismatched creating send rejects instead of queuing an unrunnable submission — and data sent to an already-existing instance is ignored. Every instance also gets a `uid` minted at its birth (`inst_…`, carried on every `DispatchReceipt` and SDK send result), and sends can be made conditional on it ETag-style with the `uid` option: a string continues only that incarnation (a missing instance or mismatched uid rejects at admission with `AgentInstanceNotFoundError` / 404, nothing durable), `null` creates only (an existing instance rejects with `AgentInstanceExistsError` / 409 carrying the existing uid in `meta.uid`), and omitted stays unconditional. The CLI speaks the same contract (`flue run --uid <uid>` / `--new`), and `getAgentInstance(agent, id)` looks up an instance's uid when no receipt is at hand.
- **A message that arrives while its conversation is busy can join the live response.** Dispatches and direct HTTP prompts delivered mid-response no longer always wait in queue: at the next turn boundary the delivery joins the running response — the agent re-renders with the new input in front of the model, and the joined submission is answered by the response it joined (settlements expose the linkage as `answeredBySubmissionId`) — while a delivery that misses the live response runs as its own submission afterward, so nothing is lost either way.
- In-process `observe()` now receives streaming tool-call argument deltas: the new `toolcall_delta` event carries `{ toolCallId, toolName, argumentTextDelta }` while a model streams a tool call's JSON arguments, so a UI can preview an in-flight, schema-enforced tool call as it is written. Live-preview only — never persisted or replayed; the complete arguments still arrive with the canonical tool-call record (#450).
- The SDK client gains `read(admission | submissionId, options?)` — the HTTP counterpart of the handle's `read()`. It awaits the submission's settlement and resolves with its reply (`{ text, data, metadata?, submissionId, uid? }`), throwing `FlueExecutionError` on a failed or aborted settlement; the bare-id form follows the conversation from the stream origin, so a process that persisted just the admission re-attaches at any later time and an already-settled submission resolves immediately. `wait()` remains the cheaper outcome-only primitive. `@flue/sdk` also exports `readSubmissionReply(conversation, submissionId)`, the pure projection `read()` uses internally — extract a reply from a `history()` snapshot or an `observe()` state with no extra fetch, including the coalesced reply when the send joined a busy response (replacing hand-picked `messages.at(-1)` reads that silently grab the wrong message on a busy conversation). The same projection backs the runtime's `init().read()`, so a reply read over HTTP and one read in-process agree.

### Fixes & Other Changes

- Updated `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to 0.83.0.
- Conversation reads and cold starts no longer replay an instance's whole record log, and resident conversation state no longer grows with lifetime streaming volume. Every read (history, updates, SSE connects, attachment resolution, in-process observers) is served from one shared per-instance fold advanced incrementally and shared with the writer — a dispatch after a read pays no second replay, and vice versa. The fold releases what it provably never reads again: per-chunk streaming-record bookkeeping at message completion (and at the settle barrier for interrupted streams), and a settled submission's attempt bookkeeping bodies, so the idempotency index scales with non-streaming records instead of delta volume. Cold loads seed from a durable fold checkpoint the writer cuts every 64 appends and fold only the suffix appended since — checkpoints are a discardable cache over the log, self-invalidated by format version, incarnation, and the stream head, never authoritative. Adapter surface: `ConversationStreamStore` gains optional `putFoldCheckpoint`/`getFoldCheckpoint` (the first optional store methods; implemented by every first-party adapter, additive tables/keys with no format-version event) — custom adapters without them stay fully functional and degrade to full replay with one warning per path. The idempotency contract relaxes exactly where the bookkeeping releases: replaying a streaming record after its message resolved now fails loudly instead of deduplicating silently; no legitimate path re-appends one (store-level producer sequencing dedupes batch retries).
- `@flue/opentelemetry` now reserves the Stable `exception.type` attribute for the exception _class name_ (`RateLimitError`, `TypeError`, …), per the OpenTelemetry exception conventions — previously it duplicated Flue's error taxonomy, which stays on `error.type` only. Applies to span exception events, span status, and `gen_ai.client.operation.exception` log records alike; when a failure carries neither a throw-site class name nor a (content-gated) message, no exception record is emitted and the span's `error.type` is the whole failure record.
- Both trace backends now stamp `gen_ai.agent.name` on `execute_tool` spans (conditionally required by the GenAI semantic conventions when the owning agent is known), and the native Cloudflare adapter's chat spans gain `server.address`/`server.port`, `gen_ai.conversation.compacted`, and `openai.api.type`, closing the attribute gap with `@flue/opentelemetry`.
- Terminalizing a durable agent submission (retry exhaustion, timeout, post-input interruption, or abort) now settles its conversation to a deterministic rest state instead of leaving dangling tool calls behind. Every tool call without a confirmed outcome gets an explicit interrupted-error `tool_outcome` and the batch is committed — recorded outcomes are preserved and nothing is re-executed or resumed — so a `task` tool call can no longer rest as "still running" forever in history projections, and the settled turn stays visible to future model context instead of being silently dropped. For a `task` call the marker includes the retained child conversation id; the child transcript itself is untouched. An interrupted in-progress assistant stream is likewise completed as aborted at terminalization. The terminal advisory now carries the interrupted-call list as structured `attributes.interruptedTools` (also on `SubmissionRetryExhaustedError`/`SubmissionInterruptedError` `meta`), so apps can settle their own run state without parsing text. Conversations already left dangling by earlier versions self-heal on their next prompt: a new submission settles abandoned trailing state before appending its input (#419).
- The local CORS defaults now apply to Cloudflare-target `vite dev` and to `vite preview` on both targets, not just Node `vite dev`, and are tightened to localhost: credentialed requests are allowed from localhost-family origins (Vite's own default origin set) instead of any reflected `Origin`, with the durable-stream coordination headers exposed — so separate-origin local clients (like the repository's demo chat app) can stream conversations from any local server shape, while an arbitrary website can no longer drive the local agent API through ambient credentials (#483). Non-localhost clients need an explicit `server.cors` / `preview.cors` override — user-set values still win — and production servers keep CORS as an application concern.
- Wrong-environment import failures now print the import chain. When a `cloudflare:*` module reaches a Node graph — under `vite dev`, `vite build`, or `flue run` — the diagnostic names the route to the problem (`src/app.ts imports src/lib/platform.ts imports cloudflare:workers`), not just the failing specifier, and adds the type-only escape hatch (`import type` is erased at build time). In `vite dev` the chain also lands in the 503 envelope's dev field.
- Watcher event bursts (branch switch, format-on-save across files) now coalesce: the agent re-scan and Cloudflare input-regeneration queues run at most one in-flight pass plus one queued pass instead of one full pass per event, which also keeps dev-server shutdown from waiting behind a long queue.
- `@flue/vite` hardening from a comparative review against SvelteKit's and TanStack Start's Vite plugins: `resolve.dedupe` for `@flue/runtime`/`hono` on every target, an explicit warning when user Vite config conflicts with values `flue()` enforces, a warning when multiple `flue.config.*` files coexist, stackless errors for expected user mistakes (the message is the diagnostic, without a framework stack burying it), hook-level transform filters (the import-attribute transform no longer parses every TS module in the graph), self-contained transform sourcemaps (`sourcesContent`), a file:line:column pointer on the missing-default-export diagnostic, and the Chrome DevTools well-known probe is answered with a 404 before it can reach a catch-all application route.
- MCP tool connections no longer crash on Cloudflare Workers when a connected server advertises a tool `outputSchema`. JSON Schema validation now uses a codegen-free strategy compatible with the workerd runtime instead of runtime code generation (#400).
- Completed assistant messages now preserve their `submissionId` in conversation `history()` snapshots, so clients that group a user turn with its assistant answer by submission id keep that grouping after reload (#402).
- Tool-call duration is now durably recorded and surfaced as `durationMs` on the resolved `dynamic-tool` part in both history snapshots and live updates, instead of being available only on the ephemeral live event (#407).
- The Cloudflare extension's `base` and `wrap` callbacks are now typed against the concrete generated Durable Object constructor (`GeneratedDurableObjectClass<TBase, TEnv>`, a constructor producing `TBase & DurableObject<TEnv>`), replacing the unreleased generic type-preserving `wrap` signature. Every class Flue passes in really is a branded Durable Object, so brand-checked platform instrumentation such as `@sentry/cloudflare`'s `instrumentDurableObjectWithSentry` now accepts the class straight through — no generics, unsafe casts, or runtime constructability assertions, and no need for your own base type to extend `DurableObject`. `extend()` gains an optional second `TEnv` type parameter for typing the environment your instrumentation reads. The `@flue/runtime/cloudflare` types now reference `cloudflare:workers` type-only (its runtime import graph is unchanged); projects without Cloudflare workers types configured degrade to `any` under `skipLibCheck` (#410).
- Documented the supported pattern for reaching a private Flue agent over a Cloudflare service binding: point the `@flue/sdk` client's `fetch` option at the binding, since the `baseUrl` host is never dialed and only the pathname and query drive routing (#408).
- Documented the `kind: 'user'` vs `kind: 'signal'` convention: `user` is a direct user talking to the assistant (a 1:1 chat surface); `signal` models everything beyond that — including most channels, where a Slack thread or GitHub issue is a multi-user conversation the agent participates in as one member, with sender identity carried in `attributes`.
- Channel examples no longer drop sender identity and event metadata during dispatch: GitHub (`sender`, issue ref, `title`, `installationId` — restoring the self-reply-loop guard), Teams, Google Chat, Linear, Telegram, Twilio, and Messenger regain the fields the `DeliveredMessage` migration lost, as flat `attributes`. Telegram media-only updates now dispatch a `'[photo message]'`-style placeholder body instead of an empty string.
- A joined submission's reply is now resolved through its settlement's derived linkage instead of by recency. Conversation settlements (`settlements[]` in history snapshots, the `submission-settled` chunk, and the SDK types in lockstep) expose `answeredBySubmissionId` — the submission whose response answered this one, derived at projection time from the attempt shared by the settlement record and the response's assistant records, so nothing new is stamped at settle time and existing conversations resolve retroactively. Previously a delivery that joined a busy response read "the conversation's last assistant message" as its reply, which silently returned a **later** submission's answer once the conversation moved on; that recency fallback now applies only to legacy settlements that predate attempt stamping.
- The SDK client's `read()` rejects an admission that belongs to a different conversation (compared by pathname, so service-binding setups that never dial the URL's host are unaffected) instead of waiting on one conversation's stream and reading a reply out of another.
- The SDK's `wait()` (and the new `read()`) now recognize a settlement folded into a `conversation-reset` snapshot — previously a settlement subsumed by a reset chunk recorded in the same durable batch (for example alongside a compaction) was missed, leaving the wait hanging until the stream produced another event.
- Removed dead per-submission result computation left behind by the result-await removal (each settled submission no longer builds a response text and full-conversation usage aggregate that nothing reads), the never-populated `interruptedTools` field on `SubmissionInterruptedError` meta and the terminal-advisory renderer, and the unused `AttachedAgentEventCallback`-era boolean returns on internal settlement helpers.
- A bare `"Provider finish_reason: error"` — how pi-ai's OpenAI-compatible layer reports an aggregator (e.g. OpenRouter) upstream provider dying mid-generation — is now retried with the same backoff as a 5xx instead of terminalizing the submission. Qualified reasons (`error_quota`, `error-content-filter`, `content_filter`, …) stay terminal.
- Failed and aborted turns are now structurally detectable in the conversation timeline: the terminal advisory message the runtime appends when a submission settles short of a reply carries a `settlement: { outcome: 'failed' | 'aborted' }` marker (the message's `submissionId` names the settled submission), identically in `history()` snapshots and live updates, with the `@flue/sdk` and `@flue/react` message shapes updated in lockstep — so clients render a stopped or failed turn from the structured field instead of sniffing advisory record ids and parsing prose (which is what the repository's demo chat did for aborts; it now uses the marker and renders failed turns too). Completed submissions get no timeline marker (the assistant reply is the marker), recovery and narration advisories carry none, and the snapshot's `settlements[]` stays the programmatic outcome index — now also exposed on `@flue/react`'s `useFlueAgent()` snapshot as `settlements` (with `FlueConversationSettlement` re-exported), purely additive to the existing `status`/`error` semantics. Internally, the canonical `submission_settled` record now requires its `submissionId` — every writer already stamps it — with the reducer fold rejecting a record missing it, which retires the projection layer's tolerate-missing-id branches; no storage schema bump.
- A live conversation stream can no longer stall silently forever. Nothing in the read path owned a deadline: a half-open TCP connection (NAT timeout, laptop sleep), a proxy blackhole, or the durable-stream client's internal retry loop — which retries 5xx responses forever without ever surfacing — left the SDK's `observe()` in phase `'live'` indefinitely while the UI showed a spinner on a conversation that had long since moved on. The observation loop now runs a liveness watchdog: the runtime already produces transport activity at least every ~30s on both live modes (empty long-poll responses, idle SSE control events), so 90 seconds of total silence — no chunk and no activity — cancels the stream (aborting the underlying connection) and recovers through the ordinary retry backoff and a fresh history re-hydrate; a stall is not an auth failure and never consumes the bounded auth-retry budget. Relatedly, resuming at an offset the stream no longer has (a dev-server restart on the in-memory store leaves clients holding offsets beyond the regrown stream's head) now fails loud with a structured 416 `stream_offset_gone` error — validated before the response commits on the plain, long-poll, and SSE paths, with the requested offset and current head in `error.meta` — instead of surfacing as a generic 500 that the durable-stream client retried invisibly forever; 416 sits outside that client's retry set and outside the SDK's fatal set, so existing clients recover automatically through the same retry → re-hydrate path.
- A conversation stream that is reset and regrown under a live observer (a dev-server restart on the in-memory store, a wiped store) is now detected and recovered automatically instead of silently serving a different conversation at the same offsets. The stream's durable generation identity now crosses the wire: history snapshots carry it as `FlueConversationSnapshot.incarnation`, and the `updates` view emits a minimal `stream-checkpoint` chunk — once per SSE connection (the first data frame, so transport-internal reconnects re-learn it) and on every JSON updates response. It rides an ordinary data frame deliberately: the durable-stream client strips response headers and unknown control-frame fields, so an in-band chunk is the only channel that reaches SDK code. `observe()` records the incarnation at hydrate time and, on a mismatched checkpoint, cancels the stream and re-hydrates immediately — the phase dips to `'connecting'` with no error, no backoff, and no cost to the bounded auth-retry budget — closing the nastiest corner of a regrown stream: replayed positions at overlapping offsets that position dedup would otherwise silently eat. The checkpoint carries no position (it can never disturb dedup), counts as watchdog liveness, and is skipped by every other chunk consumer (`wait()`, the CLI presenter, the handle's `read()`). Relatedly, the continuity invariant the whole read path leans on — a resume offset never advances past content not yet handed to the consumer, so a connection dying at any point either replays the in-flight batch (dedup absorbs it) or resumes behind content the client already holds, and a truncated payload fails loudly into a full re-hydrate — is now documented in the SDK's stream wrapper and pinned by a dedicated suite that runs against the real `@durable-streams/client`, so a dependency upgrade or refactor that breaks it turns tests red instead of shipping as silent stream divergence.
- The SDK's `observe()` no longer treats every 401/403 as permanently fatal. Previously any single auth failure — even a transient token-expiry race — published phase `'error'` and stopped the observation until a manual `refresh()`, which could leave a live UI frozen on a conversation that had long since completed. Auth failures now retry through the normal reconnect backoff, and because the client's header factory re-resolves per request, each attempt carries freshly minted credentials — a token-expiry race heals on the next attempt in about a second. The retries are bounded at three consecutive failures with no intervening progress (a successful history read or an applied update chunk), after which the observation settles to phase `'error'` with the last error as before, so a genuinely revoked credential still surfaces within seconds instead of retrying forever. A 400 stays immediately fatal.
- The settlement followers — the SDK client's `wait()` and `read()` — now carry the same stall, auth, and stream-reset resilience as `observe()`. Previously they ran a bare loop over the conversation `updates` stream: a half-open connection meant waiting forever with no deadline anywhere, a single 401 from a token-expiry race rejected the wait outright, and a stream reset and regrown under the follow could serve different content at the same offsets undetected. Now 90 seconds of total transport silence cancels the dead stream, a 401/403 retries with freshly re-resolved headers (bounded at three consecutive failures with no intervening delivered chunk, after which the last auth error rejects as before; 400 and other statuses stay immediately fatal), and a mismatched `stream-checkpoint` incarnation or a 416 stale-offset error recreates the stream — from the admission offset, or from the origin once the admission offset is gone — instead of hanging or rejecting. Settlement scanning is pure and replay-safe, so recovery needs no history snapshot: the follow just re-reads and re-scans, with replayed chunks position-deduped so `onEvent` never observes a chunk twice. `FlueExecutionError` semantics are unchanged — failed and aborted settlements reject exactly as before. This matters most for `read()`, which is documented as durable re-attach from any process at any later time, where "any later time" now includes streams that stalled, credentials that flapped, and stores that were reset in between.
- Server-side error logs are now cause-chain faithful: the renderer's log lines print every `cause` level (and `AggregateError` members) with stacks instead of one amputated level, a Cloudflare Durable Object whose SQLite stores fail to initialize logs the full chain and stacks DO-side before the constructor throw crosses the workerd tunnel message-only (the flattened message it tunnels now carries every cause message, and conversation-store init failures get the same framing instead of escaping unwrapped), and a Worker→DO forward that rejects is wrapped to name the agent, instance, and verb in the rendered log.
- A settlement recovered from the crash window between reserve and finalize now publishes the live `submission_settled` event when a later reconcile pass finalizes it. Previously the submission settled durably but silently on the runtime event stream — the documented "emitted on every terminal path" contract had a hole exactly where a process died mid-settlement.
- A joined delivery's live `submission_settled` event now carries the joined submission's own `submissionId`; the host context's decoration previously overwrote it with the **host's** id, so an observer keying on `submissionId` never saw the joined delivery settle (the durable settlement record was always correct).
- The dev-mode lifecycle logger is now an `observe()` subscriber over `submission_running`/`submission_recovery` (recovery failures now show up in dev output), retiring the bespoke `onInteractionStart` callback that was threaded through both coordinators and both generated entries to deliver one log line.
- The `local()` sandbox now resolves a command killed by its `timeoutMs` deadline with exit code `124` — the `timeout(1)` convention the sandbox contract documents and the other first-party adapters follow — instead of `1`, so a model-requested timeout is distinguishable from an ordinary command failure.
- A queued submission that can never be claimed — canonical materialization permanently failing (an agent renamed or removed after rows were admitted, an `initialData` schema tightened between admission and recovery, a persistently failing conversation writer) — is no longer un-terminable. Such a row had no budget, no timeout, and no settlement (the durability budget only starts at claim), and `abort()` couldn't save it either: abort settlement only ran through attempt-based paths, so an aborted, un-materializable submission kept waking the coordinator every 30 seconds forever. Both coordinators' unready passes now terminalize the class: a durable abort settles the row as `aborted` immediately (abort is the guaranteed escape hatch for every stuck class), and materialization failing past `acceptedAt` plus the agent's `durability.timeoutMs` static (store default one hour) auto-fails it with the persistent error, emitting the live `submission_settled` plus a `submission_recovery` with `outcome: 'terminated'`. Settlement goes through the store's first-terminal-wins queued CAS, so coordinators racing the same row converge on one settlement — and the Cloudflare Durable Object goes idle instead of re-arming its backstop indefinitely. These settlements carry no canonical stream record, so a stream-following waiter (`wait()`/`read()`) does not observe them durably; for the never-materialized classes the instance itself does not exist and a late read fails fast with `AgentInstanceNotFoundError`, and the settled row remains the durable outcome authority.
- Coordinator recovery failures now reach both tracing adapters and the Sentry blueprint: `@flue/opentelemetry` emits `submission_recovery` as a stackless log record, the Cloudflare native tracing adapter records it as a span event on the ambient platform span, and the Sentry blueprint (bumped to version 4) reports it as a breadcrumb rather than an issue.
- On Cloudflare, the whole agent response now runs inside the Durable Object's own alarm invocation instead of detaching behind the 202: admission answers first and the response begins on the next zero-delay alarm tick (typically tens of milliseconds), so invocation-scoped platform tooling — Workers observability spans, log and outcome attribution, Sentry's Durable Object wrapping — sees every model turn and tool call as one platform-visible unit instead of force-closed spans attributed to no invocation.
- Sandbox operations can no longer hang forever when the sandbox dies mid-call. The `cloudflareSandbox()` adapter runs every RPC through a death detector — while a call is pending it polls the container state every 5 seconds (a Durable Object storage read, no container round trip) and rejects with the new `SandboxDiedError` once the container reports stopped, with an unanswered probe presuming the Durable Object itself dead — so a hung tool, attempt, or abort settles instead of waiting on an answer that will never come; there is deliberately no deadline, so a legitimately slow command on a healthy container is never interrupted (#497). `SandboxDiedError` is provider-neutral so ecosystem adapters can throw it for consistent shell classification, and the `SandboxApi` contract now states the liveness expectation for adapter authors: in-flight operations settle when the sandbox dies, by whatever mechanism the provider SDK supports, with adapters lacking one carrying a documented limitation.
- Conversation batches larger than Cloudflare Durable Object SQLite's ~2 MB per-value cap no longer fail the append with a raw `SQLITE_TOOBIG`: serialized batches past 1 MB spill into 512 KB chunk rows inside the same transaction and are reassembled with validation on read, and a 12 MB pre-append ceiling turns a pathological batch into an actionable error naming the largest record's type, id, and approximate size (#289).
- Admission owns instance identity, so a submission no longer runs full root-harness initialization twice before its first model turn — materialization previously opened a whole session (full stream reduce, agent render, a sandbox session that was then dropped undisposed, workspace discovery) just to obtain the conversation identity, and processing opened it all again (#495).
- Conversation loads fold in place instead of cloning the reduced state once per stored batch, and resident conversation state shrinks to an index over the log: on a 30 MB delta-heavy log stored as ~3,000 batches, a from-scratch load drops from ~2.6 s to ~0.8 s, with streaming-heavy conversations gaining the most (#499).
- A model-invoked `task` call naming an agent outside the declared roster now returns a plain tool result stating the miss and the current roster — the same pattern as an unknown `activate_skill` name — instead of throwing a typed error into an error outcome; programmatic resolution keeps `SubagentNotDeclaredError` (#522).
- A Workers AI stream that ends with no error frame and no `finish_reason` — a response truncated in transit, Cloudflare-acknowledged transient behavior under load — is now classified retryable at the throw site and enters the bounded in-loop retry instead of hard-failing the submission.
- AI Gateway models work fully through the Workers AI binding provider (#525): pi's `cloudflare-ai-gateway` catalog is hydrated into the `cloudflare` provider's model list (vendor-prefixed, e.g. `cloudflare/openai/…`), so gateway models resolve with real cost, context-window, reasoning, and image-input metadata instead of the zero-metadata fallback that silently replaced image attachments with text placeholders; `openai/` gateway models are spoken in the OpenAI Responses wire format the `/openai` gateway route requires, where previously every non-`anthropic/` id was sent a chat-completions payload and failed with a gateway 400 before any tokens streamed; and a gateway id missing from the catalog still streams (its wire format inferred from the vendor prefix) with a once-per-isolate warning naming the metadata gap.
- `@flue/redis` reads `HGETALL` and `CONFIG GET` replies in both RESP2 and RESP3 shapes, fixing stream reads that saw an empty hash under node-redis v6's RESP3 default — creates read back missing and every append failed with "Stream does not exist.".
- Webhook ingress hardening across the channel packages: signature verification awaits `subtle.verify` so a bad signature reports as a verification failure instead of a 500, HMAC verification keys are imported once with a guarded verify (Slack, WhatsApp, Notion, Linear, GitHub), Discord rejects signed timestamps outside a five-minute freshness window, Twilio signs every occurrence of repeated form values so distinct bodies never share a signature, Teams' signing-key cache gains a 60-second TTL floor and a cooldown on failed refresh, Notion keeps answering verification deliveries when `verificationToken` is configured, Telegram length-guards its constant-time secret-token compare, Google Chat answers 400 rather than 413 for a mid-stream body read failure, webhook-handler exceptions are no longer swallowed, and request body streams are cancelled without unhandled rejections.

## 1.0.0-beta.9 - 2026-06-29

### Fixes & Other Changes

- Conversation message projections now include server-authored timestamps, and SDK/React clients preserve those timestamps while maintaining optimistic send state.
- Cloudflare Durable Object agent execution now establishes the instance context at agent entry boundaries, fixing runtime paths that needed the active instance during direct prompt handling.
- Released the database adapter packages (`@flue/libsql`, `@flue/mongodb`, `@flue/mysql`, `@flue/postgres`, and `@flue/redis`) on the current beta line.

## 1.0.0-beta.8 - 2026-06-29

This pre-1.0 release reworks how an agent's conversation is durably recorded and communicated to clients, replacing the beta session-store model with one append-only canonical stream per instance behind a single client-facing protocol. The breaking surface is concentrated in this conversation layer; agent execution, models, tools, and workflows are unchanged. Because the persisted format changed, stores are reset-only (schema v4) with no migration from beta formats, so existing data must be cleared before upgrading. For guides and API reference, see the [documentation](https://flueframework.com/docs/).

### Breaking Changes

- **Persisted storage is reset-only schema v4.** Pre-1.0 persisted stores from any other schema version are rejected and must be cleared; there is no migration from the beta session-store formats. Custom `PersistenceAdapter` implementations must provide `conversationStreamStore` and `attachmentStore` alongside execution, run, and event-stream stores, and custom `AgentSubmissionStore` implementations must add `requestSessionAbort()` and persist an `abortRequestedAt` signal for the new agent abort path. `SessionStore` and session-transcript adapter contracts are removed.
- **Agent conversations use one append-only canonical stream per agent instance.** Session history, compaction, child topology, tool outcomes, settlement, and recovery are canonical records in that stream; operational submission rows and observable event streams are not transcripts. Sessions append for the instance lifetime, per-session deletion is removed, and retained Action or Task conversations are no longer recursively deleted. Workflow-local canonical conversation state is scoped to one workflow execution rather than shared across runs.
- **Agent conversation reads expose one materialized projection, not canonical records.** `client.agents.history()` returns a `FlueConversationSnapshot` and `client.agents.observe()` maintains a live `FlueConversationState`; both are built from a single, strictly-validated UI chunk protocol (`ConversationStreamChunk`) that the runtime projects from its private canonical log. The canonical record schema, the client-side reducer, `agents.updates()`, and replay/offset bookkeeping (`AgentConversationDeltaState`, `recordIds`) are no longer public. `@flue/react` consumes the SDK projection directly: its message types are renamed `FlueConversationMessage` / `FlueConversationPart` (no AI SDK compatibility is claimed), tool parts are `dynamic-tool`, and attachments and optimistic uploads share one `file` part.
- **Conversation reads address the agent instance's default conversation only.** The `conversationId`, `harness`, and `session` selectors are removed from the SDK, the HTTP conversation route, and `useFlueAgent`; the vestigial React `history: 'all'` option is removed.
- **Attachments are separate immutable payloads with an opt-in byte route.** Canonical records carry opaque references resolved through the required `AttachmentStore`. The public conversation projects them as `file` parts carrying `{ mediaType, id?, size?, filename?, url? }`. Bytes are served from a new `GET /agents/:name/:id/attachments/:attachmentId` route that is **opt-in per agent**: it returns 404 unless the agent module exports an `attachments` Hono middleware (which authorizes and scopes access). `@flue/sdk` resolves a ready-to-use `url` onto durably-recorded `file` parts (and exposes `client.agents.attachmentUrl(name, id, attachmentId)`); a local optimistic echo instead carries a `data:` URL preview of the bytes being uploaded.
- **Free-floating conversation data events are removed.** `emitData()` and standalone `data-*` message parts are removed from runtime, tool, Action, SDK, and React APIs. Structured tool output remains available on the owning tool part; workflow Actions continue to return validated structured output.
- **The `model: false` agent configuration is removed.** Every agent definition and profile must declare a concrete default model string; per-call `model` overrides still apply. The `ModelConfig` type and `ModelNotConfiguredError` are removed.

### New Features

- **Agent work can be aborted.** `client.agents.abort(name, id)` (and `POST /agents/:name/:id/abort`) stops the in-flight attempt and settles queued work for an agent instance as a distinct aborted outcome, on both the Node and Cloudflare runtimes. Waiters reject with the new `SubmissionAbortedError`, and the abort surfaces in `observe()` / `history()` as a `submission_aborted` advisory. Crash-interrupted work found during recovery settles as aborted rather than resuming.
- **Cloudflare AI binding models can route to Anthropic through AI Gateway.** Binding-backed models whose id begins with `anthropic/` now use the Anthropic Messages wire format, alongside the existing OpenAI-compatible Workers AI path.

### Fixes & Other Changes

- Canonical tool outcomes are now durably recorded before one atomic commit publishes a complete tool-result batch. Recovery reuses known outcomes and materializes unknown interrupted outcomes without exposing partial tool-result prefixes.
- Recovery now resumes an in-flight, model-invoked `task()` subagent in-process from its durable conversation and resolves the parent's tool call from the resumed result, instead of leaving a generic interrupted marker (#378).
- Direct agent prompts now record the user message in the canonical conversation (with its submission id) on both the Node and Cloudflare runtimes, so a page refresh reconstructs the full transcript — including the user's prompt — from `client.agents.history()` / `observe()` instead of dropping it.
- `@flue/react` keeps a stable message id across the optimistic→confirmed transition (the canonical user message is re-keyed to the optimistic id), so keyed/virtualized transcripts no longer see a remove+add that breaks auto-scroll. Failed sends are retained in the transcript and surfaced via a new `failedSends` snapshot field for retry affordances instead of silently disappearing. Optimistic image sends render an instant local preview.
- `flue dev` now serves permissive, credential-safe CORS (reflecting the request `Origin`, answering preflight with 204, and exposing the `Stream-Next-Offset`, `Stream-Up-To-Date`, and `Location` headers) so a separate-origin SPA can call the dev server and advance its durable-stream resume offset without configuration. Deployed Node servers are unchanged; CORS there remains an application concern.
- `@flue/sdk` binds its default `fetch` to `globalThis`, fixing a `TypeError: Illegal invocation` when calling the client from a browser without a pre-bound `fetch`.
- JSON output snapshots now drop `undefined`-valued object properties to match `JSON.stringify`, so Actions, tools, and workflows can return idiomatic unset optional fields (#364).
- `flue dev` now rebuilds on source edits on Windows, where path-separator differences previously made edits look like output-directory changes and skipped the rebuild (#377).
- Updated `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to 0.80.2.

## @flue/runtime, @flue/cli, @flue/sdk, and @flue/react 1.0.0-beta.7 - 2026-06-25

### New Features

- Added durable structured data parts. Workflows, custom tools, and model-invoked Actions can emit validated JSON activity with `emitData()`, while `@flue/react` exposes AI SDK-compatible `data-*` message parts and reconciles lifecycle updates by name and id.

### Fixes & Other Changes

- Direct prompts now emit their persisted user message before model output so `@flue/react` can reconstruct it after refresh.

## @flue/runtime, @flue/cli, @flue/sdk, and @flue/react 1.0.0-beta.6 - 2026-06-25

### Fixes & Other Changes

- Packaged Agent Skill resources now remain available when a sandbox adapter does not provide a filesystem `read` tool.
- Interrupted stream recovery now persists compact, linearly growing segments, omits streamed tool-call arguments, and rejects segments larger than the persistence-safe 1.9 MB limit.
- `@flue/react` now accepts compatible `@flue/sdk` prereleases instead of requiring one exact prerelease.

## @flue/runtime, @flue/cli, and @flue/sdk 1.0.0-beta.5 - 2026-06-23

### Fixes & Other Changes

- `flue dev` now resolves attributed Markdown and Agent Skill imports exported by workspace packages.
- The built-in `read` tool now reads files only and returns the filesystem error when given a directory.
- Cloudflare projects now require `agents@^0.14.2`, whose schema migration repairs upgraded Durable Object SQLite databases missing the Agents SDK's MCP server table.

## @flue/react 1.0.0-beta.4 - 2026-06-23

### Fixes & Other Changes

- `useFlueAgent()` now publishes requested durable history atomically, exposes `historyReady`, continues live observation from the exact hydrated checkpoint, and keeps optimistic messages in their canonical transcript position when durable echoes arrive.

## 1.0.0-beta.3 - 2026-06-22

### Breaking Changes

- **The incomplete public `/openapi.json` route is removed.** It described only agent and workflow invocation while omitting Durable Streams reads, run metadata, and channels, so it was not a reliable contract for the mounted public API. Use the documented HTTP routes or `@flue/sdk`; a public OpenAPI document may return once it can describe the complete surface accurately.
- **`flue run` now executes agents and workflows through the normal HTTP application.** Local runs temporarily expose route-free resources through an existing authored `flue()` mount and execute `app.ts` plus application and resource middleware. Use `--server <path>` to select an authored local mount or an absolute `--server <url>` with `agent:<name>` or `workflow:<name>` to attach remotely; the earlier private child-process invocation path is removed.
- **Workflows are now definitions built around Actions.** Workflow modules must default-export `defineWorkflow({ agent, action })` or `defineWorkflow({ agent, input?, output?, run })`. Every workflow requires an agent definition. The runner now owns root harness initialization, so the legacy named `run(ctx)` export, public `ctx.init()`, named workflow harness options, and workflow payload passed to agent initializers are removed. Move `ctx.payload` to a declared Action `input`, bind the agent on the workflow and use the supplied `harness`, and move environment- or resource-dependent policy to the agent initializer. Action context does not expose `ctx.id`, `ctx.env`, or `ctx.req`; validate transport data before admission and pass required values explicitly as input.
- **Agent and workflow declaration APIs use consistent `define*` naming.** `createAgent()` is renamed to `defineAgent()` and its returned type is now `AgentDefinition`; `createAgent()` remains as a deprecated compatibility alias. `createWorkflow()` is renamed to `defineWorkflow()` and its returned type is now `WorkflowDefinition`, with no compatibility alias. `CreatedAgent` and `CreatedWorkflow` are removed.
- **Tool definitions now use `input`, `output`, and `run`.** Replace `parameters` with an optional Valibot `input` schema and replace `execute(args, signal)` with `run({ input, signal })`. The removed `parameters` and `execute` fields now produce a migration error. Return structured data directly from `run()` instead of calling `JSON.stringify()`; Flue validates and transforms declared output, snapshots the result, and JSON-serializes it for the model.
- **Workflow invocation data is consistently named `input`.** Replace SDK `{ payload }` with `{ input }`, `flue run --payload` with `flue run --input`, `RunRecord.payload` with `RunRecord.input`, `CreateRunInput.payload` with `CreateRunInput.input` in custom `RunStore` implementations, and `run_start.payload` with `run_start.input`. HTTP request bodies remain unwrapped JSON. Built-in persistence adapters continue reading existing physical `payload` columns and keys. Persisted non-v3 product events, including legacy `run_start.payload` events, are rejected and must be cleared or migrated.
- **Workflow and delegation types are simplified.** `ExtractedWorkflow` and `InlineWorkflow` are removed; both `defineWorkflow()` forms return specialized `WorkflowDefinition` types. `TaskDepthExceededError` and `task_depth_exceeded` are renamed to `DelegationDepthExceededError` and `delegation_depth_exceeded` because the limit applies across nested Tasks and Actions.
- **Runtime context types now describe their actual roles.** `FlueContext` is renamed to `FlueEventContext` for `observe()` subscribers, and `AgentCreateContext` is renamed to `AgentInitializerContext`.
- **Session persistence moves to version 8.** Custom `SessionStore` adapters must replace `taskSessions` with `childSessions: ChildSessionRef[]`, using discriminated Task and Action references. Existing version 6 session data is unsupported and must be cleared or migrated.
- **Workflow HTTP exposure and receipts are simplified.** A workflow's `route` export now controls only `POST /workflows/:name`; existing runs are private over HTTP unless the workflow separately exports `runs: WorkflowRunsHandler`. When upgrading, add `runs` to every workflow whose runs must remain available to `client.runs`, `useFlueWorkflow()`, or raw `/runs/:runId` requests, and move or share the previous run-read authorization from `route`. Omitted `runs`, unknown runs, and runs owned by removed or renamed workflows now return the same `404`. Workflow HTTP and SDK admission receipts are now `{ runId }`, and waited results are `{ runId, result }`; remove uses of workflow `streamUrl` and `offset`, and use the known `runId` with `client.runs` or `/runs/<runId>` instead. Workflow responses no longer include `Location` or `Stream-Next-Offset` headers. Continue forwarding required credentials through SDK client headers. Custom `RunStore` adapters must return only `{ runId, workflowName }` from `lookupRun()`; `listRuns()` continues returning full `RunPointer` values. Agent receipts are unchanged.
- **The `flue logs` command is removed.** Use SDK `client.runs.get()`, `client.runs.events()`, or `client.runs.stream()` for typed run inspection, or consume the raw `/runs/:runId` APIs. The owning workflow must still export `runs` middleware for HTTP access.
- **Event indexes are no longer stream offsets.** `eventIndex` remains the identity and ordering coordinate for events within a runtime context, but workflow consumers must not convert it into a Durable Streams resume offset. Checkpoint `FlueEventStream.offset` or the raw `Stream-Next-Offset` header instead.
- **Model telemetry is canonicalized in FlueEvent v3.** `turn_request` now requires `request: ModelRequest`, while terminal `turn` requires a `ModelRequestInfo` summary and `ModelResponse`. Provider registration identity (`providerId`) and semantic provider identity (`providerName`) are distinct; output, usage, finish reason, and normalized errors live under `response`. Removed top-level model/provider/API/input/reasoning/compaction/output/usage/stop-reason/error fields have no aliases or fallback reads. Runtime and SDK readers reject every non-v3 product event with structured upgrade guidance. `FlueObservation` now reuses the product event's `v` and adds live-only caller and tool detail; the unused `FlueTelemetryRecord` projection and redundant request `stream` field are removed. The OpenTelemetry GenAI projection revision is 5 and Flue telemetry extension revision is 3; the semantic-convention revision remains unchanged.
- **Agent Skill names now follow the specification's ASCII naming rules.** Imported skills, workspace-discovered skills, and skills created with `defineSkill()` must use 1–64 lowercase ASCII letters, numbers, and single hyphens, with no leading or trailing hyphen. Rename previously accepted Unicode skill names and their directories before upgrading.

### New Features

- `useFlueAgent()` now accepts a `live` option so React clients can select SSE or long-poll Durable Streams transport.
- Actions now serve as reusable finite orchestration for both workflows and model tools, with invocation-scoped harnesses, strict JSON output serialization, and one execution path for schema validation and transformed values.
- Agent definitions can expose Actions through `actions`. Model-invoked Actions run as framework-owned tools in isolated child scopes while sharing the parent policy, sandbox, filesystem, and environment. Action sessions are retained with their parent, recursively deleted, cancellation-aware, and governed by the same mixed Action/Task delegation-depth limit.
- Added top-level `invoke(workflow, { input })` for admitting discovered workflow definitions programmatically. It returns `{ runId }` after real run and event-stream admission, does not wait for completion, bypasses route middleware, supports route-free workflows, and preserves Node and Cloudflare's existing execution topology.
- Added `defineSkill()` for defining Agent Skills entirely in TypeScript, including instructions, standard frontmatter metadata, and supporting text or binary files. Defined skills use the same progressive-disclosure activation and lazy file access as imported `SKILL.md` directories, enabling single-file agents without build-time skill imports.

### Fixes & Other Changes

- `flue dev` now has a quieter, timestamped server output with discovered resources and concise agent and workflow lifecycle logs.
- `flue dev` now uses the existing Vite development-server watchers for Node and Cloudflare instead of a separate recursive project watcher. Projects can export a named `vite` configuration from `flue.config.*` to customize native Vite behavior such as `server.watch.ignored`.
- Workflow execution now validates input before initializing the agent or sandbox, waits for active operations to settle before terminal run persistence, and compensates failed stream or scheduler admission so runs are not left active indefinitely.
- Fixed Cloudflare sandbox shell calls failing before execution because an `AbortSignal` was sent across the Durable Object RPC boundary.
- OpenTelemetry now projects complete Flue workflow, agent, inference, delegated-task, and tool execution into pinned GenAI semantics with persistent session conversation IDs, active trace context, provider and usage metadata, metrics, exception Logs, and documented `flue.*` extensions. Content capture uses one default-off global policy with a detached transform, deterministic structural and UTF-8 byte limits, independent external delivery, safe diagnostics, and bounded truncation/omission markers. Provider inference spans exclude local tool latency, compaction calls activate their own chat spans, workflow recovery creates a new trace segment, and caller shell execution has one active Flue-owned span. Generated Node applications dispose instrumentation during shutdown and reload. The GenAI projection revision is 5 and Flue telemetry extension revision is 3; the pinned semantic-convention revision and schema are unchanged.
- Updated `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to 0.79.10.

## 1.0.0-beta.2 - 2026-06-17

### Fixes & Other Changes

- Fixed model-invoked `task` calls being unable to pass images from the current conversation to a child agent. Flue now exposes stable attachment IDs alongside image prompts and accepts `attachments: [{ id }]`, including across session reloads while the image remains visible in the calling session's model context.

## 1.0.0-beta.1 - 2026-06-16

### Breaking Changes

- **Persistence adapters now use one async `connect()` contract.** Custom adapters return `executionStore`, `runStore`, and `eventStreamStore` together; `RunRegistry` is removed in favor of `RunStore`, and adapters must stamp and check schema versions.
- **Workflow run APIs are simplified.** Run IDs are now opaque `run_<ulid>` values, invocation responses use one flat `{ streamUrl, offset, runId? }` envelope, and `GET /runs/:runId?meta` replaces the removed admin run API. `admin()`, `client.admin.*`, `adminBasePath`, and related docs are removed.
- **Tool and timeout APIs changed.** `defineTool({ parameters })` now uses valibot instead of TypeBox, the root `Type` export is removed, duration fields are `timeoutMs`, and durability `retry` becomes `maxAttempts`.
- **Cloudflare and sandbox cleanup.** `cloudflareSandbox()` replaces the workerd stub heuristic; `getVirtualSandbox`, `sandbox: false`, and expired sandbox migration shims are removed.
- **Session and event contracts are tightened.** Public session operations expose `FlueSession`, subagent profiles are self-contained, session errors are typed, and durable events now carry `v: 1` without persisting `turn_request`, `message_update`, or raw `assistantMessageEvent` payloads. Streaming deltas are best-effort live progress; `message_end` is authoritative for completed assistant messages, and late attachment may miss earlier partial output until it arrives. Internal interrupted-turn recovery is unaffected.
- **Cloudflare extension imports moved.** Generated-entry plumbing now lives under `@flue/runtime/cloudflare/internal`; user-facing Cloudflare imports remain authoring-only.
- **GitHub handlers now receive provider-native deliveries.** Replace `{ c, event }` with `{ c, delivery }`; branch on `delivery.name` and native `delivery.payload` fields instead of Flue's normalized `event.type`, `event.payload`, and `event.raw` wrappers. The fixed event allowlist, synthetic `unknown` variant, form-encoded ingress, and `handlerTimeoutMs` are removed.
- **Slack handlers now receive provider-native payloads.** `events`, `interactions`, and `commands` use `{ c, payload }`; Events API callbacks expose the official `SlackEvent` union, and normalized wrappers, fixed-workspace filtering, package timeouts, and legacy interaction types are removed.
- **Discord handlers now receive provider-native interactions.** Callbacks preserve Discord API v10 fields and numeric discriminants; normalized wrappers, redundant application-id filtering, the non-cancelling package timeout, and redundant guild channel/thread identity are removed.
- **Google Chat handlers now receive provider-native deliveries.** Direct interactions use `{ c, payload }`, wrapped Workspace Events use `{ c, delivery }`, and normalized event wrappers and the non-cancelling package timeout are removed.
- **`observe()` now receives every event directly.** The `types` filter and per-subscriber JSON snapshots are removed; callbacks should branch on `event.type` and treat events as read-only.

### New Features

- Built-in `sqlite()` now persists workflow runs and indexes, matching PostgreSQL and Cloudflare durability; all built-in SQL stores now schema-version stamp.
- `@flue/runtime` exports `listRuns()`, `getRun()`, and `listAgents()`; SDK `runs.get()` uses public `?meta`; workflow `wait=result` and typed direct-agent prompt responses are supported.
- `CallHandle` now implements the full Promise interface, and SDK stream coordinates are taken from server responses rather than fabricated.
- `FlueFs.writeFile()` now guarantees parent directory creation in every sandbox mode; `ShellOptions.timeoutMs` is available for shell operations.
- OpenTelemetry spans and attributes now align with GenAI semconv.
- Added `@flue/react` with `FlueProvider`, `useFlueAgent()`, and `useFlueWorkflow()` for live agent transcripts and workflow-run observation. Agent messages use an AI SDK v5-compatible parts shape without a runtime dependency on `ai`.
- Added first-party `@flue/stripe`, `@flue/notion`, `@flue/resend`, `@flue/shopify`, `@flue/intercom`, `@flue/zendesk`, `@flue/salesforce`, `@flue/teams`, `@flue/google-chat`, `@flue/linear`, `@flue/telegram`, `@flue/whatsapp`, `@flue/twilio`, and `@flue/messenger` packages for verified HTTP ingress, constructor-owned typed handlers, canonical provider identity where available, and discovered `channels/<name>.ts` routing. Existing `@flue/github`, `@flue/slack`, and `@flue/discord` packages were rewritten and expanded around the same channel contract. Named `flue add` blueprints create editable project code using provider SDK or Fetch clients and application-owned tools.
- `flue add <kind> <name|url>` now serves categorized channel, database, and sandbox blueprints. `flue update <kind> <name|url>` returns the same current guide with versioned primary-file markers and cumulative upgrade instructions so coding agents can update generated integrations while preserving application customizations.
- Added driver-free `@flue/mysql`, `@flue/redis`, and `@flue/mongodb` persistence adapters with durable sessions, submissions, workflow runs, event streams, and image chunks. New database blueprints and ecosystem guides cover MySQL, Supabase, Redis, Valkey, and MongoDB.
- Durable event-stream reads accept `tail=N` to start from the beginning while reading at most the latest N events. Direct agent prompt receipts and their emitted events now expose a `submissionId` for reliable correlation.
- `@flue/sdk` accepts browser-relative base URLs such as `/api`, exposes typed message snapshots, and supports `tail` across stream APIs.

### Fixes & Other Changes

- The WhatsApp channel now accepts Business-Scoped User ID webhook payloads
  when Meta omits phone-number fields, preserves BSUID and parent-BSUID
  metadata, and uses collision-safe phone, BSUID, and group conversation
  identities. Its editable client example sends BSUID messages through the
  SDK's authenticated low-level request path.
- Channel routing now accepts valid Fetch responses across JavaScript realm
  boundaries while continuing to reject tagged non-response objects.
- Recovery now resumes shutdown-interrupted turns, settles completed work before budget or timeout checks, repairs partial tool batches without replaying completed tools, and emits durable submission-settlement events for waiters.
- Cloudflare attempt markers are now Flue-owned rather than querying private Agents SDK tables.
- `flue logs` treats `--since` as an opaque Durable Streams offset, supports `--format ndjson`, and uses public run metadata.
- Many bug fixes landed across Node and Cloudflare execution, SDK stream iteration, CLI shutdown and reload, Workers AI streaming, sandbox filesystem behavior, skill parsing, docs, and test coverage.
- Updated `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to 0.79.4, and aligned the documented Node.js minimum with their `>=22.19.0` requirement.
- Skills can now be imported from npm and workspace packages through Vite resolution; package-manager symlinks are supported, and packaged skill identity is derived from deployed content.
- Added a same-origin React chat example with agent conversation and workflow log views.

## 0.11.1 - 2026-06-11

### New Features

- Direct agent HTTP requests and `@flue/sdk` prompts can include images with up to 14 MiB of encoded data per image. Node and Cloudflare SQLite persistence stores image data in safe chunks and restores it for future turns and after restarts.

### Fixes & Other Changes

- The grep tool now uses ripgrep when available, falls back to grep, treats patterns as extended regular expressions by default, and supports literal matching.
- SQL-backed sessions now store each history entry in its own row instead of rewriting the entire session history as one JSON value. Session saves remain transactional and preserve ordered history across Cloudflare Durable Object SQLite, Node SQLite, and PostgreSQL.

## 0.11.0 - 2026-06-09

### New Features

- **`flue docs` browses the documentation offline.** The docs markdown already shipped inside `@flue/cli` is now reachable from the command line: `flue docs` lists every page, `flue docs read <path>` prints one page as Markdown, and `flue docs search <query>` prints ranked JSON results. Content requires no network access and always matches the installed CLI version. Designed for coding agents (search → read), per [Documentation](https://flueframework.com/docs/cli/docs/).

### Fixes & Other Changes

- Runtime events no longer carry raw image bytes (#221). Image content blocks in session events (`message_*`, `turn_request`, `turn_end`, `agent_end`, `tool_call`) keep their `mimeType` but have `data` replaced with the exported `IMAGE_DATA_OMITTED` sentinel before events reach observers and persisted run history. Model context and persisted session history retain the real bytes. Events persisted before this change are unaffected.
- Updated `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to 0.79.1.

## 0.10.2 - 2026-06-09

### Fixes & Other Changes

- Fixed workflow run-event persistence issuing one durable storage write per streamed chunk. Per-chunk streaming events (`text_delta`, `thinking_start`, `thinking_delta`, `thinking_end`) are now buffered and flushed to the event stream store at most once every 3 seconds instead of on every chunk. Live stream readers still see deltas; history replay and interrupted-stream recovery are unaffected.

### Breaking Changes

- **Durable Streams protocol replaces WebSocket and SSE transports.** Agent instances and workflow runs are now URL-addressable durable event streams. Clients consume events via DS-compliant `GET` (catch-up, long-poll, SSE) with automatic offset-based reconnection. `POST /agents/:name/:id` now returns `202 { streamUrl, offset }`; add `?wait=result` for `200 { result, streamUrl, offset }`. `GET /agents/:name/:id` reads the event stream. `GET /runs/:runId` replaces both `/runs/:runId/events` and `/runs/:runId/stream`. WebSocket transport, `AgentSocket`, `WorkflowSocket`, and all socket-related types are removed from `@flue/runtime` and `@flue/sdk`.
- **Named sessions removed from agent public API.** The `session` parameter is removed from prompt submission, dispatch, SDK, and CLI. Agent instances always use the `"default"` session internally. An agent instance is now a single conversation with a single event stream.
- **SDK rewritten with `@durable-streams/client`.** `@flue/sdk` now exports `agents.prompt()`, `agents.send()`, `agents.stream()`, `runs.stream()`, `runs.events()`, and `workflows.invoke()`. `agents.prompt()` waits for the result; `agents.send()` returns stream coordinates immediately. `FlueEventStream<T>` wraps the DS client's `jsonStream()` as an async iterable with `cancel()` and `offset` support.
- **`connectEventStreamStore()` is now required on `PersistenceAdapter`.** Custom adapters must implement this method and provide durable event-stream storage. The built-in `sqlite()` and `@flue/postgres` adapters provide implementations.
- **`client.runs.get()` now reads from the admin mount.** Applications using that SDK method must mount `admin()` and configure the client with the matching admin base path.

### New Features

- **`@flue/postgres` supports durable event streams.** `PgEventStreamStore` provides a Postgres-backed implementation of `EventStreamStore` with transactional `appendEvent`, in-process subscriber hooks, and full DDL in the existing migration transaction. Postgres deployments now have working `GET` stream endpoints for agents and workflow runs.
- **DS protocol read endpoints.** `GET` supports catch-up (JSON array), long-poll (30s timeout with `Stream-Cursor`), and SSE (with 15s heartbeat and control events). `HEAD` returns stream metadata. Responses include `Stream-Next-Offset`, `Stream-Up-To-Date`, `Stream-Closed`, `ETag`, and `Cache-Control` headers per the DS protocol spec. Reads use `Cache-Control: no-store`; there is no fallback polling path when a live subscription is unavailable.

### Fixes & Other Changes

- **`RunStore` reduced to metadata only.** `appendEvent()` and `getEvents()` removed; events are exclusively in `EventStreamStore`. `RunSubscriberRegistry` deleted.
- **Agent POST responses are now split by wait mode.** Default agent POST returns `202` with stream coordinates; `?wait=result` returns the terminal result. Event observation is decoupled from POST responses via the DS stream read path.
- **`SqliteEventStreamStore` creates its own tables in the constructor.** No separate `ensureEventStreamTables()` call required; removed from `ensureSqlAgentExecutionTables()` and `@flue/runtime/internal` exports.
- **`flue logs` rewritten to use `@flue/sdk` DS streaming.** Removed dead `--session` flag.
- Fixed stale WebSocket references in documentation, README, and generated entry code.

## 0.10.1 - 2026-06-08

### Fixes & Other Changes

- Fixed generated Node and Cloudflare app entrypoints by avoiding collisions with application-owned `app` bindings.
- Updated `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to 0.79.0.
- Fixed typos in documentation: "truely", "exited", and "suitible" (#211).
- Fixed docs search dialog throwing `InvalidStateError` when `Cmd/Ctrl+K` is pressed while already open (#214).
- Fixed SSE parser missing frame boundaries when CRLF is split across stream chunks or when using CR-only line endings (#216).
- Added `deleted_classes` and `renamed_classes` migration examples to the Cloudflare target documentation (#203).

## 0.10.0 - 2026-06-08

This is a large pre-1.0 release that establishes Flue's durability model across Node.js and Cloudflare. Rather than cataloging every intermediate beta change, this entry highlights the final APIs and the most important upgrade work. For guides and API reference, see the [documentation](https://flueframework.com/docs/).

### Breaking Changes

- **Cloudflare durable deployments require a migration.** Generated Durable Object bindings and class names changed to `FLUE_<NAME>_AGENT`, `FLUE_<NAME>_WORKFLOW`, `FLUE_REGISTRY`, `Flue<Name>Agent`, `Flue<Name>Workflow`, and `FlueRegistry`. Existing deployments must add authored Wrangler `renamed_classes` migrations for already-deployed agent and workflow classes, update direct binding access such as `env.Assistant` to `env.FLUE_ASSISTANT_AGENT`, and introduce fresh SQLite-backed agent classes through `new_sqlite_classes`; existing KV-backed classes cannot be converted in place. Install `agents >=0.14.1 <0.15.0` for the audited Agents SDK behavior used by this release.
- **Runtime surface cleanup.** Removed `tool_execution_*` event types, the `@flue/runtime/app`, `@flue/runtime/client`, and `@flue/runtime/sandbox` compat subpaths, public `AgentConfig` / `DirectAgentPayload` exports, public Cloudflare agent WebSocket adapters, `store()` from `@flue/runtime/cloudflare`, and the old Cloudflare shell migration stubs.
- **Persistence adapter contracts changed.** Custom adapters now implement `connectRunStore()` and `connectRunRegistry()` on `PersistenceAdapter`, use `SubmissionClaimRef` for `claimSubmission()`, and provide `renewLeases()`, `listExpiredSubmissions()`, and `deleteSession()` on `AgentSubmissionStore`.
- **Session state changed.** Ordinary session names beginning with `task:` are now reserved for framework-owned delegated-task history, and existing version-4 beta session state is rejected because provider affinity now uses one opaque `aff_<ULID>` key instead of derived instance/harness/session identifiers.
- **OpenTelemetry sanitization changed.** `captureContent` is replaced by an application-owned `sanitize(event)` callback; metadata and generic failure messages are exported by default.

### New Features

- **Unified durable agent execution.** Direct HTTP, SSE, WebSocket, local CLI, and `dispatch(...)` inputs now share one SQL-backed submission lifecycle on Node and Cloudflare: admission, same-session ordering, claiming, journaled execution, conservative recovery, and retained terminal receipts.
- **Pluggable persistence.** Add source-root `db.ts` adapters, built-in `sqlite(path?)` persistence for Node, the new `@flue/postgres` package, and the `@flue/runtime/adapter` / `@flue/runtime/test-utils` subpaths for custom backend authors.

  ```ts
  // src/db.ts
  import { sqlite } from '@flue/runtime/node';
  export default sqlite('./data/flue.db');
  ```

  ```ts
  // src/db.ts
  import { postgres } from '@flue/postgres';
  export default postgres(process.env.DATABASE_URL!);
  ```

- **Signal messages and mid-turn recovery.** Stream chunks are persisted during provider output so interrupted turns can resume from partial assistant text. Framework-injected context now uses signal messages for stream interruption/continuation, terminal submission advisories, dispatched input, compaction summaries, and branch summaries.
- **Cloudflare extension hooks.** Agent and workflow modules may export `cloudflare = extend({ base, wrap })` from `@flue/runtime/cloudflare` to add native Agents SDK lifecycle hooks beneath Flue-owned routing or wrap generated Durable Object classes with integrations such as Sentry.

### Fixes & Other Changes

- **Node execution is concurrent and shutdown-aware.** Different sessions now process in parallel through a concurrent claim loop. Claimed submissions carry renewable leases, and SIGINT/SIGTERM drains active work at turn boundaries before reclaiming unfinished submissions on next startup.
- **Postgres workflow history is durable.** `@flue/postgres` stores runs, run events, and the run registry in SQL-backed tables; built-in SQLite keeps run history in memory.
- **Cloudflare routing and recovery are stricter.** Generated agent and workflow bindings are resolved explicitly instead of inferred from the Agents SDK environment scanner, workflow event identity is append-only by `(runId, eventIndex)`, and Cloudflare workflow storage preserves same-ID reset behavior and explicit terminal `null` results.
- **Observability is more accurate.** OpenTelemetry now closes interrupted workflow spans correctly, exposes event indexes and compaction usage, and supports `resolveRootContext(event, ctx)` for parenting Flue roots under application-owned spans.
- **Runtime resilience improved.** Prompt operations retry transient provider failures with abortable exponential backoff, generated import paths are escaped safely, and Bun compatibility diagnostics now point users at the right runtime upgrade.

## 0.9.2 - 2026-06-03

### Fixes & Other Changes

- Fixed agents' ability to activate skills autonomously with the `activate_skill` tool.

## 0.9.1 - 2026-06-02

### Fixes & Other Changes

- **Fixed relative cwd double-scoping in custom sandbox connectors.** Flue now applies a created agent's `cwd` exactly once during `init()`, relative to the connector's provider-owned base directory. `SandboxFactory.createSessionEnv()` now receives only `{ id }`; connector implementations should stop consuming `cwd` there.
- **SDK: Export reusable option types.** `@flue/sdk` now exports option types for direct agent invocation, socket prompts, workflow-run event retrieval and streaming, and admin run listing, plus the `RunStatus` type.
- MCP tools discovered through paginated listings now preserve output-schema validation and required task-execution metadata across every page.
- `GET /admin/agents` and `client.admin.agents.list()` return one unpaginated list of all built agents. The unused `nextCursor` response field was removed from the SDK and OpenAPI schema.
- Workflow run stores no longer prune completed histories implicitly after 50 runs. Retention is now owned by the deployment or configured store.
- Cloudflare agent WebSockets now return a correlated error frame when persisted session restoration fails before a prompt.
- Cloudflare WebSocket attachments strip query strings and fragments before persistence so URL-carried handshake credentials are not retained.
- Agent and workflow WebSocket frames reject blank or whitespace-only `requestId` values, including optional agent ping IDs.
- Published the Message-Driven Agents guide, Sandbox Connector API, and Daytona integration guide on the documentation site. Replace saved root-guide or raw GitHub links with [Message-Driven Agents](https://flueframework.com/docs/guide/message-driven-agents/), [Sandbox Connector API](https://flueframework.com/docs/api/sandbox-api/), and [Daytona](https://flueframework.com/docs/ecosystem/sandboxes/daytona/).
- Refreshed homepage and documentation canonical URLs and social-preview metadata.
- **Cloudflare: Extend generated deployments and addressable agents.** Add an optional source-root `cloudflare.ts` module to export application-owned Durable Objects and compose non-HTTP Worker handlers. Addressable agent modules may export `cloudflare = extend({ base, wrap })` from `@flue/runtime/cloudflare` to add native Agents SDK lifecycle hooks beneath Flue-owned routing or wrap the final generated Durable Object class with integrations such as Sentry.
- **Cloudflare Sandbox exports are now explicit.** Export Cloudflare Sandbox aliases from your source-root `cloudflare.ts` module instead of relying on the removed `Sandbox`-suffix auto-wiring.

## 0.9.0 - 2026-06-02

### Breaking Changes

- **Move application routing imports out of `@flue/runtime/app`.** Import `flue`, `admin`, and `Fetchable` from `@flue/runtime/routing`. Import provider APIs and `observe` from `@flue/runtime`, and Workers AI binding types from `@flue/runtime/cloudflare`. Rename the `ProviderSettings` type to `ProviderConfiguration`.
- **Check your authored source directory.** Flue now selects exactly one source directory in priority order: `.flue/`, `src/`, then the project root. If your project already has a `src/` directory, move root-level agents and workflows into the selected source directory so Flue continues to discover them.
- **Cloudflare: Own Cloudflare Durable Object migrations in your project Wrangler config.** Flue still generates classes and bindings, but no longer appends migrations automatically. Before upgrading an existing deployment, copy its complete ordered `flue-class-*` migration history from the previously generated `.flue-vite.wrangler.jsonc` or built `wrangler.json` into the project-root Wrangler config. Keep deployed tags unchanged, and append a uniquely tagged `new_sqlite_classes` entry whenever you add an agent or workflow class.
- **Workflows: Retry interrupted Cloudflare workflows explicitly.** Flue no longer starts a replacement workflow run automatically after an interruption. The interrupted run is recorded as failed; invoke the workflow again when retrying is appropriate. Restart-link fields and their legacy OpenTelemetry attributes were removed.
- **Agents: Clear or migrate persisted beta session state before upgrading.** Session and dispatch records from earlier beta releases are rejected rather than resumed with the new record shape. This does not apply to Flue workflows.
- **Providers: Use provider IDs consistently.** Model values use `provider-id/model-id`. `registerProvider(providerId, ...)` no longer accepts a separate `provider` override, `configureProvider(providerId, ...)` uses the same ID, and binding-backed `cloudflare/...` models now report provider ID `cloudflare`. Prompt responses now expose `model: { provider, id }`.
- **SDK: Configure SDK mount paths through `baseUrl`.** Its pathname is now used for public HTTP, SSE, and WebSocket routes. Remove `websocketBasePath`; keep `adminBasePath` only for an independent admin mount.

### New Features

- **Load local environment values before configuration.** Flue application commands load project-root `.env` values automatically. Use `--env <path>` to select one alternate file; shell values still take precedence.
- **Restart `flue dev` after configuration changes.** Creating, editing, or deleting an auto-discovered `flue.config.*` file restarts the development session with freshly resolved settings. Explicit `--config <path>` files are watched too.
- **Forward authentication headers with `flue logs`.** Repeat `--header 'Name: value'` to send application-owned headers when inspecting workflow runs. Redirects are rejected so credentials stay on the selected server.
- **Inspect admitted workflow runs from WebSocket clients.** `WorkflowSocket.runId` resolves after admission, before the workflow result arrives.
- **Catch SDK HTTP failures with `FlueApiError`.** `@flue/sdk` now exports the error type with the HTTP status and parsed response body when available.
- **Forward Workers AI reasoning effort.** Binding-backed `cloudflare/...` models now pass reasoning effort to `env.AI.run(...)` for models that support it.

### Fixes & Other Changes

- MCP connections now follow paginated tool listings so all server tools are available.
- Workflow run streams now avoid duplicate events during replay-to-live handoff and validate reconnect event IDs more strictly.
- Session lifecycle requests for the same name are serialized to avoid deletion races.
- `observe()` subscribers now receive isolated event snapshots, and rejected async callbacks no longer interrupt runtime execution.
- Improved Cloudflare upgrade safety, local development diagnostics, and handling for unusual session names.
- Fixed cwd scoping for created agents using Node `local()` sandboxes.
- Pass at most one `--env` file. `flue build`, `flue dev`, `flue run`, and `flue connect` reject repeated `--env` flags. Combine values into one file or use shell environment overrides.
- `session.delete()` and `harness.sessions.delete()` now reject while the selected session has an active operation.
- Testing: Import `registerFauxProvider(...)`, `fauxAssistantMessage(...)`, `fauxText(...)`, and `fauxToolCall(...)` from `@earendil-works/pi-ai` instead of `@flue/runtime`.

## 0.8.1 - 2026-05-28

### New Features

- **OpenTelemetry tracing integration.** Added `@flue/opentelemetry` for tracing Flue model turns through OpenTelemetry-compatible observability tooling.

### Fixes & Other Changes

- Reduced routine runtime console logging and expanded the published documentation and website guidance.

## 0.8.0 - 2026-05-27

This is a large pre-1.0 release that establishes Flue's model for building persistent agents and finite workflows. Rather than cataloging every intermediate beta change, this entry highlights the final APIs and the most important upgrade work. For guides and API reference, see the [documentation](https://flueframework.com/docs/).

### New Features

- **Distinct agents and workflows.** Files in `agents/` now define persistent, addressable agent instances with `createAgent(...)`; files in `workflows/` define finite executions with `run(...)`. Agents maintain sessions across direct interactions and dispatched inputs, while workflows own persisted runs and results.
- **Message-driven and live application surfaces.** Agents support direct HTTP prompts, asynchronous `dispatch(...)`, and WebSocket conversations. Workflows support HTTP and WebSocket invocation, and `@flue/sdk` now includes typed clients for connecting to deployed Flue applications.
- **Composable agent capabilities.** `createAgent(...)`, `defineAgentProfile(...)`, `defineTool(...)`, and named subagents provide explicit reusable building blocks for model configuration, runtime resources, tools, skills, and delegation.
- **Packaged Agent Skills and Markdown imports.** Applications can import `SKILL.md` dependencies as validated `SkillReference` values, bundle their supporting files for Node or Cloudflare, and import attributed Markdown through the shared Vite build pipeline.
- **Observability and integrations.** Public model-turn telemetry enables tracing integrations such as the new Braintrust example. This release also adds a documentation app and examples for Chat SDK, Node WebSockets, Cloudflare WebSockets, and imported skills.

### Breaking Changes

- **Applications must adopt the agent/workflow split.** Move one-shot request/result modules from `agents/` to `workflows/`; long-lived agent modules now default-export `createAgent(...)`. Workflows create harnesses with `init(agent)` rather than inline `init({ ... })` configuration.
- **Routing and run semantics changed.** Public HTTP and WebSocket exposure is declared through `route` and `websocket` middleware exports. Runs, `/runs`, and `flue logs` now describe workflows only; direct or dispatched agent interactions correlate by instance, session, operation, and `dispatchId` instead of `runId`.
- **Roles and older agent definitions were replaced.** Migrate roles and `task({ role })` to named `defineAgentProfile(...)` subagents and `task({ agent })`; migrate reusable agent definitions to profiles and `ToolDef` imports to `ToolDefinition`.
- **Build and Cloudflare configuration changed.** Node and Cloudflare builds now use a shared Vite graph; Cloudflare development follows `.dev.vars` / `.env` and `CLOUDFLARE_ENV` conventions. Cloudflare workflows now receive per-workflow Durable Object bindings, so review generated Wrangler configuration when upgrading.
- **Cloudflare Shell is connector-owned.** Install it with `flue add @cloudflare/shell` and import its workspace sandbox helpers from the generated connector rather than `@flue/runtime/cloudflare`.

### Fixes & Other Changes

- Improved durability and retry handling for Cloudflare workflow admission and interrupted direct agent prompts, preserved authored Cloudflare environment configuration during Vite builds, and reduced Workers AI streaming parse overhead.
- Fixed model-invoked subagent task execution and expanded migrated examples and documentation for the new application model.

## 0.7.1 - 2026-05-25

### Fixes & Other Changes

- **Cloudflare agent route forwarding preserves the request body.** Flue now forwards a cloned request into Cloudflare agent routing, preventing request body consumption from making the original request unreadable after routing.

## 0.7.0 - 2026-05-15

### New Features

- **Cloudflare shell sandbox.** Added `getShellSandbox({ workspace, loader })`, `getDefaultWorkspace()`, and `hydrateFromBucket()` from `@flue/runtime/cloudflare`. The new sandbox wires `@cloudflare/shell` Workspaces into Flue through a codemode `code` tool backed by a Worker Loader binding. Agents use `state.*` inside the `code` tool instead of bash/read/write/grep/glob. Use `@cloudflare/shell` directly for primitives like `Workspace`, `WorkspaceFileSystem`, and `createGit`.

### Breaking Changes

- **`getVirtualSandbox()` now throws with a migration message.** The previous API described R2 as if it were mounted directly as the harness filesystem, but `@cloudflare/shell` Workspaces are SQLite-indexed filesystems with optional R2 blob spillover; raw bucket keys uploaded outside Workspace were invisible. Migrate bucket-backed agents to `getShellSandbox({ workspace, loader })` plus `hydrateFromBucket(workspace, env.BUCKET)` before `init()`. If you used zero-arg `getVirtualSandbox()`, remove it and omit `sandbox` from `init()` to use Flue's default in-memory sandbox.

## 0.6.2 - 2026-05-14

### Fixes & Other Changes

- **`init({ cwd })` with a relative path now resolves against the sandbox cwd.** Previously, `init({ cwd: 'relative/path' })` was treated as if absolute against the sandbox root (`'relative/path'` → `/relative/path`), so agents ran in the wrong directory — potentially discovering the wrong `AGENTS.md`, skills, or pointing shell/file operations at unintended paths. Relative `cwd` values now resolve against the parent `SessionEnv`'s `cwd`, matching the pattern already used for task sessions. Absolute paths are unchanged. Fixes #152.

- **`flue --config <path>` resolves against the caller's cwd, not `--root`.** The explicit `--config` flag was being resolved against `searchFrom` (effectively `--root`), contradicting the CLI help text and the config-module doc comment, and diverging from Vite/Astro behavior. Explicit `--config` paths now resolve against `process.cwd()`. Auto-discovery (no `--config` flag) still scans `searchFrom`, so `--root` continues to influence where the config is looked up when one wasn't named explicitly. Fixes #152.

- **`isBashLike` duck-check no longer accepts `fs: null`.** Because `typeof null === 'object'`, an object like `{ exec, getCwd, fs: null }` slipped past `assertBashLike` / `isBashLike` and crashed later inside `createBashSessionEnv` on the first `fs.readFile(...)` call instead of failing with the clear `"BashFactory must return a Bash-like object"` validation error. The check now rejects `fs: null` explicitly, and the predicate is shared between `sandbox.ts` and `client.ts` so the two copies can't drift. Fixes #149.

## 0.6.1 - 2026-05-13

### Fixes & Other Changes

- **Runtime dependencies now use the maintained `@earendil-works/*` package scope.** Replaced deprecated `@mariozechner/pi-ai` and `@mariozechner/pi-agent-core` dependencies and imports with `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core`, and updated the website model registry endpoint to read from the new package scope. Fixes #143.

## 0.6.0 - 2026-05-13

### New Features

- **Compaction tuning on `init({ compaction })` and on-demand `session.compact()`.** Compaction (the mechanism that summarizes older messages when context approaches the window limit) is now configurable from agent code. `init({ compaction: { reserveTokens, keepRecentTokens, model } })` lets agents shape the headroom buffer, the verbatim tail size, and the summarization model. `init({ compaction: false })` disables threshold compaction entirely (overflow recovery still runs). `session.compact()` triggers compaction on demand for Claude-Code-style `/compact` UX — surfaces in the event stream as `compaction_start` with `reason: 'manual'` and as `operation_start` with `operationKind: 'compact'`. Throws if another operation (`prompt`/`skill`/`task`/`shell`) is in flight on the session. Fixes #135, #136.

  ```ts
  // Smaller models with tighter windows
  init({
    model: 'cloudflare/@cf/google/gemma-7b-it',
    compaction: { reserveTokens: 1024, keepRecentTokens: 2048 },
  });

  // Cheap summarizer on an expensive session model
  init({
    model: 'anthropic/claude-opus-4-5',
    compaction: { model: 'anthropic/claude-haiku-4-5' },
  });

  // Manual compact (e.g. wired to a slash command)
  await session.compact();
  ```

- **`local()` sandbox factory for host-bound agents on Node.** A new factory exported from `@flue/runtime/node`. `init({ sandbox: local() })` builds a `SessionEnv` that binds directly to the host: `exec` runs through the user's shell, file methods hit the real filesystem, and `cwd` defaults to `process.cwd()`. Env exposure is opt-in by design — only a small allowlist of shell essentials (`PATH`, `HOME`, `USER`, `LOGNAME`, `HOSTNAME`, `SHELL`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TERM`, `TMPDIR`, `TMP`, `TEMP`) is inherited from `process.env`. Anything else, including API keys and tokens, must be passed explicitly via the `env` option, which keeps host secrets out of the agent's `bash` tool by default. Set a key to `undefined` to drop a default; pass `env: { ...process.env }` to opt into the full host env.

  ```ts
  import { local } from '@flue/runtime/node';

  init({
    sandbox: local({
      env: { GH_TOKEN: process.env.GH_TOKEN },
    }),
  });
  ```

- **Public OpenAPI spec for Flue's built-in routes.** `GET /openapi.json` now serves an OpenAPI 3.1 document for `POST /agents/<name>/<id>` and `GET /runs/<runId>{,/events,/stream}`. The spec is generated from Valibot schemas via `hono-openapi`, includes Flue's canonical error envelope, documents SSE routes with `x-flue-streaming: true`, and marks agent invocation payloads as user-defined.

- **Read-only admin API sub-app.** `admin()` is now exported from `@flue/runtime/app` and can be mounted by user apps with their own auth middleware, e.g. `app.use('/admin/*', myAuthMiddleware); app.route('/admin', admin())`. It serves `GET /openapi.json`, `GET /agents`, `GET /agents/<name>/instances`, `GET /agents/<name>/instances/<id>/runs`, `GET /runs`, and `GET /runs/<runId>` relative to the mount point. Flue ships no auth opinions; middleware order in the user's Hono app controls access.

- **SDK scaffold for public and admin APIs.** The `@flue/sdk` workspace package now contains a private, hand-written typed client scaffold for deployed Flue apps. It covers agent invocation modes, run lookup/events/streams, and read-only admin routes. The runtime still serves OpenAPI specs, but SDK code generation is deferred until a later pass can wire real spec snapshots and generated request methods end-to-end.

### Breaking Changes

- **`sandbox` magic strings removed.** `init({ sandbox })` no longer accepts the literal strings `'empty'` or `'local'`. The TypeScript union excludes both, and the runtime throws with a migration message for JS callers / `any`-typed inputs.
  - For the default in-memory sandbox, omit the `sandbox` option entirely or pass `false`.
  - For host-bound agents on Node, use the `local()` factory from `@flue/runtime/node`. It also lets you opt host env vars into the sandbox via `local({ env: { ... } })`.

  ```diff
  - init({ sandbox: 'empty', model: 'anthropic/claude-sonnet-4-6' });
  + init({ model: 'anthropic/claude-sonnet-4-6' });

  - init({ sandbox: 'local', model: 'anthropic/claude-sonnet-4-6' });
  + import { local } from '@flue/runtime/node';
  + init({ sandbox: local({ env: { GH_TOKEN: process.env.GH_TOKEN } }), model: 'anthropic/claude-sonnet-4-6' });
  ```

- **Malformed run-event query parameters now return structured 400 errors.** `GET /runs/<runId>/events` validates query params before reading run history. `limit` must be an integer in `[1, 1000]`; `after` must be a non-negative integer; `types` must be a comma-separated list of known Flue event type names. Previously malformed `limit` / `after` values were silently defaulted or ignored.

- **Run-lookup HTTP routes are now identified by `runId` alone.** The previous `GET /agents/<name>/<id>/runs/<runId>{,/events,/stream}` route family is removed and replaced with `GET /runs/<runId>{,/events,/stream}`. The new routes work end-to-end on both Node and Cloudflare for any run that exists anywhere in the deployment — the server resolves the owning `(agentName, instanceId)` via a new internal run registry, so callers no longer need to know which agent or instance ran a given run id. External consumers hitting the old paths will get a 404; update to the bare form. The `POST /agents/<name>/<id>` invocation route is unchanged.

  ```diff
  - curl http://localhost:3583/agents/hello/inst-1/runs/run_01H...
  + curl http://localhost:3583/runs/run_01H...
  ```

- **`flue logs` now takes only the run id.** The CLI signature simplifies from `flue logs <agent> <id> <runId>` to `flue logs <runId>`, matching the new route shape. The `<agent>` and `<id>` positional arguments are removed.

  ```diff
  - flue logs hello inst-1 run_01H...
  + flue logs run_01H...
  ```

- **Cloudflare deployments gain a new `FlueRegistry` Durable Object class.** Auto-injected into the generated `dist/wrangler.jsonc` as a SQLite-backed DO binding (`FLUE_REGISTRY`) and a migration entry (`flue-class-FlueRegistry`). New deployments include it in their initial migration; existing deployments upgrading get a single appended migration entry. No user action required — the build's wrangler-merge owns the injection.

- **`@flue/sdk` has been renamed to `@flue/runtime`.** The runtime library that user agent code and the generated server depend on is now published as `@flue/runtime`. User-facing agent, connector, MCP, and sandbox helper APIs now import from the root `@flue/runtime` entry; the old `@flue/sdk/client` and `@flue/sdk/sandbox` subpaths are folded into root. Platform/internal subpaths remain (`@flue/runtime/app`, `@flue/runtime/cloudflare`, `@flue/runtime/node`, `@flue/runtime/internal`). To migrate, replace user-code `@flue/sdk` imports with `@flue/runtime`. Generated `dist/` artifacts must be rebuilt — the new build emits `@flue/runtime/*` imports in `server.mjs` / `_entry.ts`.

  The transitional `@flue/runtime/client` and `@flue/runtime/sandbox` subpaths still resolve for now, but immediately throw with migration guidance. They will be removed in a later release.

  ```diff
  - import type { FlueContext } from '@flue/sdk/client';
  + import type { FlueContext } from '@flue/runtime';
  ```

- **Build tooling (`build`, `dev`, `parseEnvFiles`, `resolveEnvFiles`, `resolveSourceRoot`, the build plugins, env-file helpers) has moved from `@flue/sdk` to `@flue/cli`.** `@flue/runtime` is now a pure runtime library with no `esbuild` / `typescript` / `wrangler` baggage. The `wrangler` peer dependency moved with it and is now on `@flue/cli`. If you were driving the build programmatically via `import { build } from '@flue/sdk'`, update to import from `@flue/cli` (currently via internal paths; a stable public API will land separately).

- **`flue.config.ts` now imports `defineConfig` from `@flue/cli/config`.** Update existing configs:

  ```diff
  - import { defineConfig } from '@flue/sdk/config';
  + import { defineConfig } from '@flue/cli/config';
  ```

  This sets up the eventual collapse to `import { defineConfig } from 'flue/config'` (matching Astro/Vite). `flue init` now scaffolds the new import. The `@flue/sdk/config` subpath no longer exists.

- **The `@flue/sdk` package is now a migration placeholder.** It keeps publishing with the old export map (`.`, `./app`, `./client`, `./sandbox`, `./internal`, `./cloudflare`, `./node`, `./config`) but has no runtime dependencies and every import throws with migration guidance. This prevents old installs from silently staying on an obsolete package while reserving the name for a future client-side SDK for talking to deployed Flue applications (send agent interactions, invoke or inspect workflow runs, stream events, etc.).

### Fixes & Other Changes

- **Structured output options use `result` again.** The `schema` option on `prompt()` / `skill()` / `task()` made it unclear whether the schema described input or output, especially next to `skill({ args })`. Use `result: <schema>` for structured output going forward. The `schema` option remains accepted at runtime for backwards compatibility, but is deprecated in TypeScript and will be removed in a future release. Structured calls still return `{ data, usage, model }`; the response field alias `{ result }` remains deprecated in favor of `{ data }`.

- **Compaction defaults are now model-aware.** Previously every session used flat `reserveTokens: 16384` and `keepRecentTokens: 20000`, which were calibrated for Sonnet-class 200k windows but broke on small-window models (Gemma, Llama-3.1-8B at 8–16k windows): the reserve exceeded the window, so threshold compaction misfired on every turn, and `keepRecentTokens` exceeded the window entirely so `prepareCompaction` could never find a valid cut point. Defaults are now derived from the model's metadata: `reserveTokens = min(20_000, model.maxTokens)` capped further when it would exceed half the contextWindow, and `keepRecentTokens = 8000` (matching the convention used by OpenCode and similar agents — recent-context fidelity doesn't scale with window size). Effect on existing Sonnet/Kimi-class sessions: marginally different trigger points and a smaller verbatim tail (8k vs 20k). Effect on small-window sessions: compaction actually works.

- **`cloudflare/<model>` resolutions now carry real `contextWindow`, `maxTokens`, `cost`, `reasoning`, and `input` metadata.** Previously the binding branch of `buildModelFromRegistration` synthesized a model from scratch with `contextWindow: 0`, which made `shouldCompact` evaluate `contextTokens > 0 - reserveTokens` as true on every turn after the first — spamming `[flue:compaction] Threshold reached — window 0` and running no-op compaction prep on every turn. Resolution now hydrates from pi-ai's `cloudflare-workers-ai` catalog when the model id is known. Uncatalogued ids (embeddings, image-gen, anything outside pi-ai's chat-completion subset of Workers AI) fall back to zero metadata, and `shouldCompact` now treats `contextWindow <= 0` as unknown and skips the threshold check — overflow recovery still runs. Fixes #132.

- **`registerProvider(...)` now accepts `contextWindow`, `maxTokens`, and per-model overrides for HTTP providers.** Registered HTTP providers (litellm, openrouter, vLLM, custom OpenAI-compatible proxies, etc.) had no way to declare model metadata, so resolved models hardcoded `contextWindow: 0` and `maxTokens: 0` — same bug class as #132 on the binding side. Now the registration accepts provider-level defaults (`contextWindow`, `maxTokens`) and a `models: Record<string, { contextWindow?, maxTokens? }>` map for per-model overrides. Per-model overrides win over provider-level defaults; unset stays `0`, which `shouldCompact` treats as unknown.

  ```ts
  registerProvider('litellm', {
    api: 'openai-completions',
    baseUrl: 'http://localhost:4000/v1',
    contextWindow: 128000,
    maxTokens: 16000,
    models: {
      'gpt-4o-mini': { contextWindow: 128000, maxTokens: 16384 },
    },
  });
  ```

## 0.5.3

### New Features

- **`observe(...)` exported from `@flue/sdk/app` for isolate-global subscriptions to the Flue event stream.** Cross-cutting integrations — error reporting, log forwarding, metrics — can now tap every Flue event in the current isolate from a single module-scoped call, without per-agent or per-context wiring. The subscriber receives the fully decorated `FlueEvent` (with `runId`, `eventIndex`, `timestamp`, and tree-correlation fields) and the originating `FlueContext`. On the Cloudflare target each Durable Object is its own V8 isolate, so `app.ts` (and thus the `observe` registration) is evaluated per-DO — each isolate captures its own events independently, which is the intended shape. See `examples/sentry/` for a fully documented Sentry error-reporting integration built on top of this hook.

  ```ts
  // app.ts
  import { flue, observe } from '@flue/sdk/app';
  import * as Sentry from '@sentry/node';

  Sentry.init({ dsn: process.env.SENTRY_DSN });

  observe((event, ctx) => {
    if (event.type === 'run_end' && event.isError) {
      Sentry.captureException(event.error);
    }
  });
  ```

## 0.5.2

### New Features

- **Cloudflare AI Gateway is now enabled by default on the Cloudflare target.** Every `cloudflare/...` model call passes `gateway: { id: 'default' }` to `env.AI.run(...)`, which the Workers AI binding spins up on demand for the account. No setup required — you get caching, logs, and budget controls in the Cloudflare dashboard out of the box. Existing zero-config agents pick this up automatically on rebuild.
- **Customize or opt out of the AI Gateway from `app.ts`.** Re-register the `cloudflare` prefix with a `gateway` field to target a named gateway and tune its options (`id`, `cacheTtl`, `cacheKey`, `skipCache`, `metadata`, `collectLog`, `eventId`, `requestTimeoutMs`). Pass `gateway: false` to disable the gateway entirely. User registrations always win over the auto-registered default.

  ```ts
  // app.ts
  import { registerProvider } from '@flue/sdk/app';
  import { env } from 'cloudflare:workers';

  registerProvider('cloudflare', {
    api: 'cloudflare-ai-binding',
    binding: env.AI,
    gateway: { id: 'my-gateway', cacheTtl: 3360 },
  });
  ```

  See https://developers.cloudflare.com/ai-gateway/integrations/worker-binding-methods/ for the full options reference.

## 0.5.1

### Fixes & Other Changes

- **Sessions now forward a stable affinity key to pi-ai as `sessionId`.** Derived from the `(instanceId, harnessName, sessionName)` triple as `<instanceId>::<harnessName>::<sessionName>`, this key is forwarded by pi-ai to providers that support session-aware prompt caching and routing (Anthropic, OpenAI Responses, OpenAI Codex, Workers AI via `x-session-affinity`, and others). Stable across runs of the same triple, distinct across different ones. Child task sessions get their own key automatically because their session name is `task:<parent>:<taskId>`.

## 0.5.0

### Breaking Changes

- **`FlueAgent` is now `FlueHarness`.** The value returned from `init()` is a harness: a configured handle for model defaults, tools, sandbox, filesystem, and sessions. Rename imports/usages from `FlueAgent` to `FlueHarness`, and prefer `const harness = await init(...)` in agent files.
- **Harnesses and sessions are named, not id'd.** `init({ id })` is now `init({ name })`, defaulting to `"default"`. The returned harness exposes `.name` instead of `.id`. `harness.session(id?)`, `harness.sessions.get/create/delete(id?)`, and `FlueSession.id` are now name-based APIs (`name?`, `.name`).
- **Session storage keys now include the agent instance id, harness name, and session name.** Existing persisted sessions under the old two-part key shape are not migrated. Cloudflare Durable Object session history from earlier builds will not be read by this release.
- **Webhook responses return `runId` instead of `requestId`.** Every HTTP invocation now gets a generated `run_<ulid>` exposed to handlers as `ctx.runId`. Webhook mode returns `{ status: 'accepted', runId }`.
- **The event vocabulary changed for run observability.** `tool_end` is now `tool_call`, `operation_end` is now `operation`, and session correlation fields use `harness`, `session`, and `parentSession` instead of the previous id-oriented names. Consumers of the raw `FlueEvent` stream should update event-type checks and field names.
- **SSE `event: result` was removed.** Terminal result/error state is now delivered by the wide `run_end` event. Sync responses still return `{ result, _meta: { runId } }`.

### New Features

- **Run history and durable event logs.** Every invocation is recorded as a run with `run_start` / `run_end` lifecycle events and a monotonic `eventIndex`. Cloudflare persists run history in the Agent Durable Object SQLite storage; Node keeps an in-memory ring buffer of recent completed runs.
- **Run-scoped HTTP endpoints.** New read-only endpoints expose a known run: `GET /agents/<name>/<id>/runs/<runId>`, `GET /agents/<name>/<id>/runs/<runId>/events`, and `GET /agents/<name>/<id>/runs/<runId>/stream`. There is intentionally no list-runs endpoint yet; broader run discovery remains admin-API territory.
- **Reconnectable live run streams.** `/runs/<runId>/stream` replays durable history and then tails active runs. It honors standard `Last-Event-ID` resume semantics and closes when `run_end` is observed.
- **`flue logs` command.** `flue logs <agent> <id> <runId>` replays or tails a known run from a running Flue dev server. It supports `--follow` / `--no-follow`, `--since`, `--types`, `--limit`, and `--format pretty|json|ndjson`.
- **Structured handler logs.** Handlers can call `ctx.log.info(...)`, `ctx.log.warn(...)`, and `ctx.log.error(...)` to emit structured `log` events into the run event stream and persisted history.
- **`flue run` surfaces run ids.** One-shot runs now print the generated run id to stderr and include `_meta.runId` in sync responses, making it easier to inspect the same run with `flue logs`.

### Fixes & Other Changes

- **Run lifecycle ordering is durable-before-live.** Terminal `run_end` events are appended before live subscribers are notified and before the run is marked terminal, avoiding missed terminal events for clients connecting near completion.
- **Live event fan-out is ordered per run.** Durable writes are serialized before publishing each non-terminal event to live subscribers.
- **SSE streams now use a shared 15s heartbeat.** Both direct agent SSE responses and run-history streams emit heartbeats to avoid idle proxy/client timeouts.
- **Cloudflare run-route parsing is positional.** An agent instance id of `"runs"` no longer collides with the `/runs` route marker.
- **Generated docs and examples were updated for the harness terminology and new run observability APIs.**

## 0.4.1

### Fixes & Other Changes

- **`session.shell()` now redacts `env` values in transcript history.** When you pass per-call environment variables to `session.shell(cmd, { env })`, the keys still appear in the recorded tool-call arguments — so the model can reason about _which_ variables were set on a later turn — but the values are replaced with `<redacted>`. The real values are still passed to `env.exec()`, so the command itself runs with the actual environment. This prevents API keys and other secrets from leaking into session storage.

## 0.4.0

Big release! We are working hard to stabilize our APIs and add any missing and essential features to Flue that you need. There are some breaking changes to be aware of, when upgrading from `v0.3` to `v0.4`. Read through the list below to understand what's new and what's changed. Or, point your coding agent to this changelog URL for a more automated upgrade experience).

### Breaking Changes

- **New return type for `prompt()` / `skill()` / `task()` / `shell()`.** Two changes folded into one new shape:
  1. They now return a `CallHandle<T>` instead of a `Promise<T>`. `await` works exactly as before. The handle is a `PromiseLike` with `.signal: AbortSignal` and `.abort(reason?)` for synchronous cancellation, replacing the removed `PromptOptions.timeout` / `SkillOptions.timeout` / `ShellOptions.timeout` fields. Code that uses these as plain Promises without `await` (e.g. raw `.then()` / `.catch()` chains) may need adjustment.

  ```ts
  // Cancel via an AbortSignal on the options bag
  const result = await session.prompt('…', { signal: AbortSignal.timeout(5000) });

  // Or abort the handle directly
  const handle = session.prompt('…');
  setTimeout(() => handle.abort('user cancelled'), 5000);
  ```

  2. The awaited value is now `{ text | data, usage, model }` instead of a bare string or schema value. Schema-typed calls return `PromptResultResponse<T>`; non-schema calls return `PromptResponse` with the new `usage` and `model` fields. To migrate, read `response.text` or `response.data`:

  ```ts
  // Before
  const text = await session.prompt('…');
  const user = await session.prompt('…', { result: UserSchema });

  // After
  const { text } = await session.prompt('…');
  const { data: user } = await session.prompt('…', { result: UserSchema });
  ```

  Structured results use the `result` option and return validated data on `response.data`.

  Schema results are now extracted via injected `finish` / `give_up` model-facing tools instead of `---RESULT_START---` / `---RESULT_END---` text markers. The unused `ResultExtractionError` class is removed; a new `ResultUnavailableError` is thrown when the model invokes `give_up`.

- **`commands` and `defineCommand` are removed.** The original idea — register first-party CLI tools the agent could shell out to — only worked under just-bash and saw little real use. The same surface is better expressed today by passing `env` to scope what a connector sees, or by choosing a sandbox connector that gives you the isolation you want. just-bash itself still supports custom commands — you just register them on your bash instance directly instead of through Flue's helper. Removed: the `commands?:` option on `init()` / `prompt()` / `skill()` / `task()` / `shell()`; the `Command`, `CommandDef`, `CommandOptions`, `CommandExecutor`, `CommandExecutorResult` types; the `defineCommand` export from `@flue/sdk/node` and `@flue/sdk/cloudflare`; the `command_start` / `command_end` `FlueEvent` variants; and the `BashLike.registerCommand` / `SessionEnv.scope` connector hooks.

- **Default `thinkingLevel` changed from `'off'` to `'medium'`.** Reasoning-capable models (e.g. gpt-5, claude-opus-4-7) will now reason by default on every `prompt()` / `skill()` / `task()` call. Non-reasoning models are unaffected (clamped to `'off'` per the model's `thinkingLevelMap`). To restore the old behavior, set `thinkingLevel: 'off'` explicitly on `init()`, your role frontmatter, or the call options.

- **`sandbox: 'local'` now runs locally.** Originally, `'local'` was a half-isolated layer — a `just-bash` subprocess with a `ReadWriteFs` / `MountableFs` overlay mounting `process.cwd()` at `/workspace`. That made sense when every Flue agent ran on a developer laptop, but increasingly people are deploying the agent itself _inside_ a real sandbox (a container, a microVM, a Cloudflare Sandbox), where wrapping the host in a second virtual filesystem is pure overhead — and actively confusing, because paths get remapped twice. `sandbox: 'local'` now binds directly to the host: `exec` runs through the user's shell with full `process.env`, file methods hit the real filesystem, default `cwd` is `process.cwd()`, and there are no path remappings or command restrictions. Agents that hard-coded `/workspace` paths must migrate to real host paths. If you want isolation on a developer laptop, reach for a real sandbox connector (Daytona, E2B, Mirage, etc.).

- **`commands` / `defineCommand` removed.** The `commands` API let you register user CLIs (`gh`, `npm`, etc.) into a sandbox-scoped `$PATH`, isolating secrets from the model. In practice it only ever worked when the sandbox was a `BashFactory` (the default in-memory sandbox or `getVirtualSandbox` on Cloudflare), and threw a runtime error on `'local'`, every remote connector (Daytona, E2B, Mirage, etc.), and Cloudflare Containers — so the documented "CI agent with `defineCommand('gh', { env: { GH_TOKEN } })`" pattern has been broken for most users since `'local'` was rebuilt. We're collapsing the API:
  - With the new `'local'` sandbox, the host shell is exposed directly. The agent's `bash` tool can run `gh issue view`, `npm test`, etc. with whatever's on `$PATH` and whatever env you launched flue with. The runner / container / VM is the isolation boundary.
  - For non-`'local'` sandboxes, install the binaries inside the sandbox image, or wrap the operation as a custom tool with `init({ tools: [...] })`. Tools have a structured parameter schema, are visible to the model directly, and recover the "secrets stay on the host" property — the tool reads `process.env`, the agent only sees the tool's params and result.

  Removed: `Command`, `CommandDef`, `CommandOptions`, `CommandExecutor`, `CommandExecutorResult` types; `defineCommand` from `@flue/sdk/node` and `@flue/sdk/cloudflare`; `commands?:` field on `init()`, `prompt()`, `skill()`, `task()`, `shell()`; `BashLike.registerCommand?`, `SessionEnv.scope?`; the dead `command_start` / `command_end` `FlueEvent` variants.

- **`init({ providers: { … } })` has moved.** Provider configuration moved to the new `app.ts` runtime registration model (see below). Migrate by creating an `app.ts` at your project root and calling `configureProvider()` (to patch a built-in catalog provider's `baseUrl` / `apiKey` / `headers` / `storeResponses`) or `registerProvider()` (to register a brand-new URL-prefix provider). Both are exported from `@flue/sdk/app`. The `ProvidersConfig` type and `providers` field are removed from `AgentInit` and `AgentConfig`.

- **`FlueAgent.destroy()` and `SessionEnv.cleanup()` are removed.** Flue no longer manages sandbox lifetime — sandboxes are user-owned. Connectors that previously took a `cleanup` option (Boxd, Daytona, E2B, Exedev, islo, Modal, Vercel) no longer accept it; some lose their options argument entirely (e.g. `daytona(sandbox)` instead of `daytona(sandbox, { cleanup })`). If you were relying on automatic teardown, destroy your sandbox explicitly when your handler is done.

- **CLI `--workspace` flag renamed to `--root`** across `flue dev` / `flue run` / `flue build`. The corresponding programmatic options also moved: `BuildOptions.workspaceDir` → `BuildOptions.root`, `BuildContext.workspaceDir` → `BuildContext.root`. The `flue.config.ts` key is `root`, not `workspace`.

- **`outputDir` renamed to `output`** across `BuildOptions`, `BuildContext`, and `DevOptions`. Build plugin authors reading `ctx.outputDir` must update to `ctx.output`. The CLI flag remains `--output`. The default is `<root>/dist`, and `--output` is now the literal output directory (previously it was a parent directory into which `dist/` was written). `BuildOptions.output` is now optional.

- **Built-in `/health` and `/agents` HTTP endpoints removed.** Projects that need them must author the routes in `app.ts`. `flue dev` and `flue run` no longer probe `/health`; `flue run` retries SSE POST on `ECONNREFUSED` for ~5s instead.

- **`Skill.instructions` field removed from the public type.** Skill bodies are no longer cached in memory — at call time the model reads `SKILL.md` from disk via its filesystem tools. This means relative references inside a skill resolve correctly, and edits are picked up mid-session without re-init. If you were reading `skill.instructions` from the SDK types, read the file from disk yourself.

- **Sandbox connector contract: `SandboxApi.exec` is now timeout-primary, signal-optional.** Connectors are expected to forward `timeout` to their provider's native timeout option (E2B `timeoutMs`, Daytona `timeout`, etc.); signal-aware SDKs may additionally forward `signal` for true mid-flight cancellation. `BashLike.exec` options gained `signal?: AbortSignal`. If you maintain a sandbox connector, see [Sandbox Connector API](https://flueframework.com/docs/api/sandbox-api/) for the dual contract.

- **Long-running agents on Node no longer time out at ~300s.** The generated Node server now sets `requestTimeout: 0` on the underlying `http.Server` and emits a 25s SSE heartbeat, which keeps undici's `bodyTimeout` and reverse-proxy idle timers satisfied. Multi-minute `bash` calls and other long handlers that emit no Flue-level events for >300s no longer abort with `[flue] Agent error: terminated`.

### New Features

- **`flue.config.ts` project config.** A `flue.config.{ts,mts,mjs,js,cjs,cts}` file at the project root is auto-discovered and can set `target` (`'node' | 'cloudflare'`), `root`, and `output`. CLI flags still win per-field. Authored in TypeScript via Node's native type-stripping (no bundling). New `--config <path>` flag on `flue dev` / `flue run` / `flue build`. New `@flue/sdk/config` subpath export with `defineConfig`, `resolveConfig`, `resolveConfigPath`, `UserFlueConfig`, `FlueConfig`, `ResolveConfigOptions`, `ResolvedConfigResult`.

  ```ts
  // flue.config.ts
  import { defineConfig } from '@flue/sdk/config';

  export default defineConfig({
    target: 'cloudflare',
  });
  ```

- **`flue init` command** scaffolds a starter `flue.config.ts` in the target directory. Flags: `--target <node|cloudflare>` (required), `--root <path>`, `--force` (overwrite existing).

- **`app.ts` runtime entry point.** A new optional `app.ts` (also `.mts` / `.js` / `.mjs`) at the source root lets you take over the request pipeline with custom Hono middleware, routes, auth, etc. Mount Flue's agent handler via `app.route('/', flue())`. New `@flue/sdk/app` subpath export ships:
  - `flue()` — Hono sub-app exposing `/agents/:name/:id`.
  - `Fetchable` — type for the user app's default export.
  - `registerProvider(name, def)` — register a new URL-prefix model provider at runtime, with platform `env` in scope. Supports HTTP and Cloudflare AI binding registrations (`HttpProviderRegistration`, `CloudflareAIBindingRegistration`, `CloudflareAIBinding`).
  - `registerApiProvider` — re-exported from pi-ai for entirely new wire protocols.
  - `configureProvider(slug, settings)` — patch `baseUrl` / `apiKey` / `headers` / `storeResponses` on an existing pi-ai catalog provider or previously registered prefix.

- **`.flue/`-as-source layout.** When `<root>/.flue/` exists, source files (`agents/`, `roles/`, optional `app.ts`) are read from there; otherwise from `<root>/` directly. `.flue/` wins unconditionally if present.

- **AbortSignal cancellation across `prompt()` / `skill()` / `task()` / `shell()`.** Pass `signal: AbortSignal` (e.g. `AbortSignal.timeout(5000)`) on the options bag, or use the new `CallHandle.abort(reason?)` method on the returned handle. Aborts reject with a standard `DOMException` named `AbortError` whose `cause` is the signal's reason. Aborting a `prompt()` also tears down in-flight `bash` tool commands, not just the model loop. `SessionEnv.exec()` also accepts `signal?` alongside `timeout?`.

- **Per-call reasoning effort.** New `thinkingLevel?: ThinkingLevel` on `AgentInit`, `Role` (also via role frontmatter `thinkingLevel:`), `PromptOptions`, `SkillOptions`, `TaskOptions`, and `AgentConfig`. Precedence: per-call > role > agent. Tasks inherit the parent's resolved level. Per-call `'off'` is rejected (init/role/agent-level only). Unknown values in role frontmatter throw at build time. `ThinkingLevel` re-exported from `@flue/sdk` and `@flue/sdk/client`. A single deployment can now serve a cheap classifier at `'low'` and a careful auditor at `'high'` from the same model entry.

- **Images on `prompt()` / `skill()` / `task()`.** New `images?: PromptImage[]` option on all three (and the initial turn of `task()`). `PromptImage` is the shape `{ type: 'image', data: base64, mimeType }`, re-exported from pi-ai. Requires a vision-capable model. For schema-result calls, images are attached on the first attempt only; retries are text-only.

- **Token + cost usage on every response.** `PromptResponse` (and the new `PromptResultResponse<T>`) now include `usage: PromptUsage` and `model: PromptModel`. `PromptUsage` aggregates across every LLM call dispatched by a single invocation — assistant turns, schema-result retries, the 1–2 compaction summarization calls, and the post-compaction overflow retry. Fields: `input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, plus a `cost` breakdown (`input`, `output`, `cacheRead`, `cacheWrite`, `total`). `PromptModel.id` reflects the model Flue selected via call > role > agent precedence.

- **Thinking events on the SSE stream.** Three new `FlueEvent` variants: `thinking_start`, `thinking_delta` (with `delta: string`), and `thinking_end` (with `content: string`). `flue run` renders them as dimmed lines under a `thinking:start` marker.

- **`fs` surface on `FlueAgent` and `FlueSession`.** Out-of-band sandbox filesystem access that doesn't appear in the conversation transcript — useful for staging inputs and reading back outputs around a `prompt()` call. Methods: `readFile`, `readFileBuffer`, `writeFile` (string or `Uint8Array`), `stat`, `readdir`, `exists`, `mkdir({ recursive? })`, `rm({ recursive?, force? })`. Paths resolve relative to the agent's `cwd`.

- **`ctx.req: Request | undefined` on `FlueContext`.** Standard Fetch `Request` for the current invocation — read headers (`req.headers.get('authorization')`), method, URL, and the raw body via `req.text()` / `req.json()` / `req.arrayBuffer()` / `req.formData()`. Body is preserved for handlers (Flue's internal JSON parser consumes a clone), so HMAC signature verification over raw bytes works directly without `req.clone()`. Undefined when an agent is invoked outside an HTTP context.

- **Cloudflare Workers AI binding provider.** Models prefixed `cloudflare/<model-id>` route through `env.AI.run()` on the Cloudflare target with no API tokens — the only setup is `"ai": { "binding": "AI" }` in `wrangler.jsonc`. Works across role models, sub-tasks, and compaction. Hard error on `--target node` pointing users at pi-ai's URL-based providers.

- **`ProviderConfiguration.storeResponses?: boolean`** opt-in. When enabled, sets `store: true` on outgoing requests for `openai-responses` and `azure-openai-responses`, enabling multi-turn against reasoning models when `thinkingLevel: 'off'` is explicitly set. (Codex Responses intentionally excluded — it rejects `store: true`.)

- **`session.shell()` is now a first-class transcript citizen.** It emits the same `tool_start` / `tool_end` events as an LLM-issued `bash` call (shared `toolCallId`, `toolName: 'bash'`) and appends a user / assistant tool-use / toolResult triple to history. Per-call `cwd` and `env` overrides are preserved in the synthetic tool-call `arguments` so they remain visible to the model on subsequent turns. Aborted commands now produce a `toolResult` with `isError: true` and the error message as text (previously dropped silently).

- **Skills are now read from disk on demand.** `session.skill()` references the skill by name and the system prompt's "Available Skills" registry tells the model where to find it (`.agents/skills/<name>/SKILL.md`). Relative references inside a skill (sibling markdown files, scripts) now resolve from where they live, and edits to `SKILL.md` are picked up mid-session without re-init. Path-based references produce a distinct prompt naming the file path explicitly.

- **`createLocalSessionEnv()` helper** exported from `@flue/sdk/node`. A pure-Node `SessionEnv` backed directly by `node:fs/promises` and `node:child_process`. Configurable `cwd` via `LocalSessionEnvOptions`. `exec` honors `timeout` + `signal` and lifts the default output buffer cap to 64 MB. This is what powers the new `sandbox: 'local'` behavior.
