'use agent';
import { useModel, useSandbox } from '@flue/runtime';
import { local } from '@flue/runtime/node';

/** Discovers the `greet` skill from `.agents/skills/` in the local sandbox's working directory. */
export function WithSkill() {
	useModel('anthropic/claude-sonnet-4-6');
	useSandbox(() => local(), []);
	return 'When asked to run a demo, use the greet skill to greet the user (or "World" when no name is given) and report the greeting.';
}
