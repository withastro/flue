---
title: flue init
description: Reference for scaffolding a new Flue project, interactively or with flags.
lastReviewedAt: 2026-07-21
---

## Synopsis

```bash
flue init [directory] [--target <node|cloudflare>] [--deploy] [--force]
```

## Description

`flue init` scaffolds a Flue project skeleton: `flue.config.ts`, `package.json`, TypeScript setup, a Hello agent, and, depending on the choices, the HTTP server files. Two choices shape the skeleton: the build target (`node` or `cloudflare`) and whether to include the HTTP server setup. Both come from flags when passed and from interactive prompts otherwise. `flue init` writes files only and does not install dependencies; the printed next steps and the generated README begin with the install command.

`[directory]` is resolved from the current working directory, created with its parents when missing, and defaults to the current directory. Its basename, lowercased and restricted to `[a-z0-9-]`, becomes the `package.json` name and, for the Cloudflare target, the Worker name; a basename with no valid characters falls back to `my-flue-app`. Without `--force`, an existing `flue.config.*` in the directory is an error, and a non-empty directory asks for confirmation (an error without a terminal).

## Options

| Option              | Description                                                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--target <target>` | Build target: `node` or `cloudflare`. When omitted, `flue init` prompts for it; without a terminal, omitting it is an error. Any other value is rejected: `Invalid target: "bogus". Supported targets: node, cloudflare`.      |
| `--deploy`          | Include the HTTP server setup (`vite.config.ts`, `src/app.ts`, and the Hono and Vite dependencies). Off by default for the `node` target. The `cloudflare` target always deploys, so `--target cloudflare` implies `--deploy`. |
| `--root <path>`     | Directory to scaffold into; identical to the positional argument. Passing both is rejected: `Pass the directory as an argument or with --root, not both.`                                                                      |
| `--force`           | Scaffold into a non-empty directory without confirmation, and overwrite every skeleton file that already exists. Without `--force`, an existing skeleton file is left alone and reported as "kept existing".                   |

A flag may be passed at most once (`--target may only be passed once.`). Unknown flags, extra positional arguments, and arguments after a bare `--` are rejected.

## Generated files

Every skeleton contains:

- `flue.config.ts`
- `package.json`
- `tsconfig.json`
- `.gitignore`
- `.env`
- `src/agents/hello.ts`
- `AGENTS.md`
- `README.md`
- `vite.config.ts` (`--deploy` only)
- `src/app.ts` (`--deploy` only)
- `src/db.ts` (Node only)
- `src/cloudflare.ts` (Cloudflare only)
- `cloudflare.config.ts` (Cloudflare only)

## Examples

```bash
flue init                                  # prompt for everything, scaffold into the current directory
flue init ./my-agent-app                   # prompt, scaffold into ./my-agent-app (created if missing)
flue init --target node                    # local-run skeleton, no prompts
flue init --target node --deploy           # Node server skeleton
flue init ./bot --target cloudflare        # Cloudflare skeleton (--deploy implied)
flue init --target node --force            # scaffold into a non-empty directory, overwrite existing files
```
