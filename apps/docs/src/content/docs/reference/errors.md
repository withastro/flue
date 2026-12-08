---
title: Errors Reference
description: Every error class exported by @flue/runtime, in alphabetical order.
lastReviewedAt: 2026-10-17
---

This page lists every error class exported by `@flue/runtime`, plus the unexported `AgentRenderFailedError`, `InvalidRequestError`, and `McpConnectionError`, which every caller receives as a `FlueApiError` with their `type`. Most are `FlueError` subclasses with a stable `type`; `FlueApiError` is the SDK's class, re-exported, and is not a `FlueError`. Branch on the class with `instanceof`, or on `type` and `meta`; message strings are not API.

Programmer misuse of the in-app API, such as a non-function `agent` passed to `init()` or `dispatch()`, a blank instance id, or an invalid skill definition, throws a plain `Error` whose message starts with `[flue]`, not a class listed here.

The wire rendering of these errors is the [error envelope](/docs/reference/http-protocol/#error-envelope). The SDK's error classes are documented in the [SDK errors reference](/docs/sdk/errors/).

## What rejects where

| Surface | Rejects with |
| --- | --- |
| [`init()`](/docs/reference/agent-api/#init) clients and [`dispatch()`](/docs/reference/agent-api/#dispatch) | A [`FlueApiError`](#flueapierror) for any failure the instance answers, with the `type` strings in its table. [`AgentNotRegisteredError`](#agentnotregisterederror) for an agent the application does not serve. A plain `[flue]` `Error` for misuse, such as a blank id or a runtime that is not configured. |
| The [`useDispatch()`](/docs/reference/agent-hooks-api/#usedispatch) dispatcher | A [`FlueApiError`](#flueapierror), as `init()` clients. A plain `[flue]` `Error` when called during render or with `initialData`. |
| [`harness.prompt()`](/docs/reference/agent-api/#harnessprompt) | [`PromptFailedError`](#promptfailederror) when Pi settles the prompt unanswered. [`ResultUnavailableError`](#resultunavailableerror) when a `result` prompt ends without one. An `AbortError` `DOMException` when aborted. A plain `[flue]` `Error` for an invalid `result` schema or oversized `images`. |
| `sandbox` methods in a tool | Nothing: each returns a Pi `Result`. A failed call's `FileError` or `ExecutionError` may carry a [`SandboxDiedError`](#sandboxdiederror) as its `cause`. |
| [`onReport()`](/docs/reference/agent-api/#onreport) | Nothing: the handler receives Pi `Report`s for failures in the background. |

## `AgentNotRegisteredError`

```ts
import { AgentNotRegisteredError } from '@flue/runtime';

class AgentNotRegisteredError extends FlueError {
  readonly type: 'agent_not_registered';
  readonly agent: string;
  readonly meta: { agent: string };
}
```

A router, `init()`, or `dispatch()` addressed an agent the application does not serve: one that is not exported from a `'use agent'` module, or, under `start()`, not in its `agents`. `init()` clients and `dispatch()` reject with it directly, before any request reaches an instance. A mounted router answers its requests with it, rendered as a 500 and logged with an `error.ref`. In local development `dev` names the fix. `name` is `'AgentNotRegisteredError'`.

## `AgentRenderFailedError`

```ts
class AgentRenderFailedError extends FlueError {
  readonly type: 'agent_render_failed';
  readonly agent: string;
  readonly instance: string;
  readonly phase: 'open' | 'admission';
  readonly meta: { agent: string; instance: string; phase: 'open' | 'admission' };
}
```

The agent's render failed, so the instance cannot run it: the agent function threw, or it declared no model (no `useModel()` call) or one that cannot be resolved. `cause` is the render's error, logged with the error and never sent on the wire; in local development `dev` carries its message. It renders as a 500. The class is not exported: every caller receives it as a `FlueApiError` with `type: 'agent_render_failed'`. `name` is `'AgentRenderFailedError'`. Raised in two places, named by `meta.phase`:

- `'admission'`: the render for a delivered message failed, so the delivery is rejected.
- `'open'`: the instance has interrupted work, which resumes only with the agent's instructions and tools, so the instance does not open. Every request to it fails with this error until the agent renders again, and nothing is lost: the next open that renders resumes the work.

## `FlueApiError`

```ts
import { FlueApiError } from '@flue/runtime';
```

The [SDK's error class](/docs/sdk/errors/#flueapierror), re-exported. The client [`init()`](/docs/reference/agent-api/#init) returns reaches the instance through its HTTP surface, so a failure there rejects with a `FlueApiError` carrying the response `status` and the envelope's `type`, exactly as it would for a remote caller. The [`useDispatch()`](/docs/reference/agent-hooks-api/#usedispatch) dispatcher rejects the same way. Errors raised while handling a request (an `InvalidRequestError` from admission, a missing instance or submission) arrive in this form:

| `status` | `type`                                        | Cause                                                                                                                                                                                                      |
| -------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400      | `invalid_request`                             | A malformed message, `requestId`, `whenBusy`, `initialData`, or submission id. See [`InvalidRequestError`](#invalidrequesterror).                                                                          |
| 404      | `agent_instance_not_found`                    | `read()`, `view()`, or `watch()` addressed an id with no admitted message.                                                                                                                                 |
| 404      | `submission_not_found`                        | `read()` named a submission the instance does not have.                                                                                                                                                    |
| 500      | `agent_render_failed`                         | The agent's render failed (it threw, or declared a missing or unresolvable model), at admission or when an instance with interrupted work opened. See [`AgentRenderFailedError`](#agentrenderfailederror). |
| 502      | `mcp_connection_failed`                       | A required MCP connection failed during admission. See [`McpConnectionError`](#mcpconnectionerror).                                                                                                        |
| 500      | the `FlueError`'s `type`, or `internal_error` | Any other admission failure, such as a throwing `useAgentStart()` callback.                                                                                                                                |

## `FlueError`

```ts
class FlueError extends Error {
  readonly type: string;
  readonly details: string;
  readonly dev: string;
  readonly meta: Record<string, unknown> | undefined;
  readonly cause: unknown;
}
```

The base class of the typed errors on this page.

- `type` — a stable snake_case identifier, one per subclass.
- `message` — one caller-safe sentence.
- `details` — a longer caller-safe explanation, `''` when there is none. Always rendered on the wire.
- `dev` — developer guidance, `''` when there is none. Rendered on the wire only in local development.
- `meta` — structured data, set by the subclasses that document it. Rendered on the wire when set. Each field of a subclass's `meta` is also a typed readonly field on the error, so `error.reason` reads the same value as `error.meta.reason`.
- `cause` — the wrapped error. Logged, never rendered on the wire.
- `name` — `'FlueError'` unless the subclass overrides it. Not a discriminator.

The HTTP subclasses (`InvalidRequestError`, `McpConnectionError`) also carry `status: number` and `headers: Record<string, string> | undefined`, and render with that status. Other subclasses render with status 500. A caller of the instance's HTTP surface, remote or through `init()`, receives the rendering as a [`FlueApiError`](#flueapierror).

## `InvalidRequestError`

```ts
class InvalidRequestError extends FlueError {
  readonly type: 'invalid_request';
  readonly status: 400;
}
```

A request or argument is malformed. `details` states the reason. The class is not exported: every caller, remote or through `init()`, receives it as a `FlueApiError` with `type: 'invalid_request'`. Raised for:

- A malformed delivered message, `requestId`, or `whenBusy`.
- Creation data that fails the agent's `initialData` schema, or is not strict JSON.
- A submission id that is not a positive integer.
- An empty or whitespace-only `:id` URL segment.

## `McpConnectionError`

```ts
class McpConnectionError extends FlueError {
  readonly type: 'mcp_connection_failed';
  readonly status: 502;
  readonly server: string;
  readonly url: string;
  readonly meta: { server: string };
}
```

A server declared with `useMcpConnection()` without `optional: true` failed to connect or to list its tools, so the delivery is rejected before the model runs. `server` and `meta.server` are the definition's `name`; `url` is the server URL, which stays off the wire. `cause` is the transport or discovery failure. The class is not exported: every caller receives it as a `FlueApiError` with `type: 'mcp_connection_failed'`. `name` is `'McpConnectionError'`.

## `PromptFailedError`

```ts
class PromptFailedError extends FlueError {
  readonly type: 'prompt_failed';
  readonly reason: string;
  readonly meta: { reason: string };
}
```

The rejection of `harness.prompt()` when Pi settles its input unanswered, for example because the run failed. `reason` and `meta.reason` are Pi's settlement reason. An aborted prompt rejects with an `AbortError` instead. `name` is `'PromptFailedError'`.

## `ResultUnavailableError`

```ts
class ResultUnavailableError extends FlueError {
  readonly type: 'result_unavailable';
  readonly outcome: 'gave_up' | 'no_result';
  readonly reason: string;
  readonly assistantText: string;
  readonly meta: { outcome: 'gave_up' | 'no_result'; reason: string };
}
```

The rejection of `harness.prompt()` with a `result` schema when the model called `give_up`, or ended without calling `finish` after 2 reminders. `outcome` and `meta.outcome` say which of the two happened: `'gave_up'` or `'no_result'`. `reason` and `meta.reason` are the model's `give_up` reason or a description of the missing call. `assistantText` is the text of every assistant message the call produced, joined with newlines. `name` is `'ResultUnavailableError'`.

## `SandboxDiedError`

```ts
class SandboxDiedError extends FlueError {
  readonly type: 'sandbox_died';
  readonly operation: string;
  readonly reason: 'stopped' | 'probe_silent';
  readonly meta: { operation: string; reason: 'stopped' | 'probe_silent' };
}
```

A sandbox call was in flight when the sandbox died. Sandbox adapters raise it from death detection: `reason: 'stopped'` when the provider reports the sandbox stopped, `'probe_silent'` when the state probe went unanswered. `cloudflareSandbox()` raises it with `reason: 'stopped'` when a call fails while the container is stopped. It is not an `AbortError`: sandbox death is an infrastructure failure, not cancellation. `name` is `'SandboxDiedError'`.
