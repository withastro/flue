---
title: conversationMessages(...)
description: Projecting a Flue instance's Pi conversation view into display messages. conversationMessages() and the message types.
lastReviewedAt: 2026-10-18
---

```ts
import { conversationMessages, createFlueClient } from '@flue/sdk';

const instance = createFlueClient({ url: 'https://example.com/agents/support/ticket-8472' });

for await (const view of instance.watch({ signal })) {
  render(conversationMessages(view));
}
```

## `conversationMessages()`

```ts
function conversationMessages(view: ConversationView): ConversationMessage[];
```

Projects one Pi `ConversationView` into display messages: the entries of the view's window in order, then the in-flight assistant message from `pi.live` while it streams. The function is pure: the same view always projects to the same messages, ids included. A compaction summary or reset is a message where it was written, after the entries it ended. Entry kinds it does not render (`pi.system` and any custom kind) produce no message, and nested tool calls do not appear.

`ConversationView` is Pi's type from `@earendil-works/pi-durable`, re-exported as a type from `@flue/sdk`, together with `EntryRecord`, `LiveState`, `ToolSlot`, `InboxState`, `InboxItem`, `AgentState`, `UsageState`, and `SubmissionId`. Read run, inbox, retry, usage, and agent state directly from the view's `docs`, for example `view.docs['pi.live'].run`.

## `ConversationMessage`

```ts
type ConversationMessage =
  | UserConversationMessage
  | PiUserConversationMessage
  | AssistantConversationMessage
  | DataConversationMessage
  | CompactionConversationMessage
  | ResetConversationMessage;
```

Every message has a string `id` that stays stable for the message's lifetime, suitable as a render key. Committed messages use `entry:<entryId>`. An assistant message uses `generation:<taskId>`, named after the Pi generation task that streams and commits it, so it keeps one id from its first streamed partial through its committed entry.

## `UserConversationMessage`

```ts
interface UserConversationMessage {
  type: 'user';
  id: string;
  entryId: number;
  message: DeliveredMessage;
  requestId: string;
}
```

One delivered message or signal (a `flue.message` entry), shown once the conversation places it: at once when idle, or at a later boundary when the agent is answering earlier input (one waiting message per boundary, oldest first). Until then it is an item in the view's `pi.inbox`. `message` is the message as delivered, a user message's `metadata` included. `requestId` is the input submission's request id.

## `PiUserConversationMessage`

```ts
interface PiUserConversationMessage {
  type: 'pi.user';
  id: string;
  entryId: number;
  message: UserMessage;
}
```

A user message Pi placed itself (a `pi.user` entry) rather than a delivered message, such as the signal text a `useAgentFinish()` continuation appends. `message` is Pi's `UserMessage` from `@earendil-works/pi-ai`, re-exported as a type from `@flue/sdk`.

## `AssistantConversationMessage`

```ts
interface AssistantConversationMessage {
  type: 'assistant';
  id: string;
  entryId?: number;
  message: AssistantMessage;
  tools: ToolCallState[];
  streaming: boolean;
  metadata?: Record<string, unknown>;
}
```

One assistant message. While `streaming` is `true` the message is the in-flight partial from `pi.live` and `entryId` is absent. `message` is Pi's `AssistantMessage` from `@earendil-works/pi-ai`, re-exported as a type from `@flue/sdk`. A response that failed or was stopped shows here as Pi recorded it: `message.stopReason` is `'error'` or `'aborted'`, with Pi's `errorMessage`. `tools` holds the message's tool calls in content order. `metadata` is the response metadata of the answer this message is.

Response metadata comes from the `flue.response` entry the runtime writes each time the agent yields an answer: the `useResponseStart()` metadata of every input in the run, deep-merged with the `useResponseFinish()` metadata. Pi records the answer directly after that entry, and the projection sets the entry's metadata on the next committed assistant message. A tool-using response carries its metadata on its answer, not on its tool-calling turns; a response that `useAgentFinish` continues carries each answer's own metadata on that answer, and the reply carries the final answer's; and a message that arrives while a response is running shares that response's answers and metadata. A response that fails before the model yields an answer carries no metadata.

## `CompactionConversationMessage`

```ts
interface CompactionConversationMessage {
  type: 'pi.compaction';
  id: string;
  entryId: number;
  message: UserMessage;
  reason: CompactionReason;
}
```

A compaction summary (a `pi.compaction` entry). `message` is the summary as the model reads it, and `reason` is Pi's `CompactionReason` (`manual`, `threshold`, or `overflow`), re-exported as a type from `@flue/sdk`.

## `ResetConversationMessage`

```ts
interface ResetConversationMessage {
  type: 'pi.reset';
  id: string;
  entryId: number;
  message?: UserMessage;
}
```

A reset (a `pi.reset` entry). `message` holds the handoff text when a handoff wrote the reset, and is absent for a plain reset.

A compaction summary or a reset starts a new active context: Pi's view starts at it, followed by the entries Pi kept, so it is the first message.

## `ToolCallState`

```ts
interface ToolCallState {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  status: 'pending' | 'running' | 'sleeping' | 'waiting' | 'done';
  output?: string;
  details?: unknown;
  result?: ToolResultMessage;
}
```

- `status` — `pending` while the model streams the call, then the status of the call's slot in `pi.live.tools` (`pending`, `running`, `sleeping` or `waiting` while the call is parked, or `done`). A call whose round has ended is `done`.
- `args` — the call's arguments, as streamed and then as the assistant message committed them.
- `output`, `details` — the running tool's published output and last details value, from its slot. `details` is Pi's raw value; for a Flue tool it holds the `useDataWriter()` parts the call wrote under `data`, which the projection also places as `DataConversationMessage`s.
- `result` — Pi's `ToolResultMessage` from `@earendil-works/pi-ai`, re-exported as a type from `@flue/sdk`. Absent while running, and when the tool task faulted or was aborted.

## `DataConversationMessage`

```ts
interface DataConversationMessage {
  type: 'data';
  id: string;
  entryId: number;
  name: string;
  data: unknown;
}
```

One `useDataWriter()` part of a Pi run and its latest value. Parts are scoped per run, as in the reply: a run starts with the delivered message that starts it and lasts through its answer, including a `useAgentFinish()` continuation and any message steered into it while it runs, and a message the agent receives after the run answers starts the next run. The first write to a name in a run places the part, from a `flue.response` entry's `data`, the delivered message's `dataParts`, or a tool call's `details.data`; later writes to the name update `data` in place, keeping the message's `id`. A steered message's parts join the run it was steered into: a name the run already holds updates that part where it stands. A tool call's parts come from its slot in `pi.live.tools` while it runs and from its tool result entry, and keep one `id` throughout. `entryId` is the entry that placed the part: a tool call's parts take the assistant message that issued the call. The run's parts hold the same latest values as the `data` of the reply for each message the run answers.
