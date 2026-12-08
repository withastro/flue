'use agent';
import { bash, useModel, useSandbox, useTool } from '@flue/runtime';
import { Bash, InMemoryFs } from 'just-bash';
import { contextFor } from '../lib/shell.ts';

const scratch = bash(() => new Bash({ fs: new InMemoryFs() }));

function isAbortError(error: unknown): boolean {
	return (
		!!error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError'
	);
}

export function WithAbort() {
	useModel('anthropic/claude-haiku-4-5');
	useSandbox(scratch);
	useTool({
		name: 'abort-test',
		description: 'Verify timeout, manual, and pre-aborted cancellation for prompts and shells.',
		harness: true,
		sandbox: true,
		async run({ harness, sandbox }) {
			let timeoutAborted = false;
			try {
				await harness.prompt('Run `sleep 30` via the bash tool, then describe what happened.', {
					signal: AbortSignal.timeout(2_000),
				});
			} catch (error) {
				timeoutAborted = isAbortError(error);
			}
			const controller = new AbortController();
			setTimeout(() => controller.abort('user-cancel'), 1_000);
			let manualAborted = false;
			try {
				await harness.prompt('Run `sleep 30` via the bash tool, then describe what happened.', {
					signal: controller.signal,
				});
			} catch (error) {
				manualAborted = isAbortError(error);
			}
			let preAborted = false;
			try {
				await harness.prompt('Say hi.', { signal: AbortSignal.abort('already done') });
			} catch (error) {
				preAborted = isAbortError(error);
			}
			// Shell cancellation is Pi's: a deadline is `exec`'s `timeout`
			// (seconds), manual cancellation is the call's context, and either
			// settles the call with an `ExecutionError` result rather than a throw.
			const timedOut = await sandbox.exec('sleep 30', { timeout: 1 }, contextFor());
			const shellTimeoutAborted = !timedOut.ok && timedOut.error.code === 'timeout';
			const shellAbortController = new AbortController();
			const shellPromise = sandbox.exec(
				'sleep 30',
				undefined,
				contextFor(shellAbortController.signal),
			);
			setTimeout(() => shellAbortController.abort('shell-user-cancel'), 1_000);
			const cancelled = await shellPromise;
			const shellManualAborted = !cancelled.ok && cancelled.error.code === 'aborted';
			return JSON.stringify({
				timeoutAborted,
				manualAborted,
				preAborted,
				shellTimeoutAborted,
				shellManualAborted,
				allPassed:
					timeoutAborted &&
					manualAborted &&
					preAborted &&
					shellTimeoutAborted &&
					shellManualAborted,
			});
		},
	});
	return 'When asked to run a demo, call the `abort-test` tool and report its result.';
}
