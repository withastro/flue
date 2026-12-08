---
title: Skills
description: Teach agents reusable expertise with progressively disclosed instructions and supporting files.
lastReviewedAt: 2026-07-21
---

A **skill** packages reusable expertise, written as markdown instructions with optional supporting files, that an agent loads only when it needs it. A [tool](/docs/guide/tools/) runs application code, and a skill teaches a procedure.

Skills follow the open [Agent Skills](https://agentskills.io) format, so a skill written for Flue works in other harnesses that support the format, and third-party skills work in your agents unchanged.

This guide covers authoring skill directories, importing and mounting skills, inline skills, activation, supporting files, and skills discovered in a workspace.

## What is a skill?

Every skill has three parts:

- **`name`** is a short identifier (`refunds`, `review-pr`) the model uses to activate it.
- **`description`** is one or two sentences stating what the skill does _and when to use it_. It is the only part the model always sees, so the model decides whether to use the skill from it alone.
- **`instructions`** is the full procedure, loaded only on activation.

A skill may also carry **supporting files**, such as checklists, templates, and reference documents, that stay unloaded until the model reads one.

Skills are **progressively disclosed**. Each mounted skill adds one catalog line (name and description) to the system prompt, and nothing more until the model decides the task matches. The model then activates the skill, receives the full instructions, and reads supporting files only as needed. An agent can carry dozens of skills without sending their content on every request.

## Author a skill directory

A skill on disk is a directory containing a `SKILL.md` file. The frontmatter holds the name and description, and the markdown body is the instructions. Anything else in the directory becomes a supporting file:

```text
src/skills/refunds/
├─ SKILL.md        # frontmatter + instructions
└─ POLICY.md       # supporting file, loaded only if read
```

```markdown title="src/skills/refunds/SKILL.md"
---
name: refunds
description: Process a customer refund request end-to-end. Use when a customer asks for a refund or disputes a charge.
---

Follow this procedure for every refund request:

1. Confirm the order ID and the reason for the refund.
2. Read `POLICY.md` and check the eligibility rules for that reason.
3. If eligible, issue the refund with the `issue_refund` tool and confirm the amount to the customer.
4. If not eligible, explain which rule applies and offer the alternatives listed in the policy.
```

The model reads the description when deciding whether the skill applies, so state the capability and the trigger ("Use when…"). Keep `SKILL.md` focused on the procedure, and move bulky reference material into supporting files the instructions point at.

### Frontmatter fields

Flue validates every `SKILL.md` against the [Agent Skills specification](https://agentskills.io/specification), whether the skill is imported or discovered in a workspace:

- `name` (required) uses lowercase letters, numbers, and hyphens, with no leading, trailing, or consecutive hyphens. It is at most 64 characters and must match the skill directory name.
- `description` (required) is non-empty and at most 1024 characters. It tells the agent what the skill does and when to use it.
- `license` (optional) is informational only.
- `compatibility` (optional) is at most 500 characters and informational only.
- `metadata` (optional) is a string-to-string mapping that Flue does not interpret.
- `allowed-tools` (optional) is accepted and not enforced. The field is experimental in the Agent Skills spec, and Flue carries it for compatibility without acting on it.

> **Security note:** `allowed-tools` lists the tools a skill author expects to use. It does not restrict what the skill can call, so enforce authorization in your own tools and [approval gates](/docs/guide/tools/#approval-gates).

Unknown frontmatter fields are ignored, so skills that carry extra host-specific fields still load. The spec's [`skills-ref` validator](https://github.com/agentskills/agentskills/tree/main/skills-ref) flags unknown fields if you want stricter authoring checks.

## Import and mount a skill

Import the `SKILL.md` file by its module specifier, like any other module. At build time, Flue recognizes the import, validates the frontmatter, and packages the entire directory with your application. The import's value is a typed `SkillReference`. Mount it with the `useSkill` hook:

```ts title="src/agents/support-agent.ts"
'use agent';
import { useModel, useSkill } from '@flue/runtime';
import refunds from '../skills/refunds/SKILL.md';

export function SupportAgent() {
  useModel('anthropic/claude-haiku-4-5');
  useSkill(refunds);
  return 'Answer customer support questions clearly and accurately.';
}
```

The import is the declaration, with no separate registration step or runtime file copying, and it works everywhere your project builds: the dev server, `vite build`, and `flue run`. Type declarations for `SKILL.md` and `.md` imports ship with `@flue/runtime`, and in dev, editing any file in the skill directory picks up the change automatically.

An import from a package works the same way:

```ts
import review from '@acme/review-skills/review/SKILL.md';
```

The package must publish `SKILL.md` and its supporting files. If it defines package exports, it must export the imported `SKILL.md` subpath.

Skill imports follow these rules:

- Skill imports must be **static**. A dynamic `import('./skills/x/SKILL.md')` is a build error.
- Each skill name mounts **once per render**. Mounting the same name twice throws.
- Packaging skips repository noise (`node_modules`, `.git`, `dist`, and similar), warns on files over 1MB, and **refuses to package secrets**: `.env` files, private keys, credential stores, and symbolic links are build errors.

Mounts can be conditional, like every resource hook. Gate `useSkill(...)` on [persistent state](/docs/guide/agent-hooks/#persisted-state) to unlock a skill mid-conversation. A catalog change is recorded in the conversation at the point it happens, so only the change is sent to the model.

## Inline skills with `defineSkill`

When the content is short, generated, or assembled from data, declare the skill in code with `defineSkill(...)`:

```ts title="src/skills/escalation.ts"
import { defineSkill } from '@flue/runtime';

export const escalation = defineSkill({
  name: 'escalation',
  description:
    'Escalate an unresolved case to a human specialist. Use when the customer asks for a human or the issue is out of scope.',
  instructions:
    'Summarize the case so far, tag the conversation with the escalation reason, and hand off with the `escalate_case` tool.',
});
```

Pass the result to `useSkill(escalation)` exactly like an import. A definition is equivalent to a skill directory: `instructions` is the `SKILL.md` body, and an optional `files` map carries supporting resources keyed by relative path:

```ts
const reviewSkill = defineSkill({
  name: 'review-pr',
  description: 'Review a pull request against the team checklist. Use when asked to review code.',
  instructions: 'Read CHECKLIST.md, then review the diff against every item.',
  files: { 'CHECKLIST.md': checklistText },
});
```

`defineSkill` validates the definition and packages it into a `SkillReference`, the same value a `SKILL.md` import produces. Skill files are text: a file that is not a string throws, and a binary file in a `SKILL.md` skill directory fails the build. Keep images and other binary assets in the agent's sandbox.

`defineSkill` also converts markdown that isn't named `SKILL.md`. A bare `.md` import loads as a plain string with nothing packaged, so pass it through `defineSkill` to make it a skill:

```ts
import { defineSkill } from '@flue/runtime';
import runbook from './incident-runbook.md'; // plain markdown text

export const incidents = defineSkill({
  name: 'incidents',
  description:
    'Run the incident response procedure. Use when an outage or security event is reported.',
  instructions: runbook,
});
```

`useSkill(...)` also accepts a definition object written directly in the call, with the same validation. See the [Agent API reference](/docs/reference/agent-api/) for every `SkillDefinition` field and constraint.

## How activation works

Mounted skills appear in the system prompt's skills catalog, one line each with the name and description. Alongside it, the runtime provides an `activate_skill` tool. When the model judges that a task matches a skill's description, it calls the tool with the skill's name and receives the full instructions as the tool result.

Because instructions arrive as a tool result, the system prompt stays the same when a skill activates, and the provider's cached prompt prefix survives. Activating an unknown name returns a result that lists the skills that are available.

Because activation is a tool call, your instructions can direct it:

```ts
useSkill(refunds);
return 'Activate the `refunds` skill before handling any refund request.';
```

Skills belong to the agent's conversation. A [harness tool](/docs/guide/tools/#harness-tools)'s `harness.prompt(...)` runs in a separate, bare scratch conversation without the skill catalog. Pass any procedure that call needs in its prompt text, or give the work to a [subagent](/docs/guide/subagents/) that mounts the skill.

For content the agent should always have, use instructions instead of a skill: import the markdown as a string and add it to your instructions, or pass it to `useInstruction(...)`.

## Supporting files at runtime

A packaged skill's supporting files are part of your application bundle, and nothing is copied into the sandbox. When a mounted skill carries supporting files, the runtime adds a `read_skill_resource` tool that serves each file read-only. The activation result lists every resource by its path relative to the skill directory, the form relative links in `SKILL.md` already use, and the model passes that path to the tool.

The same bundle serves the same files on your laptop, in Node.js, and on Cloudflare, with no per-environment filesystem setup, and an agent cannot edit its own skill content.

## Workspace skills

An agent with a [sandbox](/docs/guide/sandboxes/) also discovers skills from its workspace. For each message the agent receives, the runtime scans `.agents/skills/` in the sandbox's working directory, and every valid `<name>/SKILL.md` it finds joins the catalog alongside your declared skills, with no import or `useSkill(...)` call:

```text
<cwd>/.agents/skills/
└─ greet/
   └─ SKILL.md
```

Workspace skills stay in the workspace. Their instructions are read from disk at activation time, so edits are picked up during a conversation, and their supporting files are ordinary workspace files the model reads directly. A malformed workspace `SKILL.md` is skipped with a warning. Imported skills are validated strictly at build time. When a workspace skill has the same name as a declared skill, the declared skill wins and Flue logs a warning.

The runtime also reads `AGENTS.md` and `CLAUDE.md` from the sandbox's working directory and adds their contents to the system prompt as project instructions.

Use workspace skills when the expertise ships with the workspace, such as a repository checkout, CI environment, or prepared workspace with its own conventions for any agent that works in it. Use declared skills when the expertise belongs to your application.

## Next steps

- [Agent Skills specification](https://agentskills.io/specification): the full `SKILL.md` format, shared across compatible harnesses.
- [Agent Hooks](/docs/guide/agent-hooks/): how `useSkill` composes with the rest of an agent's capabilities.
- [Agent Hooks API](/docs/reference/agent-hooks-api/): the full contract for `useSkill`, `defineSkill`, and `SkillDefinition`.
- [Tools](/docs/guide/tools/): executable application capabilities.
- [Subagents](/docs/guide/subagents/): delegate a whole procedure to a specialist agent.
- [Sandboxes](/docs/guide/sandboxes/): the workspace where workspace skills are discovered.
