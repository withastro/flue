---
title: Subagents
description: Delegate focused work to isolated child agents with useSubagent, defineSubagent, and the built-in generalSubagent.
lastReviewedAt: 2026-07-21
---

A **subagent** is a named delegate an agent can hand a focused task to. The delegate works in its own fresh context, with its own instructions and capabilities, and only its final answer returns to the parent's conversation.

This guide covers declaring subagents with `useSubagent`, how delegation works, what a delegate inherits, and the built-in general-purpose delegate.

## Declaring a subagent

Declare a delegate with the `useSubagent()` hook. A subagent definition has three required fields: a `name`, a `description`, and an `agent` function:

```ts title="src/agents/case-agent.ts"
'use agent';
import { useModel, useSubagent } from '@flue/runtime';

function Summarizer() {
  return 'You summarize support cases in three sentences.';
}

export function CaseAgent() {
  useModel('anthropic/claude-sonnet-4-6');
  useSubagent({
    name: 'summarizer',
    description: 'Summarizes one support case.',
    agent: Summarizer,
  });
  return 'Investigate the case. Delegate the summary to the `summarizer` subagent.';
}
```

The `agent` field is an ordinary [agent function](/docs/guide/building-agents/#agent-functions). It returns the delegate's instructions, and it can compose the delegate's capabilities with hooks. `name` and `description` identify the delegate in the parent's catalog. The parent's model reads the description when deciding whether to delegate, so write it like a good tool description: what the delegate does and when to use it.

`Summarizer` is not exported. A delegate's agent function is no registered agent: it has no instance id and no HTTP surface, and it exists only as a capability of the agent that mounts it. Keep delegate functions unexported inside `'use agent'` modules, since the build registers every exported capitalized function as a top-level agent, or define them in ordinary modules.

Like tools and skills, subagents may be declared conditionally, for example mounted only after a phase flag is set. Declaring two delegates with the same name in one render throws.

## How delegation works

The model decides when to delegate. An agent that declares subagents gets a `task` tool, and the declared delegates are listed by name and description in an "Available Agents" section of the system prompt. When the model decides a piece of work fits a delegate, it calls `task` with the delegate's name and a prompt:

1. The runtime renders the delegate's `agent` function into the child's instructions, tools, and skills.
2. The child runs in its own conversation, owned by the `task` call, in the parent's environment. It reads the task prompt, works with its own context window, and runs to completion.
3. Only the child's final message returns to the parent, as the `task` tool's result. The child's intermediate reasoning, tool calls, and file reads stay in the child's conversation.

The `task` tool's `agent` parameter resolves against the declared delegates. When the model names a delegate that isn't declared, the result lists the available ones.

The fresh context has two consequences:

- **The prompt is the entire briefing.** The child does not see the parent's conversation, so a task prompt like "summarize the case" only works if the delegate's instructions or the prompt itself carry everything the child needs. Your parent instructions should tell the model to delegate with complete, self-contained prompts.
- **Tasks run in parallel.** Tool calls in one batch run concurrently, so the model can launch several tasks at once. Five independent checks become five concurrent child conversations, each with its own context window.

Delegates can declare delegates of their own with nested `useSubagent()` calls, up to four levels deep. Child conversations are stored with the instance, so a task interrupted by a crash or redeploy resumes in the same child conversation. See [Durability](/docs/guide/durability/).

## What a subagent inherits

A delegate is isolated from the parent. It inherits the parent's environment:

- The sandbox and its tools (`read`, `write`, `edit`, `bash`).
- Workspace skills discovered from the working directory.
- The parent's model and reasoning effort, unless the delegate's agent function calls `useModel()`.
- The root agent's [Pi extensions](/docs/guide/agent-hooks/#pi-extensions) mounted with `useExtension()`, so a hook that guards a tool, such as a `beforeTool` check on `bash`, applies inside delegates too. A [harness tool](/docs/guide/tools/#harness-tools) with `sandbox: true` selects them for its prompts the same way.

It inherits nothing from the parent's conversation: no history, instructions, tools, skills, subagents, persistent state, or initial data. Everything else comes from the delegate's own render, meaning the instructions it returns and the tools and skills its agent function mounts:

```ts title="src/agents/triage.ts"
'use agent';
import { useModel, useSkill, useSubagent, useTool } from '@flue/runtime';
import { searchIssues } from '../tools/search-issues.ts';
import reproduceSkill from '../skills/reproduce/SKILL.md';

function Reproducer() {
  useTool(searchIssues);
  useSkill(reproduceSkill);
  return 'You reproduce one reported issue. Write your findings to report.md.';
}

export function Triage() {
  useModel('anthropic/claude-sonnet-4-6');
  useSubagent({
    name: 'reproducer',
    description: 'Sets up the reproduction for one issue and writes report.md.',
    agent: Reproducer,
  });
  return 'Investigate the reported issue. Delegate the reproduction to the `reproducer` subagent.';
}
```

Because parent and child share a sandbox, files work well for hand-off: `Reproducer` writes `report.md`, and the parent reads it after the task returns.

Inside a delegate's render, `useTool()`, `useSkill()`, `useInstruction()`, `useModel()`, custom hooks, and nested `useSubagent()` compose as usual. The instance-scoped hooks throw: `usePersistentState()` and `useSandbox()`, because state belongs to the parent instance and delegates share its environment; and the client-facing hooks (`useDataWriter()`, the event hooks, and `useDispatch()`). The [Agent Hooks API](/docs/reference/agent-hooks-api/) lists the full contract.

## The delegate's model

A delegate runs on the model of the conversation that delegates to it, unless its agent function calls `useModel()`. A common pattern is routing a delegate to a cheaper model, since a classification step that runs on every ticket doesn't need the parent's model:

```ts title="src/subagents/issue-classifier.ts"
import { useModel } from '@flue/runtime';

function IssueClassifier() {
  useModel('anthropic/claude-haiku-4-5', { thinkingLevel: 'low' });
  return 'Return the likely product area and urgency for the reported issue.';
}
```

A delegate's `useModel()` sets its model, `thinkingLevel`, and `maxTurns`, the same way a root agent's does, so the same agent function works as a root agent or as a delegate. `compaction`, `stream`, and `retry` are settings of the whole instance and come from the root agent; a delegate's `useModel()` that sets them throws.

## The general-purpose delegate

To fan work out into fresh contexts without defining a specialist, Flue ships `generalSubagent`, a ready-made blank delegate:

```ts title="src/agents/researcher.ts"
'use agent';
import { generalSubagent, useModel, useSubagent } from '@flue/runtime';

export function Researcher() {
  useModel('anthropic/claude-sonnet-4-6');
  useSubagent(generalSubagent);
  return 'Answer questions about this codebase. Fan independent research out to the `flue-general` subagent, one question per task.';
}
```

`generalSubagent` mounts under the name `flue-general`. Its agent function is empty, so the child gets the shared environment (sandbox tools, workspace skills, and the parent's model) and no instructions, tools, or skills of its own. Everything it knows comes from the task prompt, so prompts to it must be complete briefings. Mount it explicitly when an agent should be able to fan out.

## Share a subagent across agents

A delegate that several agents mount belongs in its own module, defined once with `defineSubagent()` and exported:

```ts title="src/subagents/issue-classifier.ts"
import { defineSubagent } from '@flue/runtime';

function IssueClassifier() {
  return 'Return the likely product area and urgency for the reported issue.';
}

export const issueClassifier = defineSubagent({
  name: 'issue_classifier',
  description: 'Classifies support issues for routing.',
  agent: IssueClassifier,
});
```

Like `defineTool(...)`, `defineSubagent(...)` is a typing helper. It validates the definition at module load, before the first render, and returns it frozen. Mount the exported definition from any agent:

```ts title="src/agents/support.ts"
'use agent';
import { useModel, useSubagent } from '@flue/runtime';
import { issueClassifier } from '../subagents/issue-classifier.ts';

export function Support() {
  useModel('anthropic/claude-sonnet-4-6');
  useSubagent(issueClassifier);
  return 'Handle the support ticket. Classify it with the `issue_classifier` subagent first.';
}
```

## When to use a subagent

Subagents are most useful when:

- Exploratory work, such as research, codebase exploration, or log analysis, would fill the parent's context and produces a short answer.
- One phase of a task needs different instructions, tools, or skills than the rest of the conversation.
- Independent pieces of work can run in parallel, each in its own context window.
- A class of work should run on a different model or reasoning effort than the parent.

A [tool](/docs/guide/tools/) is a bounded function your application code runs, and it fits deterministic work. A [harness tool](/docs/guide/tools/#harness-tools) can make bare model calls, with the sandbox's tools at most; a model call that needs instructions, skills, or tools of its own is a subagent's job. A [skill](/docs/guide/skills/) adds instructions and resources to the current agent, and it fits when the agent needs guidance without isolation. A subagent has no instance id, persistent state, or address of its own. When another part of your system should message an agent over time, register a real agent and [`dispatch()`](/docs/guide/building-agents/#dispatch) to it.

## Next steps

- [Agent Hooks API](/docs/reference/agent-hooks-api/): the full contract for `useSubagent`, `defineSubagent`, and `generalSubagent`.
- [Agent Hooks](/docs/guide/agent-hooks/): the hook model that delegates compose with.
- [Tools](/docs/guide/tools/) and [Skills](/docs/guide/skills/): the primitives for work that doesn't need isolation.
- [Sandboxes](/docs/guide/sandboxes/): the shared environment parent and child work in.
- [Durability](/docs/guide/durability/): how interrupted tasks recover.
