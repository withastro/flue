# `@flue/react`

React bindings for live Flue agent conversations. `useFlueAgent()` is the `@flue/sdk` conversation store (`createConversation()`) behind `useSyncExternalStore`.

```sh
pnpm add @flue/react @flue/sdk
```

Requires React 18 or later. For examples, see the [React guide](https://flueframework.com/docs/guide/react/); the full reference is [useFlueAgent()](https://flueframework.com/docs/sdk/use-flue-agent/).

## `useFlueAgent()`

The hook follows one agent instance, addressed by URL: wherever the application's `app.ts` mounts the agent's routes (`app.route('/agents/triage', createAgentRouter(Triage))`) plus an instance id. Starting a new conversation is rendering the hook with a fresh id appended to the mount URL.

```tsx
import { useFlueAgent } from '@flue/react';

function Chat({ id }: { id: string }) {
  const agent = useFlueAgent({ url: `/agents/triage/${id}` });
  // agent.messages, agent.status, agent.send(...), agent.abort()
}
```

```ts
function useFlueAgent(options?: UseFlueAgentOptions): UseFlueAgentResult;

interface UseFlueAgentOptions {
  url?: string;
  client?: FlueClient;
}

interface UseFlueAgentResult extends ConversationSnapshot {
  send(request: DeliveredMessageInput | DispatchRequest): Promise<DispatchReceipt>;
  abort(): Promise<{ aborted: boolean }>;
}
```

| Option   | Description                                                                                                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `url`    | Instance URL (agent mount URL plus instance id). Relative URLs resolve against the browser origin. Omit (together with `client`) to keep the hook dormant.                     |
| `client` | A configured `createFlueClient({ url, headers, token, fetch })` for custom auth or transport. Takes precedence over `url`. Memoize it: a new client replaces the conversation. |

`send()` takes what `FlueClient.dispatch()` takes and shows the message in `messages` at once as a local message. A rejected send stays in `messages` with `status: 'failed'`. `status` is `connecting`, `idle`, `sending`, `running`, or `error`.

`view` is Pi's `ConversationView` the messages are projected from. The hook follows the view stream while mounted. During server rendering, or with neither `url` nor `client`, it is dormant: an empty, idle snapshot whose `send()` rejects.

## Re-exports

`@flue/react` re-exports everything `@flue/sdk` exports, so `createFlueClient`, `FlueApiError`, `AgentReply`, and every other SDK value and type import from either package.
