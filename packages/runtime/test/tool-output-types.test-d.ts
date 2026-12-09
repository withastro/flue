import * as v from 'valibot';
import { z } from 'zod';
import { useDataWriter } from '../src/state.ts';
import { defineTool, useTool } from '../src/tool.ts';
import type { FlueHarness, ToolResult } from '../src/types.ts';

declare const alreadyDone: boolean;
declare const factCount: number;
declare const harness: FlueHarness;

const Commit = v.variant('committed', [
	v.object({ committed: v.literal(false), alreadyCommitted: v.literal(true) }),
	v.object({ committed: v.literal(true), factCount: v.number() }),
]);

useTool({
	name: 'inline_union_output',
	description: 'Return one of two shapes as structured output.',
	input: v.object({ value: v.string() }),
	structuredOutput: Commit,
	async run({ data }) {
		void data;
		if (alreadyDone) {
			return { structuredOutput: { committed: false, alreadyCommitted: true } };
		}
		return { structuredOutput: { committed: true, factCount } };
	},
});

// A string is text for the model; nothing returned is the empty result.
defineTool({ name: 'text', description: 'Text.', run: () => 'done' });
defineTool({ name: 'empty', description: 'Empty.', run: () => {} });
defineTool({
	name: 'content',
	description: 'Text and an image.',
	run: () => ({
		output: [
			{ type: 'text', text: 'chart' },
			{ type: 'image', data: 'aGk=', mimeType: 'image/png' },
		],
		control: { terminate: true },
	}),
});

// With a schema, structuredOutput is required unless the result is an error.
defineTool({
	name: 'missing_structured_output',
	description: 'Forgets its value.',
	structuredOutput: Commit,
	// @ts-expect-error -- structuredOutput is required when a schema is declared
	run: () => ({ output: [{ type: 'text', text: 'done' }] }),
});
defineTool({
	name: 'error_without_value',
	description: 'Fails without a value.',
	structuredOutput: Commit,
	run: () => ({ isError: true, output: [{ type: 'text', text: 'failed' }] }),
});
defineTool({
	name: 'string_with_schema',
	description: 'A string cannot carry the value.',
	structuredOutput: v.string(),
	// @ts-expect-error -- a string return is text, not structured output
	run: () => 'done',
});

// Without a schema, structuredOutput is not allowed, and output holds content blocks.
// @ts-expect-error -- structuredOutput needs a schema
const unschemed: ToolResult = { structuredOutput: { a: 1 } };
void unschemed;
// @ts-expect-error -- output holds content blocks, not a string
const stringOutput: ToolResult = { output: 'text' };
void stringOutput;
// @ts-expect-error -- control accepts terminate only
const handoff: ToolResult = { control: { handoff: 'other' } };
void handoff;

// Pi's `replay: 'safe'` gives run Pi's `memo`; the default ('unsafe') does not.
useTool({
	name: 'replay_safe',
	description: 'Record its side effect in a memo.',
	replay: 'safe',
	run: async ({ memo, context }) => {
		const read: string | undefined = await memo<string>('effect', context);
		return read ?? (await memo('effect', 'done', context));
	},
});
useTool({
	name: 'replay_unsafe',
	description: 'Has no memo.',
	replay: 'unsafe',
	// @ts-expect-error -- memo exists only on replay-safe tools
	run: ({ memo, context }) => memo('effect', 'done', context),
});

// Any Standard Schema types a prompt result and a data part writer.
async function standardSchemaSites() {
	const zodResult = await harness.prompt('Answer.', { result: z.object({ answer: z.number() }) });
	const zodAnswer: number = zodResult.data.answer;
	const valibotResult = await harness.prompt('Answer.', { result: v.array(v.string()) });
	const valibotAnswers: string[] = valibotResult.data;
	void [zodAnswer, valibotAnswers];

	const writeCountData = useDataWriter('count', { schema: z.object({ n: z.number() }) });
	writeCountData({ n: 1 });
	// @ts-expect-error -- the schema types the written value
	writeCountData({ n: 'one' });

	const writeStatusData = useDataWriter('status', {
		schema: v.object({ state: v.optional(v.string(), 'running') }),
	});
	// The writer takes the schema's input, so a defaulted field may be omitted.
	writeStatusData({});
}
void standardSchemaSites;
