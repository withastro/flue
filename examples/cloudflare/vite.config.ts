import { cloudflare } from '@cloudflare/vite-plugin';
import { flue, flueWorkerConfig } from '@flue/vite';
import { defineConfig } from 'vite';

// flue() must come before cloudflare(): the Cloudflare plugin invokes
// flueWorkerConfig() — Flue's worker-config customizer, contributing the
// generated Worker entry (`main`) and per-agent Durable Object bindings —
// while Vite resolves this config, after flue() has scanned the project.
// The target is auto-detected from the presence of cloudflare() in the
// plugin array.
export default defineConfig({
	plugins: [flue(), cloudflare({ config: flueWorkerConfig() })],
	environments: {
		// Monorepo only: pre-bundling doesn't discover the workspace-linked runtime behind the virtual Worker entry, and pi-ai's CommonJS dependency `partial-json` breaks unbundled in workerd.
		cloudflare: {
			optimizeDeps: {
				include: [
					'@flue/runtime > @earendil-works/chord',
					'@flue/runtime > @earendil-works/chord/context',
					'@flue/runtime > @earendil-works/chord/delta',
					'@flue/runtime > @earendil-works/pi-ai',
					'@flue/runtime > @earendil-works/pi-ai/api/anthropic-messages.lazy',
					'@flue/runtime > @earendil-works/pi-ai/api/openai-completions',
					'@flue/runtime > @earendil-works/pi-ai/api/openai-completions.lazy',
					'@flue/runtime > @earendil-works/pi-ai/api/openai-prompt-cache',
					'@flue/runtime > @earendil-works/pi-ai/api/openai-responses-shared',
					'@flue/runtime > @earendil-works/pi-ai/providers/all',
					'@flue/runtime > @earendil-works/pi-ai/providers/cloudflare-ai-gateway',
					'@flue/runtime > @earendil-works/pi-ai/providers/cloudflare-workers-ai',
					'@flue/runtime > @earendil-works/pi-durable',
					'@flue/runtime > @earendil-works/pi-durable/env',
					'@flue/runtime > @earendil-works/pi-durable/tools',
					'@flue/runtime > @earendil-works/pi-mcp',
					'@flue/runtime > @valibot/to-json-schema',
					'@flue/vite > agents',
					'@flue/vite > agents/harness/pi',
					'hono',
					'@flue/runtime > js-yaml',
					'@flue/runtime > ulidx',
					'@flue/runtime > valibot',
				],
			},
		},
	},
});
