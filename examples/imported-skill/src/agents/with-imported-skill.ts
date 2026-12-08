'use agent';
import { useModel, useSkill } from '@flue/runtime';
import review from '../skills/review/SKILL.md';

export function WithImportedSkill() {
	useModel('anthropic/claude-haiku-4-5');
	// Registering the reference packages the skill's files with the build and
	// adds it to the agent's skill catalog.
	useSkill(review);
	return `When asked to run the demo, use the "${review.name}" skill and report its result.`;
}
