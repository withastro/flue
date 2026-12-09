---
title: flue add
description: Reference for fetching blueprint implementation guides.
lastReviewedAt: 2026-07-21
---

## Synopsis

```bash
flue add [<kind> <name|url>] [--print]
```

## Description

`flue add` fetches a blueprint, a Markdown implementation guide that a coding agent follows to build an integration into the project. The command prints the guide and installs nothing. With no arguments it lists every available blueprint on stderr. An unknown blueprint name prints that kind's catalog on stderr and exits `1`.

When a coding agent invokes the command (detected from environment markers) or `--print` is passed, the guide's Markdown is written to stdout. From a plain shell without `--print`, instructions for piping it to a coding agent print on stderr instead. Blueprints are fetched at run time from `https://flueframework.com/cli/blueprints/`, or from `https://beta.flueframework.com/cli/blueprints/` when the CLI is a prerelease version (such as `3.0.0-beta.2`), with a 30-second timeout.

[`flue update`](/docs/cli/update/) fetches the same guide for upgrading an existing integration.

## Arguments

| Argument      | Description                                                                                                                                                                                                                                                                                                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<kind>`      | The integration category: `channel`, `database`, `sandbox`, or `tooling`. Required with a name.                                                                                                                                                                                                                                                                               |
| `<name\|url>` | A blueprint name or package alias, matched case-insensitively within the kind (`slack`, `daytona`, `@vercel/sandbox`; run `flue add` with no arguments for the catalog), or an absolute URL to provider documentation. A URL selects the kind's build-from-scratch guide with the URL as the coding agent's starting point. `database` has only the build-from-scratch guide. |

## Options

| Option    | Description                                                                  |
| --------- | ---------------------------------------------------------------------------- |
| `--print` | Write the blueprint Markdown to stdout regardless of coding-agent detection. |

## Examples

```bash
# List every available blueprint
flue add

# Add a Slack channel with Claude Code
flue add channel slack --print | claude

# Build a channel from scratch, starting the agent from a provider docs URL
flue add channel https://developers.notion.com/reference/webhooks --print | codex

# Build a database adapter from a driver's documentation
flue add database https://github.com/porsager/postgres --print | claude
```
