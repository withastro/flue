/**
 * Background failure reports: the process-wide handler `onReport()`
 * registers, and the `report()` every agent instance's Pi Harness and Flue's
 * own report sites deliver Pi `Report`s through.
 */

import type { Report } from '@earendil-works/pi-durable';

/** Module-scoped, like the provider registry: `app.ts` registers it at module init. */
let handler: ((report: Report) => void) | undefined;

/**
 * Register the handler for background failures that have no caller to throw
 * to: Pi's `HarnessOptions.onReport` for every agent instance in the process,
 * on Node and on Cloudflare. Each call replaces the previous handler.
 */
export function onReport(next: (report: Report) => void): void {
	handler = next;
}

/**
 * Deliver `report` to the registered handler, else the console. Never throws:
 * like Pi, a handler's own throw or rejection is dropped, since reporting it
 * would report again.
 */
export function report(report: Report): void {
	if (handler === undefined) {
		console.error(`[flue] ${report.kind}:`, report.error);
		return;
	}
	try {
		const result: unknown = handler(report);
		if (result instanceof Promise) result.catch(() => {});
	} catch {
		// Dropped, as Pi drops a throwing `onReport`.
	}
}

/** Forget the registered handler. Test-only. */
export function resetReportHandlerForTests(): void {
	handler = undefined;
}
