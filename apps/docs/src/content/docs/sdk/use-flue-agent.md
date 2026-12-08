---
title: useFlueAgent(...)
description: The @flue/react hook that follows one agent instance's conversation and sends messages into it.
lastReviewedAt: 2026-10-17
---

```tsx
import { useFlueAgent } from '@flue/react';

function Chat({ id }: { id: string }) {
  const agent = useFlueAgent({ url: `/agents/support/${id}` });
  return (
    <>
      {agent.messages.map((message) => (
        <Message key={message.id} message={message} />
      ))}
      <Composer disabled={agent.status === 'running'} onSend={(text) => agent.send(text)} />
    </>
  );
}
```

`@flue/react` requires React 18 or newer and depends on [`@flue/sdk`](/docs/sdk/overview/).

## `useFlueAgent()`

```ts
function useFlueAgent(options?: UseFlueAgentOptions): UseFlueAgentResult;
```

Follows one agent instance's conversation through a [conversation store](/docs/sdk/create-conversation/) and returns its snapshot plus `send()`, `abort()`, and `loadEarlier()`. The hook subscribes to the store after mount and unsubscribes on unmount or when the client changes, so the view stream is open exactly while a component uses it. Statuses, local messages, and missing-instance handling are the store's; see [`createConversation()`](/docs/sdk/create-conversation/#conversationstore).

The hook is dormant, with an idle, empty snapshot without a `view` whose `send()` rejects, whose `abort()` resolves `{ aborted: false }`, and whose `loadEarlier()` does nothing, in two cases: neither `url` nor `client` is set, or `url` is relative and there is no browser `location` (server rendering).

## `UseFlueAgentOptions`

```ts
interface UseFlueAgentOptions {
  url?: string;
  client?: FlueClient;
}
```

| Field    | Description                                                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`    | Instance URL, passed to `createFlueClient({ url })`. A relative URL resolves against the browser origin.                                                                              |
| `client` | A configured [`FlueClient`](/docs/sdk/flue-client/) for custom headers, token, or `fetch`. Takes precedence over `url`. A new client object starts a new subscription, so memoize it. |

## `UseFlueAgentResult`

```ts
interface UseFlueAgentResult extends ConversationSnapshot {
  send(request: DeliveredMessageInput | DispatchRequest): Promise<DispatchReceipt>;
  abort(): Promise<{ aborted: boolean }>;
  loadEarlier(): Promise<void>;
}
```

The fields of a [`ConversationSnapshot`](/docs/sdk/create-conversation/#conversationsnapshot), plus the store's [`send()`, `abort()`, and `loadEarlier()`](/docs/sdk/create-conversation/#conversationstore).

## Re-exports

`@flue/react` re-exports everything `@flue/sdk` exports, so `createFlueClient`, `FlueApiError`, `AgentReply`, and every other SDK value and type import from either package.
