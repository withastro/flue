---
name: flue
description: Use when building, debugging, reviewing, or documenting Flue agents, workflows, channels, skills, tools, sandboxes, targets, routing, persistence, observability, or CLI usage; routes coding agents to version-matched Flue documentation through the CLI.
---

# Flue

Use `flue docs` to read the documentation bundled with the installed `@flue/cli` version. Choose relevant paths from the catalog below and run `flue docs read <path>`. If no catalog entry matches your task, run `flue docs search <query>`, then read the most relevant result with `flue docs read <path>`.

For example, `flue docs search "durability"` searches with the query `durability`. If it returns the path `guide/durability`, run `flue docs read guide/durability` to read that page.

## Documentation Catalog

<!-- flue-docs-catalog:start -->

```text
cli/add -- flue add
  Reference for fetching blueprint implementation guides.
cli/docs -- flue docs
  Browse the documentation bundled with the Flue CLI. List every page, print one as markdown, or search the full text.
cli/init -- flue init
  Reference for scaffolding a new Flue project, interactively or with flags.
cli/overview -- CLI
  The flue command-line interface. Invocation, command catalog, and global flags.
cli/run -- flue run
  Reference for running one agent module locally, transport-free, from the command line.
cli/update -- flue update
  Reference for fetching a blueprint guide that brings an existing integration up to the current version.
ecosystem/channels/discord -- Discord
ecosystem/channels/github -- GitHub
ecosystem/channels/google-chat -- Google Chat
ecosystem/channels/intercom -- Intercom
ecosystem/channels/linear -- Linear
ecosystem/channels/messenger -- Facebook Messenger
ecosystem/channels/notion -- Notion
ecosystem/channels/resend -- Resend
ecosystem/channels/salesforce-marketing-cloud -- Salesforce Marketing Cloud
ecosystem/channels/shopify -- Shopify
ecosystem/channels/slack -- Slack
ecosystem/channels/stripe -- Stripe
ecosystem/channels/teams -- Microsoft Teams
ecosystem/channels/telegram -- Telegram
ecosystem/channels/twilio -- Twilio
ecosystem/channels/whatsapp -- WhatsApp
ecosystem/channels/zendesk -- Zendesk
ecosystem/deploy/aws -- Deploy Agents on AWS
ecosystem/deploy/cloudflare -- Deploy to Cloudflare
ecosystem/deploy/docker -- Deploy Agents with Docker
ecosystem/deploy/fly -- Deploy Agents on Fly.io
ecosystem/deploy/github-actions -- Build Agents for GitHub Actions
ecosystem/deploy/gitlab-ci -- Build Agents for GitLab CI/CD
ecosystem/deploy/node -- Deploy Agents on Node.js
ecosystem/deploy/railway -- Deploy Agents on Railway
ecosystem/deploy/render -- Deploy Agents on Render
ecosystem/deploy/sst -- Deploy Agents on SST
ecosystem/sandboxes/boxd -- boxd
ecosystem/sandboxes/cloudflare -- Cloudflare Sandbox
ecosystem/sandboxes/daytona -- Daytona
ecosystem/sandboxes/e2b -- E2B
ecosystem/sandboxes/exedev -- exe.dev
ecosystem/sandboxes/islo -- islo
ecosystem/sandboxes/mirage -- Mirage
ecosystem/sandboxes/modal -- Modal
ecosystem/sandboxes/vercel -- Vercel Sandbox
ecosystem/tooling/jetty -- Jetty
ecosystem/tooling/vitest-evals -- Vitest Evals
guide/agent-hooks -- Agent Hooks
  Compose an agent's capabilities, including its model, tools, skills, state, and lifecycle, with Flue's hook primitives.
guide/building-agents -- Agents
  Create an agent, configure its capabilities, and send it messages over time.
guide/calling-agents -- Calling Agents
  Call agents from your Flue application, from a Node.js service, or from another Cloudflare Worker, with the same…
guide/channels -- Channels
  Receive verified provider events into agent conversations, and reply through the provider's own SDK.
guide/cloudflare-target -- Cloudflare
  Understand the Cloudflare-specific runtime behavior and APIs for Flue applications.
guide/database -- Database
  Configure where Flue stores agent instances on Node.js, from the in-memory default to SQLite and custom backends.
guide/deploy -- Deploy
  Build your Flue application into a deployable artifact and ship it to the Node.js or Cloudflare target.
guide/durability -- Durability
  What survives crashes, restarts, and redeploys, and how interrupted agent work resumes.
guide/evals -- Evals
  Test agent behavior by running an agent against a live model and asserting on what it does.
guide/getting-started -- Getting Started
  Set up a Flue project automatically or create your first agent manually.
guide/mcp -- MCP
  Connect agents to remote MCP servers and mount their tools.
guide/migration -- Migration Guide
  Upgrade a Flue 2 application to Flue 3, covering storage, tools, sandboxes, channels, the SDK and wire protocol, and…
guide/models -- Models
  Choose, tune, and connect the LLM that powers your agent with the useModel hook.
guide/node-target -- Node.js
  Understand the Node.js-specific runtime behavior and APIs for Flue applications.
guide/observability -- Observability
  Report background failures, read logs, track token usage, and inspect what an agent instance is doing.
guide/project-layout -- Project Layout
  Understand the source files and generated output in a Flue project.
guide/react -- React
  Build React interfaces for live agent conversations.
guide/routing -- Routing
  Expose agents from your own server. Mount them in app.ts, connect with the Flue Agent SDK, and protect the mount.
guide/sandboxes -- Sandboxes
  Give your agent a workspace, the filesystem and shell where it reads, writes, and runs commands.
guide/schedules -- Schedules
  Deliver input to your agents on a cron schedule, on Node.js and Cloudflare.
guide/skills -- Skills
  Teach agents reusable expertise with progressively disclosed instructions and supporting files.
guide/subagents -- Subagents
  Delegate focused work to isolated child agents with useSubagent, defineSubagent, and the built-in generalSubagent.
guide/tools -- Tools
  Give agents the ability to call your application code and act on external systems.
guide/why-flue -- Why Flue?
  Build autonomous AI agents with a programmable TypeScript harness, and run them anywhere.
guide/workflows -- Workflows
  Drive agents from programs, including one-shot CLI runs and CI jobs, standalone scripts, the SDK, and durable workflows.
reference/agent-api -- Agent API
  Agent functions and statics, dispatch(), init(), start(), onReport(), HTTP routing, the harness, and the defineTool,…
reference/agent-behavior -- Agent Behavior
  The tools, prompt sections, message handling, context management, and limits a Flue agent runs with.
reference/agent-hooks-api -- Agent Hooks API
  Every hook callable during an agent render, from useModel to the lifecycle hooks, and the render contract that governs…
reference/configuration -- Configuration
  Reference for the flue.config file, the flue() Vite plugin and its option merging, target detection, and how vite dev,…
reference/data-persistence-api -- Data Persistence API
  The FlueStorage contract, InstanceAddress, the built-in memory(), sqlite(), and jsonl() storages, and Pi's storage…
reference/errors -- Errors Reference
  Every error class exported by @flue/runtime, in alphabetical order.
reference/http-protocol -- HTTP Protocol
  The HTTP wire protocol for one agent instance. The protocol version, delivery, the Pi conversation view and its watch…
reference/provider-api -- Provider API
  Reference for the providers config, setProvider(), model resolution, and the Cloudflare AI binding provider in…
reference/sandbox-api -- Sandbox Adapter API
  The contract for building a sandbox adapter. SandboxFactory, ExecutionEnv, SandboxDriver, sandboxFromDriver(), bash(),…
sdk/conversation-messages -- conversationMessages(...)
  Projecting a Flue instance's Pi conversation view into display messages. conversationMessages() and the message types.
sdk/create-conversation -- createConversation(...)
  A framework-agnostic store for one agent instance's live conversation and its history. createConversation(),…
sdk/create-flue-client -- createFlueClient(...)
  Constructing a Flue Agent SDK client. URL resolution, fetch override, headers, and token.
sdk/errors -- Errors
  The Flue Agent SDK error classes, FlueApiError and FlueProtocolError, and the client's construction error.
sdk/flue-client -- FlueClient
  The Flue Agent SDK client for one agent instance. dispatch(), read(), abortSubmission(), abort(), view(), watch(),…
sdk/overview -- Flue Agent SDK
  The Flue Agent SDK (@flue/sdk) connects to a mounted agent instance from browsers, Node.js services, and other…
sdk/use-flue-agent -- useFlueAgent(...)
  The @flue/react hook that follows one agent instance's conversation and sends messages into it.
```

<!-- flue-docs-catalog:end -->
