# Slack channel example

A Slack channel written as a plain Hono route, following the
[`channel--slack` blueprint](../../blueprints/channel--slack.md) (scaffold the
same code into your own project with `flue add channel slack`).

`src/channels/slack.ts` verifies Slack's request signature over the raw body
with Web Crypto, answers Slack's URL verification challenge, and dispatches
each `app_mention` to the `Assistant` agent with a thread-derived instance id.
`src/app.ts` mounts it at `/channels/slack`, so the Events API request URL is
`/channels/slack/events`.

`SLACK_SIGNING_SECRET` verifies inbound requests and `SLACK_BOT_TOKEN`
authenticates the `reply_in_slack_thread` tool's Web API calls. Builds and
type checks do not require live credentials.

The agent is dispatch-only: it is registered by its `'use agent'` directive
and has no direct HTTP route. The instance id identifies the thread; it is not
an authorization capability.
