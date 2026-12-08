---
title: createFlueClient(...)
description: Constructing a Flue Agent SDK client. URL resolution, fetch override, headers, and token.
lastReviewedAt: 2026-10-17
---

```ts
import { createFlueClient } from '@flue/sdk';

const instance = createFlueClient({
  url: 'https://example.com/agents/triage/ticket-42',
  token: process.env.FLUE_TOKEN,
});
```

## `createFlueClient()`

```ts
function createFlueClient(options: CreateFlueClientOptions): FlueClient;
```

Creates a [`FlueClient`](/docs/sdk/flue-client/) for one agent instance. Construction is synchronous and makes no network requests. Nothing verifies that the URL reaches a mounted agent or that the instance exists; the first request does, rejecting with [`FlueApiError`](/docs/sdk/errors/#flueapierror) on a non-2xx response.

The one construction-time failure is a relative `url` outside a browser, which throws a plain `Error`: `[flue] createFlueClient needs an absolute url outside a browser: <url>`.

## `CreateFlueClientOptions`

```ts
interface CreateFlueClientOptions {
  url: string;
  fetch?: typeof fetch;
  headers?: RequestHeaders;
  token?: string;
}
```

| Field     | Description                                                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`     | URL of one agent instance: the agent's mount URL plus the instance id (`https://host/agents/triage/ticket-42`). Trailing slashes are stripped. In a browser, a relative URL resolves against `location.href`. |
| `fetch`   | HTTP implementation for every request, including the view stream. Defaults to the global `fetch` bound to `globalThis`. A caller-supplied function is used as is.                                             |
| `headers` | Headers merged into every request after the default `accept` header.                                                                                                                                          |
| `token`   | Bearer token, sent as `authorization: Bearer <token>`. It is set after `headers` is merged, so it replaces an `authorization` entry in `headers`.                                                             |

The client sets `content-type: application/json` on requests with a body. There is no retry or timeout configuration: each request is a single fetch, cancelled through the per-call `signal`, and [`watch()`](/docs/sdk/flue-client/#watch) owns its own reconnection.

Because every request travels through `fetch`, the client works over any fetch-shaped transport, such as a Cloudflare service binding. The `url` host is never dialed in that case, but the URL must still be absolute:

```ts
const instance = createFlueClient({
  url: 'https://agent.internal/agents/support/ticket-42',
  fetch: (input, init) => env.AGENT_APP.fetch(new Request(input, init)),
});
```

## `RequestHeaders`

```ts
type RequestHeaders =
  Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
```

Static headers, or a function that resolves headers. The function is called once per HTTP request, including each event-stream connection and reconnection and each `?wait=30` request inside [`read()`](/docs/sdk/flue-client/#read).
