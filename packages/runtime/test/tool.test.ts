import * as v from 'valibot';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { defineTool, type ToolInput, type ToolStructuredOutput } from '../src/index.ts';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../src/standard-schema.ts';
import { bridgeTool, resolveToolRun } from '../src/tool.ts';

/**
 * A hand-written schema implementing both specs, callable like an ArkType
 * type: `{ name: string }` in, `{ name: string; length: number }` out.
 */
function namedSchema(options: { async?: boolean } = {}) {
	type In = { name: string };
	type Out = { name: string; length: number };
	const validate = (value: unknown): StandardSchemaV1.Result<Out> => {
		const name = (value as { name?: unknown } | undefined)?.name;
		return typeof name === 'string'
			? { value: { name, length: name.length } }
			: { issues: [{ message: 'Expected a string name.', path: [{ key: 'name' }] }] };
	};
	const jsonSchema = {
		input: () => ({
			$schema: 'https://json-schema.org/draft/2020-12/schema',
			type: 'object',
			properties: { name: { type: 'string' } },
			required: ['name'],
		}),
		output: () => ({
			type: 'object',
			properties: { name: { type: 'string' }, length: { type: 'number' } },
			required: ['name', 'length'],
		}),
	};
	const schema = Object.assign(() => {}, {
		'~standard': {
			version: 1 as const,
			vendor: 'fake',
			validate: options.async ? async (value: unknown) => validate(value) : validate,
			jsonSchema,
		},
	});
	return schema as typeof schema & StandardSchemaV1<In, Out> & StandardJSONSchemaV1<In, Out>;
}

describe('defineTool()', () => {
	it('infers transformed input and structured output types when schemas are declared', () => {
		const tool = defineTool({
			name: 'lookup',
			description: 'Look up a value.',
			input: v.object({ count: v.pipe(v.string(), v.transform(Number)) }),
			structuredOutput: v.pipe(v.number(), v.transform(String), v.string()),
			run({ data, context }) {
				expectTypeOf(data).toEqualTypeOf<{ count: number }>();
				expectTypeOf(context.abortSignal).toEqualTypeOf<AbortSignal | undefined>();
				return { structuredOutput: data.count };
			},
		});

		expectTypeOf<ToolInput<typeof tool>>().toEqualTypeOf<{ count: string }>();
		expectTypeOf<ToolStructuredOutput<typeof tool>>().toEqualTypeOf<string>();
	});
});

describe('Standard Schema', () => {
	it('gives the model the JSON schema of a Zod input when the tool declares one', () => {
		const tool = defineTool({
			name: 'lookup',
			description: 'Look up a value.',
			input: z.object({ count: z.string().transform(Number) }),
			structuredOutput: z.object({ total: z.number() }),
			run({ data }) {
				expectTypeOf(data).toEqualTypeOf<{ count: number }>();
				return { structuredOutput: { total: data.count * 2 } };
			},
		});
		expectTypeOf<ToolInput<typeof tool>>().toEqualTypeOf<{ count: string }>();
		expectTypeOf<ToolStructuredOutput<typeof tool>>().toEqualTypeOf<{ total: number }>();

		expect(bridgeTool(tool, {} as never).parameters).toEqual({
			type: 'object',
			properties: { count: { type: 'string' } },
			required: ['count'],
		});
	});

	it('parses structuredOutput through a callable Standard JSON Schema when the tool declares one', async () => {
		const tool = defineTool({
			name: 'greet',
			description: 'Greet someone.',
			input: namedSchema({ async: true }),
			structuredOutput: namedSchema(),
			run({ data }) {
				expectTypeOf(data).toEqualTypeOf<{ name: string; length: number }>();
				return { structuredOutput: { name: data.name } };
			},
		});
		expect(bridgeTool(tool, {} as never).parameters).toEqual({
			type: 'object',
			properties: { name: { type: 'string' } },
			required: ['name'],
		});
		expect(await resolveToolRun(tool, { structuredOutput: { name: 'Ada' } })).toEqual({
			structuredOutput: { name: 'Ada', length: 3 },
		});
	});
});
