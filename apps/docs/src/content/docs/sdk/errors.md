---
title: Errors
description: The Flue Agent SDK error classes, FlueApiError and FlueProtocolError, and the client's construction error.
lastReviewedAt: 2026-10-17
---

`@flue/sdk` exports two error classes, `FlueApiError` and `FlueProtocolError`. A submission that settles `unanswered` is not an error: [`read()`](/docs/sdk/flue-client/#read) resolves with its [`AgentReply`](/docs/sdk/flue-client/#agentreply), whose `status` and `reason` describe the outcome.

```ts
import { createFlueClient, FlueApiError } from '@flue/sdk';

const instance = createFlueClient({ url: 'https://example.com/agents/triage/123456' });

try {
  const receipt = await instance.dispatch({ message: 'Hello', initialData: { issue: 17307 } });
  const reply = await instance.read(receipt);
  if (reply.status !== 'done') console.error(reply.reason);
} catch (error) {
  if (error instanceof FlueApiError && error.type === 'invalid_request') {
    // The message or its creation data was rejected; nothing was delivered.
  } else {
    throw error;
  }
}
```

## `FlueApiError`

```ts
class FlueApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly type: string | undefined;
  readonly ref: string | undefined;
  constructor(status: number, body: unknown, headerRef?: string);
}
```

The rejection of every [`FlueClient`](/docs/sdk/flue-client/) request that receives a non-2xx response, including the view-stream request behind `watch()`. It is the same class whether the client came from `createFlueClient()` or from [`init()`](/docs/reference/agent-api/#init) inside a Flue application, where `@flue/runtime` re-exports it. `name` is `'FlueApiError'`.

| Field    | Description                                                                                                                                                           |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status` | The HTTP response status.                                                                                                                                             |
| `body`   | The response body parsed as JSON, or its text when it is not JSON.                                                                                                    |
| `type`   | `body.error.type` when the body is a Flue [error envelope](/docs/reference/http-protocol/#error-envelope), such as `agent_instance_not_found`. `undefined` otherwise. |
| `ref`    | The server's correlation ref for a logged failure: `body.error.ref`, or the `flue-error-ref` response header.                                                         |

`message` is the envelope's `message` followed by ` (ref <ref>)` when a ref is present, or `Request failed with status <status>` when the body is not an envelope. Branch on `status` and `type`, not on `message`. Responses from application middleware or other infrastructure in front of the runtime are not enveloped, so `type` can be `undefined` for any status.

## `FlueProtocolError`

```ts
class FlueProtocolError extends Error {
  readonly expected: number;
  readonly received: string;
  constructor(received: string);
}
```

The rejection of every [`FlueClient`](/docs/sdk/flue-client/) request whose response carries a `flue-protocol` header other than the client's [protocol version](/docs/reference/http-protocol/#protocol-version), including the view-stream request behind `watch()`, which throws instead of re-attaching. It is checked before the status, so it also replaces a `FlueApiError`. `name` is `'FlueProtocolError'`.

| Field      | Description                                     |
| ---------- | ----------------------------------------------- |
| `expected` | The protocol version this client speaks.        |
| `received` | The response's `flue-protocol` header, as sent. |

The client and the server speak different versions of the protocol, so retrying does not help. Upgrade `@flue/sdk` and the server's Flue packages together. A response without the header is not checked.

## Construction error

[`createFlueClient()`](/docs/sdk/create-flue-client/) throws a plain `Error` when `url` is relative and there is no browser `location` to resolve it against: `[flue] createFlueClient needs an absolute url outside a browser: <url>`.

## Other rejections

- An aborted `signal` rejects a request with its abort reason, except for [`watch()`](/docs/sdk/flue-client/#watch), which ends iteration when the signal aborts while the stream is open.
- A network failure rejects with the `fetch` implementation's error (a `TypeError` for the global `fetch`). `watch()` retries network failures instead.
- `watch()` throws a plain `Error` when a 2xx view-stream response has no body.
