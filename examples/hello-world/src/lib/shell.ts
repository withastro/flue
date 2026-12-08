/**
 * Shell helpers for `sandbox: true` tools. `sandbox` is Pi's
 * `ExecutionEnv`: every call takes a chord `Context`, results come back as
 * `Result` values, and `exec` streams output through `onOutput` instead of
 * returning it. These collect one command's output into the familiar
 * `{ stdout, stderr, exitCode }` shape the demos assert on.
 */
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from '@earendil-works/chord/context';
import type { ExecutionEnv, ShellResult } from '@flue/runtime';

/** A context for sandbox calls, cancelled by `signal` when one is given. */
export function contextFor(signal?: AbortSignal): Context {
	return signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
}

/** Unwrap a Pi `Result`, throwing its error. */
export function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: Error }): T {
	if (!result.ok) throw result.error;
	return result.value;
}

/**
 * Run a shell command and collect its output. A non-zero exit is a normal
 * result; a command that could not run or was interrupted throws Pi's
 * `ExecutionError`.
 */
export async function sh(
	sandbox: ExecutionEnv,
	command: string,
	options: { cwd?: string; signal?: AbortSignal } = {},
): Promise<ShellResult> {
	let stdout = '';
	let stderr = '';
	const result = await sandbox.exec(
		command,
		{
			...(options.cwd === undefined ? {} : { cwd: options.cwd }),
			onOutput(text, _context, info) {
				if (info.stream === 'stdout') stdout += text;
				else stderr += text;
			},
		},
		contextFor(options.signal),
	);
	return { stdout, stderr, exitCode: unwrap(result).exitCode };
}
