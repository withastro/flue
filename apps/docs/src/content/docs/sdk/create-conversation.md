---
title: createConversation(...)
description: A framework-agnostic store for one agent instance's live conversation and its history. createConversation(), ConversationStore, ConversationSnapshot, and LocalUserMessage.
lastReviewedAt: 2026-10-18
---

```ts
import { createConversation, createFlueClient } from '@flue/sdk';

const conversation = createConversation(
  createFlueClient({ url: 'https://example.com/agents/support/ticket-8472' }),
);

const unsubscribe = conversation.subscribe(() => {
  const { messages, status } = conversation.getSnapshot();
  render(messages, status);
});

await conversation.send('Summarize the open issues in my case.');
```

A conversation store keeps one agent instance's conversation as state: it follows the instance's Pi conversation view with [`watch()`](/docs/sdk/flue-client/#watch), keeps every entry it has seen in a Pi `ConversationTranscript`, projects them with [`conversationMessages()`](/docs/sdk/conversation-messages/), and shows this client's own sends at once, before the instance stores them. `loadEarlier()` pages in the history before the view's window. It has no framework dependency, so the same store backs a Vue or Svelte component, a vanilla page, or a backend process. [`useFlueAgent()`](/docs/sdk/use-flue-agent/) in `@flue/react` is this store behind `useSyncExternalStore`.

## `createConversation()`

```ts
function createConversation(client: FlueClient): ConversationStore;
```

Creates a store for the instance the [`FlueClient`](/docs/sdk/flue-client/) addresses. Creating it performs no I/O.

## `ConversationStore`

```ts
interface ConversationStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ConversationSnapshot;
  send(request: DeliveredMessageInput | DispatchRequest): Promise<DispatchReceipt>;
  abort(): Promise<{ aborted: boolean }>;
  loadEarlier(): Promise<void>;
  dispose(): void;
}
```

The methods are bound to the store, so they can be passed on their own, for example to `useSyncExternalStore(conversation.subscribe, conversation.getSnapshot)`.

- `subscribe()`: calls `listener` after every change and returns the unsubscribe function. The store follows the view stream while it has at least one subscriber, and closes the stream when the last one unsubscribes. A later subscriber reattaches, and the current view replaces the state.
- `getSnapshot()`: the current state. It returns the same object until the next change.
- `send()`: [`FlueClient.dispatch()`](/docs/sdk/flue-client/#dispatch), taking the same message or [`DispatchRequest`](/docs/sdk/flue-client/#dispatchrequest), with a local message added to `messages` immediately. Every send carries a `requestId`, the request's or a generated one, which the stored message keeps. Rejects with the client's error after marking the local message `failed`; the failed message stays in `messages`.
- `abort()`: [`FlueClient.abort()`](/docs/sdk/flue-client/#abort).
- `loadEarlier()`: loads the 50 entries before the oldest one the store holds with [`FlueClient.entries()`](/docs/sdk/flue-client/#entries) and puts their messages first in `messages`. Concurrent calls share one request. Resolves at once when `hasEarlier` is `false`. Rejects with the client's error and leaves the state unchanged.
- `dispose()`: closes the view stream and drops every listener. A disposed store ignores new subscribers.

The view's window holds only the newest entries, and its oldest leave as new ones arrive. The store keeps the entries that leave and the pages `loadEarlier()` loaded, so `messages` only grows while the stream follows the conversation. When the stream re-attaches to a window that does not continue the entries the store holds, because more entries were committed while it was away than the window holds, the store starts over from that window, and `loadEarlier()` reaches the entries before it.

```ts
const { hasEarlier } = conversation.getSnapshot();
if (hasEarlier) await conversation.loadEarlier();
```

When the view stream rejects with a 404, the instance does not exist yet: the store shows an empty, idle conversation without a `view`, and the first successful `send()` attaches the stream. Any other stream error sets `status: 'error'` and `error`; the next successful `send()` clears it and reattaches.

## `ConversationSnapshot`

```ts
type ConversationStatus = 'connecting' | 'idle' | 'sending' | 'running' | 'error';

interface ConversationSnapshot {
  view: ConversationView | undefined;
  messages: ConversationSnapshotMessage[];
  hasEarlier: boolean;
  status: ConversationStatus;
  error: Error | undefined;
}
```

- `view`: Pi's current `ConversationView` of the instance (see [`GET /:id`](/docs/reference/http-protocol/#get-id)). Run, inbox, retry, agent, and usage state are its `docs`: `view.docs['pi.live']`, `view.docs['pi.inbox']`, `view.docs['pi.agent']`, and `view.docs['pi.usage']`. `undefined` while connecting and while the instance does not exist yet.
- `messages`: the display messages from [`conversationMessages()`](/docs/sdk/conversation-messages/) of every entry the store holds, the view's window and the entries before it, followed by local messages the transcript does not hold yet, including rejected sends with status `failed`.
- `hasEarlier`: whether the conversation has entries before the oldest one the store holds, which `loadEarlier()` loads.
- `status`: the first that applies: `error` when the stream failed, `connecting` before the first view, `running` while the view holds a run (`pi.live.run`), `sending` while a local send is pending or `pi.inbox` holds submissions, otherwise `idle`.
- `error`: why the view stream ended.

## `ConversationSnapshotMessage`

```ts
type ConversationSnapshotMessage = ConversationMessage | LocalUserMessage;
```

[`ConversationMessage`](/docs/sdk/conversation-messages/#conversationmessage) or a local message.

## `LocalUserMessage`

```ts
interface LocalUserMessage {
  type: 'local';
  id: string;
  message: DeliveredMessage;
  status: 'sending' | 'queued' | 'failed';
  submissionId?: SubmissionId;
  error?: Error;
}
```

A message this store sent that the transcript does not hold yet. `status` is `sending` while the request is in flight, `queued` after the instance admitted it, and `failed` when the request was rejected, with `error` set. A local message is removed once the transcript holds a user message with its request id, or once it left `pi.inbox` without being placed, as a withdrawn or failed submission does.
