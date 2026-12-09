import { bindings, defineConfig, triggers } from 'cf/config';

// User-owned Cloudflare config for this Flue app. The Cloudflare Vite plugin
// loads this file and passes it through flueWorkerConfig() (vite.config.ts),
// which adds the generated Worker entry and one Durable Object export per
// agent: adding an agent needs no change here.
export default defineConfig({
	worker: {
		name: 'cloudflare',
		compatibilityDate: '2026-06-01',
		env: { AI: bindings.ai() },
		// The cron in src/cloudflare.ts dispatches a daily message to an agent
		// instance from Worker code.
		triggers: [triggers.scheduled({ schedule: '0 9 * * *' })],
	},
});
