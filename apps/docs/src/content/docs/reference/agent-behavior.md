---
title: Agent Behavior
description: The tools, prompt sections, message handling, context management, and limits a Flue agent runs with.
---

A Flue agent instance runs on one [Pi Durable](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md) Harness with one root conversation. Pi owns the run loop: generation, tool tasks, the inbox, retries, compaction, and recovery after a restart. This page lists what Flue configures on top of Pi and the Pi defaults an agent inherits.

## Extensions

The rendered agent function becomes one Pi extension named `flue:agent`, selected by the root conversation. It carries, in order:

- Tools: the render's `useTool` tools, the tools of connected MCP servers, the [sandbox tools](#sandbox-tools) when the agent declares a sandbox, the [skill tools](#skills), and the [`task` tool](#subagents) when the agent declares subagents.
- Prompt sections: `flue-instructions` (the agent's returned instruction and `useInstruction` texts), `project-instructions` (with a sandbox), `skills`, and `flue-agents` (with subagents).
- One generation hook, `onYield`, which runs `useAgentFinish` and `useResponseFinish`.

Extensions mounted with [`useExtension()`](/docs/reference/agent-hooks-api/#useextension) follow `flue:agent` in the root conversation's selection. Pi renders the prompt sections before each request and diffs them into the system prompt.

## Sandbox tools

An agent with a [sandbox](/docs/reference/sandbox-api/) gets Pi's coding tools from `@earendil-works/pi-durable/tools`. Pi documents the coding tools in its [Tools section](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md#tools).

- `read` — `{ path, offset?, limit? }`. Text output is truncated to the first 2000 lines or 50 KB, with a continuation hint. Image files return an image block. PNG, JPEG, GIF, and WebP images within the model's image limits (by default 2000x2000 pixels and 4.5 MB of base64) are returned as they are; larger images and other formats, such as BMP, are refused unless `read` has an image processor (see [Image resizing](#image-resizing)).
- `write` — `{ path, content }`. Creates or overwrites the file and creates parent directories.
- `edit` — `{ path, edits: { oldText, newText }[] }`. Each `oldText` must match a unique region of the original file, and edits must not overlap.
- `bash` — `{ command, timeout? }`. `timeout` is in seconds, with no default. Output is the combined stdout and stderr, truncated to the last 2000 lines or 50 KB; the full output is spilled to a temporary file in the sandbox when truncated.

Delegates of an agent with a sandbox get the same sandbox tools. An agent without a sandbox has no file or shell tools.

### Image resizing

Without an image processor, `read` refuses images over the model's image limits and images in formats it does not send as they are. To have it resize and convert them instead, replace `read` with Pi's `read` built with one of Pi's image processors, mounted in an extension with [`useExtension()`](/docs/reference/agent-hooks-api/#useextension):

```ts
import { defineExtension } from '@earendil-works/pi-durable';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import { createReadTool } from '@earendil-works/pi-durable/tools';
import { useExtension, useSandbox } from '@flue/runtime';

const images = defineExtension({
  name: 'images',
  tools: [createReadTool({ images: await createNodePhotonImages() })],
});

export function Reviewer() {
  useSandbox(sandbox);
  useExtension(images);
}
```

- `read` then returns an oversized image resized to the model's limits, with a note giving the factor that maps coordinates back to the original.
- Pi ships processors for Node (`/images/node`, `/images/pi-images/node`) and Cloudflare (`/images/cloudflare`, `/images/pi-images/cloudflare`). Its [Tools section](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md#tools) compares their speed and memory use.
- The replacement works because Pi lets a later extension's tool replace a same-name one, and extensions follow `flue:agent` in the root conversation, every delegate conversation, and every `harness.prompt()` conversation with the sandbox tools. Any sandbox tool can be replaced the same way.
- Install `@earendil-works/pi-durable` at the exact version `@flue/runtime` depends on (listed in its `package.json`), so your project and Flue share one copy.

## Skills

The `skills` prompt section lists every available skill as `- **<name>** — <description>` and tells the model to call `activate_skill` before work that matches a skill. It is present when the agent mounts skills or has a sandbox, and omitted when the list is empty.

- `activate_skill` — `{ name }`. Returns the skill's full instructions. For a packaged skill with supporting files, the result also names the skill directory once and lists each file by its path relative to it. An unknown name returns a text result listing the available skills.
- `read_skill_resource` — `{ path, offset?, limit? }`. Present when a mounted skill packages supporting files. `path` is relative to the skill directory, `/.flue/packaged-skills/<name>/`, or the full path under it. A relative path that exists in more than one mounted skill fails with the full candidate paths, and a missing file fails with the skill directories. Text output is truncated to 2000 lines or 50 KB.

With a sandbox, two more sources are read from the environment's working directory once per message, by one shell command run in the sandbox. The first request after a message arrives reads them, including a message steered into a running response, and the run's later requests reuse what it read. A scan command that cannot run or fails is reported to [`onReport()`](/docs/reference/agent-api/#onreport) as an `extension_error`, with its exit code and stderr, and that request keeps the sections' previous text.

- `project-instructions` — the contents of `AGENTS.md` and `CLAUDE.md`, concatenated with a blank line. Missing files are skipped; other read failures log a warning.
- Workspace skills — each `.agents/skills/<name>/SKILL.md`. A malformed skill is skipped with a warning. A mounted skill with the same name shadows the workspace skill, with a warning.

## Subagents

An agent that declares subagents with [`useSubagent()`](/docs/reference/agent-hooks-api/#usesubagent) gets the `task` tool and a `flue-agents` prompt section headed `## Available Agents`, listing each delegate's name and description.

- `task` — `{ description?, prompt, agent }`. `agent` names a declared delegate. An unknown name returns a text result listing the declared agents.
- A call creates a conversation owned by the tool call, configured with the delegate's own extension followed by the root agent's `useExtension()` extensions (not `flue:agent`), and, when the delegate's agent function calls `useModel()`, its model, thinking level, and turn limit (an unset thinking level or turn limit clears the inherited one, as on the root). It starts with the calling conversation's model, thinking level, turn limit, and working directory otherwise.
- The delegate's extension holds its rendered instructions, its tools, the root agent's sandbox tools, its skill tools, and its own `task` tool when it declares subagents.
- The `prompt` is submitted to the delegate's conversation, and the call waits for it to settle. The result is the delegate's final assistant text, with details `{ agent, conversationId }`. A delegate that ends unanswered fails the call with an error result.
- The tool is replay-safe: a rerun after a crash finds the delegate conversation and its submission.
- Delegation nests up to depth 4. The root agent is depth 0, and an agent at depth 4 gets no `task` tool.

## Message handling

Every delivered message (an HTTP `POST`, `dispatch()`, `init().dispatch()`, `useDispatch()`, `flue run`) is admitted by the instance and submitted to the root conversation as a Pi input with the delivery's `whenBusy`, Pi's default `followUp` when the delivery names none. The instance admits messages one at a time, in arrival order, and the root conversation uses Pi's default `one-at-a-time` steering and follow-up modes.

- An idle conversation starts a run with the message.
- A message submitted while a run is busy waits in Pi's inbox. A `followUp` message waits for the run's final answer: the run settles, and the message starts the next run. A `steer` message is placed after the current tool round, joining the running work. Each boundary places one waiting message of each mode, the oldest.
- A message waiting when the model yields a final answer ends that run and starts the next one.
- A run that fails settles its inputs `unanswered` and leaves the inbox as it is. Messages still waiting are placed, in order, when the next message is delivered; until then their submissions stay pending, and a `read()` of one keeps waiting. Aborting the instance withdraws them instead.
- Each submission settles once, `done` or `unanswered`, and survives a restart. A repeat delivery with the same `requestId` returns the original submission.

## Model requests

Pi's defaults apply:

- Retries: Pi's retry policy for retryable model errors, with defaults `maxRetries: 3`, `baseDelayMs: 2000`, and `maxAgentDelayMs: 60000`. `useModel()`'s [`retry`](/docs/reference/agent-hooks-api/#conversationretrypolicy) option overrides any of these values.
- Provider requests: pi-ai's defaults for timeouts, provider SDK retries, and headers. `useModel()`'s [`stream`](/docs/reference/agent-hooks-api/#conversationstreamoptions) option sets them.
- Compaction: Pi compacts when used tokens exceed `contextWindow - reserveTokens` (default `reserveTokens` 16,384), keeping about `keepRecentTokens` (default 20,000) verbatim. A background compaction starts 32,768 tokens below that threshold. A request rejected for context length compacts and retries once. `useModel()`'s [`compaction`](/docs/reference/agent-hooks-api/#compactionpolicy) option overrides any of these values, and `compaction: false` disables automatic compaction, including the overflow retry.
- The model and thinking level come from [`useModel()`](/docs/reference/agent-hooks-api/#usemodel); the thinking level defaults to Pi's `off`.
- Turn limit: none. `useModel()`'s [`maxTurns`](/docs/reference/agent-hooks-api/#usemodel) option bounds the tool rounds of one run; a run that reaches it settles its messages `unanswered` with reason `turn_limit`.

## Limits

| Limit                        | Value                                     |
| ---------------------------- | ----------------------------------------- |
| `read` output                | 2000 lines / 50 KB, head-truncated        |
| `bash` output                | 2000 lines / 50 KB, tail-truncated        |
| `read_skill_resource` output | 2000 lines / 50 KB, head-truncated        |
| Delegation depth             | 4                                         |
| `harness.prompt()` reminders | 2, for a `result` prompt without `finish` |
| Image attachment data        | 4,718,592 base64 characters               |
| `requestId` length           | 256 characters                            |
| Stored record (Cloudflare)   | 8,323,072 bytes                           |

On Cloudflare, Durable Object SQLite stores at most 8 MiB in one value, so Flue refuses a record over 8,323,072 bytes of UTF-8 JSON before storing it. A delivered message is one record, and its text counts about twice, since the message is stored both as delivered and as the model reads it: a message is refused with `payload_too_large` (413) from about 4 MB of text. The instance's state, all `usePersistentState` values together with its creation data, is one record too: `initialData` over the limit is refused with `payload_too_large`, and a state write that would take it over fails the tool call or hook that made it, saving none of its writes. From `useAgentStart`, that refuses the delivery (500 `internal_error`); from `useAgentFinish`, the reply still settles and the failure goes to `onReport`, as when a tool that made such a write then throws. Flue applies this check on Cloudflare only.
