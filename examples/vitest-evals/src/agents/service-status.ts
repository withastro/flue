'use agent';
import { useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';

export function ServiceStatus() {
	useModel('anthropic/claude-haiku-4-5');
	useTool({
		name: 'get_service_status',
		description: 'Look up the current operational status for a service.',
		input: v.object({ service: v.string() }),
		run: async ({ data }) => `${data.service}: operational`,
	});
	return 'Use the service status tool before answering questions about system health.';
}
