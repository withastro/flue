---
title: React
description: Build React interfaces for live agent conversations.
lastReviewedAt: 2026-10-18
---

`@flue/react` turns an agent instance's conversation into live React state. Its `useFlueAgent()` hook follows one agent instance, renders its messages as they stream, and sends messages into it. The hook is a thin binding over the SDK's [conversation store](/docs/sdk/create-conversation/), so HTTP requests, authentication, the live conversation view, and optimistic sends are all handled by `@flue/sdk`. Other frameworks use the same store directly.

This guide covers setting up the hook, rendering a conversation, authentication with a custom client, and server rendering.

## Set up React

```sh
pnpm add @flue/react @flue/sdk
```

The hook needs no provider or app-level setup. It addresses one agent instance by URL: the path where your application's `app.ts` mounts the agent's routes (`app.route('/agents/support-assistant', createAgentRouter(SupportAssistant))`), plus an instance id you choose. To start a new conversation, render the hook with a fresh id appended to the mount URL.

The agent must be mounted in `app.ts` for the browser to reach it, and the middleware at that mount decides who may access which instance. See [Routing](/docs/guide/routing/) to mount and protect the agent's routes, including for cross-origin applications.

## Build an agent conversation

The hook loads the conversation, then follows its changes as the agent works:

```tsx title="src/Chat.tsx"
import { type ConversationSnapshotMessage, useFlueAgent } from '@flue/react';
import { useState } from 'react';

export function Chat({ conversationId }: { conversationId: string }) {
  const [input, setInput] = useState('');
  const agent = useFlueAgent({
    url: `/api/agents/support-assistant/${conversationId}`,
  });

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const message = input.trim();
    if (!message) return;

    setInput('');
    await agent.send(message);
  }

  return (
    <section>
      <div aria-live="polite">
        {agent.messages.map((message) => (
          <Message key={message.id} message={message} />
        ))}
      </div>

      <form onSubmit={submit}>
        <input value={input} onChange={(event) => setInput(event.target.value)} />
        <button disabled={!input.trim() || agent.status === 'connecting'} type="submit">
          Send
        </button>
      </form>
    </section>
  );
}

function Message({ message }: { message: ConversationSnapshotMessage }) {
  if (message.type === 'user' || message.type === 'local') {
    return <p className="user">{message.message.body}</p>;
  }
  if (message.type !== 'assistant') return null;
  return (
    <article className="assistant">
      {message.message.content.map((block, index) =>
        block.type === 'text' ? <p key={index}>{block.text}</p> : null,
      )}
    </article>
  );
}
```

The `url` here assumes `app.ts` mounted the agent at `/api/agents/support-assistant`. Use whatever URL your route map chose. Relative URLs resolve against the browser origin.

`send()` adds the message to `messages` at once, as a `local` message with `status: 'sending'`, and resolves when the server has stored it. The local message is replaced by the stored user message once it appears in the conversation. A send the server rejects stays in `messages` with `status: 'failed'` and its `error`, so you can offer a retry. `send()` takes what the SDK's [`dispatch()`](/docs/sdk/flue-client/#dispatch) takes: a message, or `{ message, initialData, requestId, whenBusy }`.

The hook result includes the conversation state and a `status`:

- `connecting` means the hook is loading the conversation.
- `idle` means the agent is not working.
- `sending` means a send from this client has not been placed in the conversation yet.
- `running` means the agent is working on a message.
- `error` means the view stream failed, with the cause in `error`.

`messages` holds four kinds of entries, told apart by `type`:

- `user` is a delivered message, a `kind: 'user'` chat turn or a `kind: 'signal'` event, in `message.message`.
- `local` is a send from this client that the conversation doesn't hold yet.
- `assistant` is a model response. `message.message.content` holds its text, thinking, and tool-call blocks, `message.tools` holds the state and result of each tool call, and `message.streaming` is `true` while it is still being written. A response that failed or was stopped keeps Pi's `message.message.stopReason` of `'error'` or `'aborted'`.
- `data` is one [`useDataWriter`](/docs/guide/agent-hooks/#sending-data-to-the-client) write, with its `name` and `data`.

Messages can carry images. Pass them as attachments on a `kind: 'user'` message, with base64 `data`:

```tsx
const data = await fileToBase64(file); // your helper: File to base64 string
await agent.send({
  kind: 'user',
  body: 'What is in this photo?',
  attachments: [{ type: 'image', data, mimeType: file.type, filename: file.name }],
});
```

When the instance doesn't exist yet, the hook shows an empty, idle conversation, and the first `send()` creates the instance and starts following it. When the connection drops, the client reconnects and catches up with the stored conversation. Partial text is shown while it streams, and the completed assistant message replaces it.

The hook loads the newest messages of a long conversation. While `hasEarlier` is `true`, `loadEarlier()` loads the page before them:

```tsx
{
  agent.hasEarlier && <button onClick={() => agent.loadEarlier()}>Load earlier messages</button>;
}
```

A message sent while the agent is answering waits for that response to finish, then gets its own. To let the user redirect the agent mid-response, send with `whenBusy: 'steer'`: the message joins the running response after its current round of tool calls.

```tsx
await agent.send({ message: 'Only look at the open issues.', whenBusy: 'steer' });
```

`abort()` stops the agent's current work and withdraws its queued messages.

## Authentication and custom clients

For custom headers, a bearer token, or custom `fetch` behavior, create the client yourself and pass it to the hook. Memoize it, since a new client instance replaces the conversation:

```tsx
import { createFlueClient, useFlueAgent } from '@flue/react';
import { useMemo } from 'react';

function Chat({ conversationId, token }: { conversationId: string; token: string }) {
  const client = useMemo(
    () =>
      createFlueClient({
        url: `/api/agents/support-assistant/${conversationId}`,
        token,
      }),
    [conversationId, token],
  );
  const agent = useFlueAgent({ client });
  // ...
}
```

The hook does not take ownership of a client you pass in, so the same instance serves application code outside the React tree. Create it once with `createFlueClient`, pass it to `useFlueAgent({ client })`, and call `read()` on it when your code needs one submission's reply.

## Server rendering and deferred identity

During server rendering, the hook returns an empty, idle state and opens no connections. A relative `url` such as `/api/...` resolves against the browser origin, so the server render stays dormant and the hook connects after hydration. Omitting both `url` and `client` keeps the hook dormant while routing or application data determines the instance id.

## API reference

See the [`useFlueAgent` reference](/docs/sdk/use-flue-agent/) for its options and result, and the [`createConversation` reference](/docs/sdk/create-conversation/) for the snapshot fields and statuses. A complete runnable chat UI is available in [`examples/react-chat`](https://github.com/withastro/flue/tree/main/examples/react-chat).
