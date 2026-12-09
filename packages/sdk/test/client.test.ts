import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFlueClient, FlueApiError, FlueProtocolError } from '../src/client.ts';

/** A fetch that answers from a queue and records each request. */
function fakeFetch(responses: ((request: Request) => Response | Promise<Response>)[]) {
	const requests: Request[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		requests.push(request);
		const respond = responses.shift();
		if (!respond) throw new Error(`unexpected request ${request.method} ${request.url}`);
		return respond(request);
	};
	return { fetchImpl, requests };
}

function sse(frames: string[]): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const frame of frames) controller.enqueue(encoder.encode(frame));
			controller.close();
		},
	});
	return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

const view = {
	conversation: { id: 1 },
	entries: [],
	docs: { 'pi.inbox': { items: [] } },
};

describe('createFlueClient()', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	describe('read()', () => {
		it('holds the request and retries until the submission settles when it is pending', async () => {
			const reply = { submissionId: 3, status: 'done', text: 'done', data: {} };
			const { fetchImpl, requests } = fakeFetch([
				() => Response.json({ submissionId: 3, status: 'queued' }, { status: 202 }),
				() => Response.json(reply),
			]);
			const client = createFlueClient({
				url: 'https://flue.test/agents/hello/inst-1',
				fetch: fetchImpl,
			});

			await expect(client.read(3)).resolves.toEqual(reply);
			expect(requests.map((request) => request.url)).toEqual([
				'https://flue.test/agents/hello/inst-1/submissions/3?wait=30',
				'https://flue.test/agents/hello/inst-1/submissions/3?wait=30',
			]);
		});
	});

	describe('watch()', () => {
		it('re-attaches for the current view when the stream drops', async () => {
			vi.useFakeTimers();
			const later = {
				...view,
				docs: { 'pi.inbox': { items: [{ id: 1, mode: 'steer', content: [] }] } },
			};
			const { fetchImpl, requests } = fakeFetch([
				() => sse([`event: view\ndata: ${JSON.stringify(view)}\n\n`]),
				() => sse([`event: view\ndata: ${JSON.stringify(later)}\n\n`]),
			]);
			const client = createFlueClient({
				url: 'https://flue.test/agents/hello/inst-1',
				fetch: fetchImpl,
			});
			const controller = new AbortController();
			const batches: unknown[] = [];

			const consumed = (async () => {
				for await (const current of client.watch({ signal: controller.signal })) {
					batches.push(current);
					if (batches.length === 2) controller.abort();
				}
			})();
			await vi.waitFor(() => expect(batches).toHaveLength(1));
			await vi.advanceTimersByTimeAsync(1_000);
			await consumed;

			expect(batches).toEqual([view, later]);
			expect(requests).toHaveLength(2);
		});

		it('re-attaches with backoff when the server answers 503 while restarting', async () => {
			vi.useFakeTimers();
			const { fetchImpl, requests } = fakeFetch([
				() => sse([`event: view\ndata: ${JSON.stringify(view)}\n\n`]),
				() =>
					Response.json(
						{ error: { type: 'runtime_unavailable', message: 'Unavailable.', details: '' } },
						{ status: 503 },
					),
				() => sse([`event: view\ndata: ${JSON.stringify(view)}\n\n`]),
			]);
			const client = createFlueClient({
				url: 'https://flue.test/agents/hello/inst-1',
				fetch: fetchImpl,
			});
			const controller = new AbortController();
			const batches: unknown[] = [];

			const consumed = (async () => {
				for await (const current of client.watch({ signal: controller.signal })) {
					batches.push(current);
					if (batches.length === 2) controller.abort();
				}
			})();
			await vi.waitFor(() => expect(batches).toHaveLength(1));
			await vi.advanceTimersByTimeAsync(1_000);
			expect(requests).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(2_000);
			await consumed;

			expect(batches).toEqual([view, view]);
			expect(requests).toHaveLength(3);
		});

		it('throws a FlueApiError when the instance does not exist', async () => {
			const { fetchImpl } = fakeFetch([
				() =>
					Response.json(
						{
							error: {
								type: 'agent_instance_not_found',
								message: 'No such instance.',
								details: '',
							},
						},
						{ status: 404 },
					),
			]);
			const client = createFlueClient({
				url: 'https://flue.test/agents/hello/inst-1',
				fetch: fetchImpl,
			});

			const error = await (async () => {
				for await (const _ of client.watch()) {
					// unreachable
				}
			})().catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(FlueApiError);
			expect(error).toMatchObject({ status: 404, type: 'agent_instance_not_found' });
		});
	});

	describe('protocol version', () => {
		it('throws a FlueProtocolError when the server answers a different protocol version', async () => {
			const { fetchImpl, requests } = fakeFetch([
				() =>
					Response.json({ submissionId: 1 }, { status: 202, headers: { 'flue-protocol': '2' } }),
			]);
			const client = createFlueClient({
				url: 'https://flue.test/agents/hello/inst-1',
				fetch: fetchImpl,
			});

			const error = await client.dispatch('hi').catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(FlueProtocolError);
			expect(error).toMatchObject({ expected: 1, received: '2' });
			expect((requests[0] as Request).headers.get('flue-protocol')).toBe('1');
		});

		it('throws a FlueProtocolError from watch() without re-attaching when the server answers a different protocol version', async () => {
			const { fetchImpl, requests } = fakeFetch([
				() => {
					const response = sse([`event: view\ndata: ${JSON.stringify(view)}\n\n`]);
					response.headers.set('flue-protocol', '2');
					return response;
				},
			]);
			const client = createFlueClient({
				url: 'https://flue.test/agents/hello/inst-1',
				fetch: fetchImpl,
			});

			const error = await (async () => {
				for await (const _ of client.watch()) {
					// unreachable
				}
			})().catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(FlueProtocolError);
			expect(requests).toHaveLength(1);
		});
	});
});
