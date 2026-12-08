/**
 * Non-HTTP Worker exports. Flue re-exports everything here from the
 * generated Worker entry, and spreads the default export's handlers into
 * the Worker's default export next to `fetch` (which `app.ts` owns).
 *
 * The scheduled handler shows Worker code reaching an agent instance:
 * `dispatch()` delivers to the instance's Durable Object and resolves at
 * admission; the agent answers in the background. The same call works from
 * a queue consumer or an email handler. In `vite dev`, trigger it with
 * `curl http://localhost:5173/cdn-cgi/handler/scheduled`.
 */
import { dispatch } from '@flue/runtime';
import { WithCloudflareBinding } from './agents/with-cloudflare-binding';

export default {
	async scheduled(controller: ScheduledController) {
		const receipt = await dispatch(WithCloudflareBinding, {
			id: 'daily-briefing',
			message: {
				kind: 'signal',
				type: 'cron',
				body: `It is ${new Date(controller.scheduledTime).toISOString()}. Write a two-sentence greeting for today.`,
			},
		});
		console.log(`[cloudflare] dispatched submission ${receipt.submissionId} to daily-briefing`);
	},
};
