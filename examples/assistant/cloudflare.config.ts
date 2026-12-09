import { defineConfig, defineContainer, exports } from 'cf/config';

// The Assistant agent's own Durable Object runs its sandbox container.
// flueWorkerConfig() declares each agent's generated class (FlueAssistantAgent)
// in worker.exports; this entry replaces the generated one to attach the
// container.
const sandbox = defineContainer({
	name: 'assistant-sandbox',
	schedulingPolicy: 'durable-object',
	images: { sandbox: { dockerfile: './Dockerfile' } },
});

export default defineConfig({
	worker: {
		name: 'assistant',
		compatibilityDate: '2026-06-01',
		exports: {
			FlueAssistantAgent: exports.durableObject({ storage: 'sqlite', container: sandbox }),
		},
	},
	containers: [sandbox],
});
