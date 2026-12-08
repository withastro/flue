const EXECUTION_SHUTDOWN_TIMEOUT_MS = 5000;

/** The slice of a running execution the signal handler needs. */
interface AbortableExecution {
	cancel(reason?: unknown): void;
	close(): Promise<void>;
	forceCloseSync(): void;
}

interface BoundedShutdownOptions {
	close(): Promise<void>;
	forceCloseSync(): void;
	exitCode: number;
}

async function boundedShutdown(options: BoundedShutdownOptions): Promise<void> {
	process.exitCode = options.exitCode;
	let timer: NodeJS.Timeout | undefined;
	let timedOut = false;
	try {
		const closing = Promise.resolve().then(() => options.close());
		void closing.catch(() => {});
		await Promise.race([
			closing,
			new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					timedOut = true;
					resolve();
				}, EXECUTION_SHUTDOWN_TIMEOUT_MS);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		if (timedOut) {
			options.forceCloseSync();
			process.exit(options.exitCode);
		}
	}
}

export function closeExecutionForSignal(
	signal: NodeJS.Signals,
	execution: AbortableExecution,
): Promise<void> {
	const exitCode = signal === 'SIGINT' ? 130 : 143;
	execution.cancel();
	return boundedShutdown({
		close: () => execution.close(),
		forceCloseSync: () => execution.forceCloseSync(),
		exitCode,
	});
}
