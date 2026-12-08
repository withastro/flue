'use agent';
import { useModel, useSandbox } from '@flue/runtime';
import { cloudflareSandbox, getDurableObjectContainer } from '@flue/runtime/cloudflare';

export function Assistant() {
	useModel('cloudflare/@cf/moonshotai/kimi-k2.6');
	useSandbox(
		() =>
			cloudflareSandbox({
				image: getDurableObjectContainer().images.sandbox,
				enableInternet: true,
				inactivityTimeoutMs: 10 * 60 * 1000,
				cwd: '/workspace',
			}),
		[],
	);
	return 'You complete task requests submitted directly to this agent.';
}
