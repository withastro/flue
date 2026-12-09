import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeExecutionForSignal } from '../src/lib/console-shutdown.ts';

const originalExitCode = process.exitCode;

afterEach(() => {
	process.exitCode = originalExitCode;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('closeExecutionForSignal()', () => {
	it('force-closes and exits with the signal code when the drain outlives the shutdown bound', async () => {
		vi.useFakeTimers();
		// A stand-in for process.exit: the real one would end the test runner.
		const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
		const cancel = vi.fn();
		const forceCloseSync = vi.fn();
		const shutdown = closeExecutionForSignal('SIGINT', {
			cancel,
			close: () => new Promise<void>(() => {}),
			forceCloseSync,
		});

		await vi.advanceTimersByTimeAsync(4_999);
		expect(forceCloseSync).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await shutdown;

		expect(cancel).toHaveBeenCalledOnce();
		expect(forceCloseSync).toHaveBeenCalledOnce();
		expect(exit).toHaveBeenCalledWith(130);
	});
});
