---
{
  "kind": "channel",
  "version": 1,
  "website": "https://github.com"
}
---

# Add a GitHub Channel to Flue

You are an AI coding agent adding verified GitHub webhook ingress and
application-owned GitHub API behavior to a Flue project.

## Inspect the project

Read local instructions, detect the package manager and target, and select the
first existing source root: `<root>/.flue/`, then `<root>/src/`, then
`<root>/`. Inspect existing agents, `app.ts` (the application's route map),
environment types, secret conventions, and
whether the application responds to issue comments, pull-request conversation
comments, inline review comments, opened issues, or another verified delivery.

Install the official `@octokit/rest@^22.0.1` SDK with the project's package
manager, and `@octokit/webhooks-types` as a development dependency for typed
payloads. Install `hono` and `valibot` as direct dependencies if the project
does not already have them. Do not add a generic GitHub tool collection.

## Create the channel

Create `<source-dir>/channels/github.ts`. The channel is a plain Hono sub-app:
it verifies GitHub's `X-Hub-Signature-256` header with Web Crypto and calls
`dispatch()`. Adapt the imported agent and dispatched message to the
application, but keep the verification code intact:

```ts
// flue-blueprint: channel/github@1
import type { IssueCommentEvent, PullRequestReviewCommentEvent } from '@octokit/webhooks-types';
import { defineTool, dispatch } from '@flue/runtime';
import { Octokit } from '@octokit/rest';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';

export const client = new Octokit({
  auth: process.env.GITHUB_TOKEN,
});

export const github = new Hono();

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const encoder = new TextEncoder();

// Path: /channels/github/webhook
github.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
  // Configure the webhook's content type as application/json.
  if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyGitHubSignature(c.req.header('x-hub-signature-256'), body))) {
    return c.body(null, 401);
  }

  const payload = parseJson(body);
  const name = c.req.header('x-github-event');
  const deliveryId = c.req.header('x-github-delivery');
  if (!isRecord(payload) || !name || !deliveryId) return c.body(null, 400);
  if (name === 'ping') return c.body(null, 200);

  // `name` is the X-GitHub-Event value. Filtering is application policy:
  // subscribe to the events you want in GitHub and branch here.
  if (name === 'issue_comment' && payload.action === 'created') {
    const { repository, issue, comment, sender, installation } = payload as IssueCommentEvent;
    const issueRef = {
      owner: repository.owner.login,
      repo: repository.name,
      issueNumber: issue.number,
    };
    await dispatch(Assistant, {
      id: issueInstanceId(issueRef),
      // Manual redeliveries keep the X-GitHub-Delivery id.
      requestId: deliveryId,
      // Recorded once when this event creates the instance; ignored after.
      initialData: {
        ...issueRef,
        openedBy: issue.user.login,
        title: issue.title,
      },
      message: {
        kind: 'signal',
        type: 'github.issue_comment.created',
        body: comment.body,
        attributes: {
          deliveryId,
          ...(installation === undefined ? {} : { installationId: String(installation.id) }),
          owner: issueRef.owner,
          repo: issueRef.repo,
          issueNumber: String(issueRef.issueNumber),
          sender: sender.login,
          title: issue.title,
          commentId: String(comment.id),
        },
      },
    });
    return c.body(null, 200);
  }

  if (name === 'pull_request_review_comment' && payload.action === 'created') {
    const { repository, pull_request, comment, sender, installation } =
      payload as PullRequestReviewCommentEvent;
    const issueRef = {
      owner: repository.owner.login,
      repo: repository.name,
      issueNumber: pull_request.number,
    };
    await dispatch(Assistant, {
      id: issueInstanceId(issueRef),
      requestId: deliveryId,
      // Recorded once when this event creates the instance; ignored after.
      initialData: {
        ...issueRef,
        openedBy: pull_request.user.login,
        title: pull_request.title,
      },
      message: {
        kind: 'signal',
        type: 'github.pull_request_review_comment.created',
        body: comment.body,
        attributes: {
          deliveryId,
          ...(installation === undefined ? {} : { installationId: String(installation.id) }),
          owner: issueRef.owner,
          repo: issueRef.repo,
          issueNumber: String(issueRef.issueNumber),
          sender: sender.login,
          title: pull_request.title,
          commentId: String(comment.id),
          // Replies attach to the top-level review comment in a thread.
          threadId: String(comment.in_reply_to_id ?? comment.id),
          path: comment.path,
          ...(comment.line === null || comment.line === undefined
            ? {}
            : { line: String(comment.line) }),
        },
      },
    });
    return c.body(null, 200);
  }

  return c.body(null, 200);
});

export function commentOnIssue(ref: { owner: string; repo: string; issueNumber: number }) {
  return defineTool({
    name: 'comment_on_github_issue',
    description: 'Comment on the GitHub issue or pull request bound to this agent.',
    input: v.object({ body: v.pipe(v.string(), v.minLength(1)) }),
    async run({ data }) {
      const result = await client.rest.issues.createComment({
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.issueNumber,
        body: data.body,
      });
      return JSON.stringify({ commentId: result.data.id, url: result.data.html_url });
    },
  });
}

// Pull requests use their issue number, so both share one instance per thread.
function issueInstanceId(ref: { owner: string; repo: string; issueNumber: number }): string {
  return `github:v1:owner:${encodeURIComponent(ref.owner)}:repo:${encodeURIComponent(ref.repo)}:issue:${ref.issueNumber}`;
}

// GitHub signs the raw body with HMAC-SHA256 and sends `sha256=<hex digest>`.
async function verifyGitHubSignature(
  header: string | undefined,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) throw new Error('GITHUB_WEBHOOK_SECRET is not set.');
  const signature = /^sha256=([0-9a-fA-F]{64})$/.exec(header ?? '')?.[1];
  if (!signature) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  // HMAC verify compares the digests in constant time.
  try {
    return await crypto.subtle.verify('HMAC', key, hexToBytes(signature), body);
  } catch {
    return false;
  }
}

function hexToBytes(hex: string) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function mediaType(header: string | undefined): string | undefined {
  return header?.split(';', 1)[0]?.trim().toLowerCase();
}

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
```

The route verifies the exact request bytes before parsing them. Keep the
order: read the raw body, verify, then parse. `bodyLimit` answers `413` for
bodies over GitHub's 25 MiB payload cap. Form-encoded
(`application/x-www-form-urlencoded`) deliveries get `415`, so configure the
webhook content type as `application/json`. GitHub's `ping` delivery, sent
when the webhook is created, gets an empty `200`.

GitHub expects a `2xx` within ten seconds and does not retry failed
deliveries on its own. `dispatch()` returns once the message is durably
admitted, before the agent runs, so the route answers quickly. A manual
redelivery keeps its `X-GitHub-Delivery` id; passing it as `requestId`
makes the redelivery converge on the original submission.

Payloads keep GitHub's field names and nesting, typed by
`@octokit/webhooks-types`. Narrow on the `X-GitHub-Event` name and the
payload's `action` before casting.

## Mount the channel

The channel serves HTTP only where `app.ts` mounts it:

```ts
// app.ts
import { Hono } from 'hono';
import { github } from './channels/github.ts';

const app = new Hono();
app.route('/channels/github', github);

export default app;
```

The `// Path:` comment assumes the conventional `/channels/github` mount; a
different mount path shifts the provider URL accordingly.

For Cloudflare projects, follow the project's existing credential convention.
Flue enables `nodejs_compat`, so `process.env` is supported; typed bindings
from `cloudflare:workers` are also valid when the project prefers them.
Octokit's typed REST request path must execute in workerd under that canonical
configuration, and the completed project must pass its actual Cloudflare
build.

If the user did not ask for issue comments, replace or omit the example tool.
Never let the model choose arbitrary owners, repositories, issue numbers, API
paths, or credentials unless the application has explicitly authorized that.

`initialData` is the instance's creation data: recorded once when the event
creates the instance and ignored afterward, so the route passes it on every
dispatch. It carries the structured issue reference, which the agent reads
with `useInitialData()` instead of parsing the instance id, plus small
instance-constant context like who opened the issue or pull request and its
title. Per-message facts stay on the signal's `attributes`. The instance id
identifies the destination; it is not an authorization capability.

## Wire the agent

Bind the trusted conversation destination inside the agent component:

```ts
'use agent';
import { useInitialData, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';
import { commentOnIssue } from '../channels/github.ts';

const initialDataSchema = v.object({
	owner: v.string(),
	repo: v.string(),
	issueNumber: v.number(),
	openedBy: v.string(),
	title: v.string(),
});

export function Assistant() {
	useModel('anthropic/claude-haiku-4-5');
	const data = useInitialData<v.InferOutput<typeof initialDataSchema>>();
	if (!data) throw new Error('This agent is created by the GitHub channel dispatch.');
	useTool(commentOnIssue(data));
	return `Review the issue and post a concise triage comment when appropriate. "${data.title}" was opened by ${data.openedBy}.`;
}

Assistant.initialData = initialDataSchema;
```

The `initialData` static validates the dispatched `initialData` when the
instance is created; `useInitialData()` returns the parsed value on every
render.

The `'use agent'` directive (the module's first statement) registers the agent
with the application, so `dispatch(...)` from the channel route needs no
`app.ts` mounting. Add
`app.route('/agents/<name>', createAgentRouter(Assistant))` (from
`@flue/runtime/routing`) in `app.ts` only when the agent
should also be reachable over HTTP directly.

The channel-agent import cycle is supported because imported bindings are read
inside route handlers and agent function bodies, never at module scope.

## Credentials and verification

`GITHUB_WEBHOOK_SECRET` verifies inbound webhook bytes.
`GITHUB_TOKEN` authenticates outbound Octokit calls. They serve different
purposes. Follow existing project secret conventions and never invent values.

Point the GitHub webhook URL at the channel's mount path in `app.ts` plus the
route suffix: `/channels/github/webhook` with the conventional mount.
Subscribe to the minimum event set the application handles.

Run the project typecheck and `vite build` for the configured target. Create a
local JSON payload and `X-Hub-Signature-256` HMAC to test success, a changed
body, a missing signature, form-encoded rejection, the issue-comment and
pull-request review-comment variants, `ping`, and the empty `200` for
unhandled events. Exercise one Octokit call through a fake Fetch transport in
workerd. Do not contact GitHub.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-10-16

Initial version.
