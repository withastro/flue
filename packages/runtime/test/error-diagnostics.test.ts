import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentInstanceNotFoundError, toHttpResponse } from '../src/errors.ts';

// Error diagnostics. Each behavior here was a filed defect against the beta
// line (withastro/flue#424, #428, #431): dropping these fields made real
// incidents undiagnosable.

describe('toHttpResponse()', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const envelopeOf = async (response: Response) =>
		(await response.json()) as { error: { type: string; message: string; ref?: string } };

	it('stamps a fresh ref on the envelope, the flue-error-ref header, and the log line when rendering a non-FlueError', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

		const response = toHttpResponse(new Error('secret database password rejected'));

		expect(response.status).toBe(500);
		const body = await envelopeOf(response);
		expect(body.error.type).toBe('internal_error');
		// The ref is the only new wire field — the error itself stays redacted.
		expect(JSON.stringify(body)).not.toContain('secret');
		const ref = body.error.ref;
		expect(ref).toMatch(/^err_/);
		expect(response.headers.get('flue-error-ref')).toBe(ref);
		expect(consoleError).toHaveBeenCalledTimes(1);
		const logged = consoleError.mock.calls[0]?.[0] as string;
		expect(logged.startsWith(`[flue] [${ref}] `)).toBe(true);
		expect(logged).toContain('secret database password rejected');

		// A second render of the same error mints a different ref: refs name
		// renders (log lines), not error values.
		const again = await envelopeOf(toHttpResponse(new Error('secret database password rejected')));
		expect(again.error.ref).toMatch(/^err_/);
		expect(again.error.ref).not.toBe(ref);
	});

	it('renders no ref or log line when the error is a caller-mistake FlueHttpError', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

		const response = toHttpResponse(new AgentInstanceNotFoundError({ id: 'cust-1' }));

		expect(response.status).toBe(404);
		const body = await envelopeOf(response);
		expect(body.error.ref).toBeUndefined();
		expect(response.headers.get('flue-error-ref')).toBeNull();
		expect(consoleError).not.toHaveBeenCalled();
	});

	it('logs the full cause chain when the error has nested causes and AggregateError members', () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const err = new Error('bootstrap failed', {
			cause: new AggregateError(
				[
					new Error('listen EADDRINUSE'),
					new Error('driver open failed', {
						cause: new Error('disk I/O error', { cause: 'raw string cause' }),
					}),
				],
				'both listeners failed',
			),
		});

		toHttpResponse(err);

		const logged = consoleError.mock.calls[0]?.[0] as string;
		expect(logged).toContain('bootstrap failed');
		expect(logged).toContain('both listeners failed');
		expect(logged).toContain('listen EADDRINUSE');
		expect(logged).toContain('driver open failed');
		expect(logged).toContain('disk I/O error');
		expect(logged).toContain('caused by: raw string cause');
		// Stacks (the `at …` frames) survive into the log — this line is the
		// only place they ever exist; the wire never carries them.
		expect(logged).toMatch(/\n\s+at /);
	});

	it('logs the inbound traceparent beside the ref when the request carries one', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
		const request = new Request('http://localhost/agents/triage/cust-1', {
			headers: { traceparent },
		});

		const response = toHttpResponse(new Error('boom'), { request });

		const logged = consoleError.mock.calls[0]?.[0] as string;
		expect(logged).toContain(`traceparent: ${traceparent}`);
		// The traceparent is logged, never echoed: the ref is the only new wire field.
		expect(response.headers.get('traceparent')).toBeNull();
	});
});
