'use agent';
import { defineTool, useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';

const calculator = defineTool({
	name: 'calculator',
	description: 'Perform arithmetic. Returns the numeric result as a string.',
	input: v.object({ expression: v.string() }),
	run: async ({ data }) => String(Function(`"use strict"; return (${data.expression})`)()),
});

export function WithTools() {
	useModel('anthropic/claude-sonnet-4-6');
	useTool(calculator);
	return 'When asked to run a demo, use the calculator tool to compute 7 * 6 and report the result.';
}
