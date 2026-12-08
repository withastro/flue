// flue-blueprint: channel/slack@1
import { defineTool, dispatch } from '@flue/runtime';
import { WebClient } from '@slack/web-api';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { Assistant } from '../agents/assistant.ts';

export const client = new WebClient(process.env.SLACK_BOT_TOKEN);

export const slack = new Hono();

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;
const encoder = new TextEncoder();

// Path: /channels/slack/events
slack.post('/events', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
	if (mediaType(c.req.header('content-type')) !== 'application/json') return c.body(null, 415);
	const body = new Uint8Array(await c.req.arrayBuffer());
	if (!(await verifySlackRequest(c.req.raw.headers, body))) return c.body(null, 401);

	const payload = parseJson(body);
	if (!isRecord(payload) || typeof payload.type !== 'string') return c.body(null, 400);

	// Slack sends this once when the Events API request URL is configured.
	if (payload.type === 'url_verification') {
		if (typeof payload.challenge !== 'string') return c.body(null, 400);
		return c.json({ challenge: payload.challenge });
	}
	if (payload.type !== 'event_callback') return c.body(null, 200);

	const event = payload.event;
	if (typeof payload.event_id !== 'string' || !isRecord(event) || typeof event.type !== 'string') {
		return c.body(null, 400);
	}

	switch (event.type) {
		case 'app_mention': {
			const teamId = String(payload.team_id);
			const channelId = String(event.channel);
			const threadTs = String(event.thread_ts ?? event.ts);
			await dispatch(Assistant, {
				id: `slack:v1:${encodeURIComponent(teamId)}:${encodeURIComponent(channelId)}:${encodeURIComponent(threadTs)}`,
				// Slack retries unacknowledged events with the same event_id.
				requestId: payload.event_id,
				// Recorded once when this event creates the instance; ignored after.
				initialData: {
					channelId,
					threadTs,
					...(typeof event.user === 'string' ? { startedBy: event.user } : {}),
					startedAt: new Date(Number(event.ts) * 1000).toISOString(),
				},
				message: {
					kind: 'signal',
					type: 'slack.app_mention',
					body: String(event.text ?? ''),
					attributes: { eventId: payload.event_id },
				},
			});
			return c.body(null, 200);
		}
		default:
			return c.body(null, 200);
	}
});

export function replyInThread(ref: { channelId: string; threadTs: string }) {
	return defineTool({
		name: 'reply_in_slack_thread',
		description: 'Reply in the Slack thread bound to this agent.',
		input: v.object({ text: v.pipe(v.string(), v.minLength(1)) }),
		async run({ data }) {
			const result = await client.chat.postMessage({
				channel: ref.channelId,
				thread_ts: ref.threadTs,
				text: data.text,
			});
			return JSON.stringify({
				...(result.channel === undefined ? {} : { channel: result.channel }),
				...(result.ts === undefined ? {} : { ts: result.ts }),
			});
		},
	});
}

// Slack signs `v0:{X-Slack-Request-Timestamp}:{raw body}` with HMAC-SHA256 and
// sends `v0=<hex digest>` in X-Slack-Signature.
async function verifySlackRequest(headers: Headers, body: Uint8Array): Promise<boolean> {
	const secret = process.env.SLACK_SIGNING_SECRET;
	if (!secret) throw new Error('SLACK_SIGNING_SECRET is not set.');
	const timestamp = headers.get('x-slack-request-timestamp');
	const signature = /^v0=([0-9a-fA-F]{64})$/.exec(headers.get('x-slack-signature') ?? '')?.[1];
	if (timestamp === null || !/^\d+$/.test(timestamp) || !signature) return false;
	if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > MAX_SIGNATURE_AGE_SECONDS) {
		return false;
	}
	const prefix = encoder.encode(`v0:${timestamp}:`);
	const signed = new Uint8Array(prefix.byteLength + body.byteLength);
	signed.set(prefix);
	signed.set(body, prefix.byteLength);
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['verify'],
	);
	// HMAC verify compares the digests in constant time.
	try {
		return await crypto.subtle.verify('HMAC', key, hexToBytes(signature), signed);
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
