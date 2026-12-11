import { type Context, withoutAbortSignal } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { type ToolExecutionApi, type ToolRegistration, ToolTask } from '@earendil-works/pi-durable';
import { imageDataLength, MAX_IMAGE_DATA_LENGTH } from './entries.ts';
import { formatIssues } from './errors.ts';
import { createFlueHarness, type PromptHost } from './harness.ts';
import { type RenderHost, requireRenderFrame } from './render.ts';
import { report } from './report.ts';
import { sandboxAccessor } from './sandbox.ts';
import { isStateSizeError, LiveCall } from './state.ts';
import type { ToolDefinition, ToolInputSchema, ToolStructuredOutputSchema } from './types.ts';
import {
	assertKnownKeys,
	assertNonEmptyString,
	isObjectJsonSchema,
	isPlainObject,
	isRecord,
	isStandardSchema,
	parseSchema,
	schemaToJsonSchema,
	toJson,
} from './util.ts';

/**
 * Validate a tool definition and return it frozen. Agents mount it with
 * `useTool()`.
 */
export function defineTool<
	const TInput extends ToolInputSchema | undefined = undefined,
	const TStructuredOutput extends ToolStructuredOutputSchema | undefined = undefined,
	const THarness extends boolean = false,
	const TReplay extends ToolRegistration['replay'] = undefined,
	const TSandbox extends boolean = false,
>(
	definition: ToolDefinition<TInput, TStructuredOutput, THarness, TReplay, TSandbox>,
): ToolDefinition<TInput, TStructuredOutput, THarness, TReplay, TSandbox> {
	assertToolDefinition(definition, 'defineTool()');
	// `assertToolDefinition` rejected unknown keys, so a frozen copy is the definition.
	return Object.freeze({ ...definition });
}

const TOOL_DEFINITION_FIELDS = new Set([
	'name',
	'description',
	'input',
	'structuredOutput',
	'harness',
	'sandbox',
	'replay',
	'run',
]);

function assertToolDefinition(
	value: unknown,
	label: string,
): asserts value is ToolDefinition {
	if (!isRecord(value)) {
		throw new Error(`[flue] ${label} requires a tool definition object.`);
	}
	// Reject unknown fields like the other authoring surfaces (useModel,
	// useSandbox) do: a `harnes: true` typo must not silently produce a pure
	// tool whose run crashes on ctx.harness at model-call time.
	assertKnownKeys(value, TOOL_DEFINITION_FIELDS, label);
	const tool = value as Partial<ToolDefinition>;
	assertNonEmptyString(tool.name, `${label} name`);
	assertNonEmptyString(tool.description, `${label} description`);
	// Both schemas reach the model as JSON Schema; converting them here fails a
	// schema the model cannot read at declaration, and caches what the bridge sends.
	if (tool.input !== undefined) {
		if (!isStandardSchema(tool.input)) {
			throw new Error(
				`[flue] ${label} input must be a Standard Schema (Valibot, Zod, ArkType, ...).`,
			);
		}
		if (!isObjectJsonSchema(schemaToJsonSchema(tool.input, 'input', `${label} input`))) {
			throw new Error(`[flue] ${label} input must be a top-level object schema.`);
		}
	}
	if (tool.structuredOutput !== undefined) {
		if (!isStandardSchema(tool.structuredOutput)) {
			throw new Error(
				`[flue] ${label} structuredOutput must be a Standard Schema (Valibot, Zod, ArkType, ...).`,
			);
		}
		schemaToJsonSchema(tool.structuredOutput, 'output', `${label} structuredOutput`);
	}
	if (tool.harness !== undefined && typeof tool.harness !== 'boolean') {
		throw new Error(`[flue] ${label} harness must be a boolean.`);
	}
	if (tool.sandbox !== undefined && typeof tool.sandbox !== 'boolean') {
		throw new Error(`[flue] ${label} sandbox must be a boolean.`);
	}
	if (tool.replay !== undefined && tool.replay !== 'safe' && tool.replay !== 'unsafe') {
		throw new Error(`[flue] ${label} replay must be 'safe' or 'unsafe'.`);
	}
	if (typeof tool.run !== 'function') {
		throw new Error(`[flue] ${label} run must be a function.`);
	}
}

/** A call's arguments parsed by the tool's `input` schema; a mismatch is a model-facing error. */
async function parseToolArgs(
	tool: ToolDefinition,
	input: ToolInputSchema,
	args: unknown,
): Promise<unknown> {
	const parsed = await parseSchema(input, args === undefined ? {} : args);
	if (!parsed.success) {
		throw new Error(
			`Arguments for tool "${tool.name}" do not match the required schema: ${formatIssues(parsed.issues)}. ` +
				'Call the tool again with corrected arguments.',
		);
	}
	return parsed.output;
}

const TOOL_RESULT_FIELDS = new Set(['output', 'structuredOutput', 'isError', 'control']);

/**
 * The errors {@link resolveToolRun} throws for a bug in the tool's code,
 * not in the model's call. The model reads them as the call's error result,
 * and the bridge also reports them, since the tool's author would not.
 */
const authoringErrors = new WeakSet<Error>();

function authoringError(message: string): Error {
	const error = new Error(message);
	authoringErrors.add(error);
	return error;
}

/** A tool result as the bridge hands it to Pi, `structuredOutput` parsed and JSON-cloned. */
export interface ResolvedToolResult {
	output?: (TextContent | ImageContent)[];
	structuredOutput?: JsonValue;
	isError?: true;
	control?: { terminate: true };
}

/**
 * Resolve a tool run's return value into Pi's tool result fields:
 *
 * - nothing returned → `{}`, the empty result.
 * - a string → `{ output: [{ type: 'text', text }] }`.
 * - a plain object → a {@link ToolResult}: `output` (text and image
 *   blocks), `structuredOutput`, `isError`, `control: { terminate: true }`.
 *   Other keys are authoring errors, thrown loudly; `details` belongs to
 *   `useDataWriter`.
 * - anything else → an authoring error.
 *
 * With a `structuredOutput` schema, `structuredOutput` is parsed by it
 * (required unless `isError`); without one, it throws.
 */
export async function resolveToolRun(
	tool: ToolDefinition,
	returned: unknown,
): Promise<ResolvedToolResult> {
	if (returned === undefined) return checkStructuredOutput(tool, {}, undefined);
	if (typeof returned === 'string') {
		return checkStructuredOutput(tool, { output: [{ type: 'text', text: returned }] }, undefined);
	}
	if (!isPlainObject(returned)) {
		throw authoringError(
			`[flue] Tool "${tool.name}" run() returned a bare ${describeToolRunValue(returned)}. ` +
				'run() returns a string (text for the model) or a tool result ' +
				'`{ output?, structuredOutput?, isError?, control? }`.',
		);
	}
	for (const key of Object.keys(returned)) {
		if (key === 'details') {
			throw authoringError(
				`[flue] Tool "${tool.name}" run() returned \`details\`. A tool's details are its ` +
					'useDataWriter() writes: write the data through useDataWriter instead.',
			);
		}
		if (!TOOL_RESULT_FIELDS.has(key)) {
			throw authoringError(
				`[flue] Tool "${tool.name}" run() returned a result with unexpected key "${key}". ` +
					'Tool results accept: output, structuredOutput, isError, control.',
			);
		}
	}
	const result: ResolvedToolResult = {};
	if (returned.output !== undefined) result.output = checkOutput(tool.name, returned.output);
	if (returned.isError !== undefined) {
		if (typeof returned.isError !== 'boolean') {
			throw authoringError(`[flue] Tool "${tool.name}" run() returned a non-boolean \`isError\`.`);
		}
		if (returned.isError) result.isError = true;
	}
	if (returned.control !== undefined) {
		const control = returned.control;
		if (
			!isPlainObject(control) ||
			Object.keys(control).some((key) => key !== 'terminate') ||
			(control.terminate !== undefined && control.terminate !== true)
		) {
			throw authoringError(
				`[flue] Tool "${tool.name}" run() returned an invalid \`control\`. ` +
					'Tool results accept `control: { terminate: true }`.',
			);
		}
		if (control.terminate) result.control = { terminate: true };
	}
	return checkStructuredOutput(tool, result, returned.structuredOutput);
}

/** Light shape checks on content blocks; Pi stores them as given. */
function checkOutput(toolName: string, output: unknown): (TextContent | ImageContent)[] {
	const valid =
		Array.isArray(output) &&
		output.every(
			(block) =>
				isPlainObject(block) &&
				((block.type === 'text' && typeof block.text === 'string') ||
					(block.type === 'image' &&
						typeof block.data === 'string' &&
						typeof block.mimeType === 'string')),
		);
	if (!valid) {
		throw authoringError(
			`[flue] Tool "${toolName}" run() returned an invalid \`output\`. \`output\` is a list of ` +
				"content blocks: `{ type: 'text', text }` or `{ type: 'image', data, mimeType }`. " +
				'Return a string for text alone, or `structuredOutput` (with a schema) for a value.',
		);
	}
	const content = output as (TextContent | ImageContent)[];
	// An error result the model reads, so it can retry with smaller images.
	if (imageDataLength(content) > MAX_IMAGE_DATA_LENGTH) {
		throw new Error(
			`Tool "${toolName}" returned images over the ${MAX_IMAGE_DATA_LENGTH} character limit ` +
				"on a tool result's base64 image data. Return fewer or smaller images.",
		);
	}
	return content;
}

async function checkStructuredOutput(
	tool: ToolDefinition,
	result: ResolvedToolResult,
	structuredOutput: unknown,
): Promise<ResolvedToolResult> {
	const schema = tool.structuredOutput;
	if (!schema) {
		if (structuredOutput !== undefined) {
			throw authoringError(
				`[flue] Tool "${tool.name}" run() returned \`structuredOutput\` without a ` +
					'`structuredOutput` schema. Declare the schema on the tool, or return the value as ' +
					'text: `return JSON.stringify(value)`.',
			);
		}
		return result;
	}
	// An error result may carry no value.
	if (result.isError && structuredOutput === undefined) return result;
	const parsed = await parseSchema(schema, structuredOutput);
	if (!parsed.success) {
		throw new Error(
			`Tool "${tool.name}" structuredOutput does not match the required schema: ${formatIssues(parsed.issues)}.`,
		);
	}
	if (parsed.output === undefined) {
		throw new Error(`Tool "${tool.name}" structuredOutput parses to undefined through its schema.`);
	}
	try {
		result.structuredOutput = toJson(parsed.output, `Tool "${tool.name}" structuredOutput`);
	} catch (cause) {
		throw new Error(`Tool "${tool.name}" structuredOutput is not JSON-serializable.`, { cause });
	}
	return result;
}

/** Name a returned value's type for an error message: `null`, `array`, or its `typeof`. */
function describeToolRunValue(value: unknown): string {
	if (value === null) return 'null';
	if (Array.isArray(value)) return 'array';
	return typeof value;
}

/**
 * Mount a model-callable tool for the current render: a `defineTool()` value
 * or an inline definition, validated here. Throws outside an agent render.
 */
export function useTool<
	const TInput extends ToolInputSchema | undefined = undefined,
	const TStructuredOutput extends ToolStructuredOutputSchema | undefined = undefined,
	const THarness extends boolean = false,
	const TReplay extends ToolRegistration['replay'] = undefined,
	const TSandbox extends boolean = false,
>(tool: ToolDefinition<TInput, TStructuredOutput, THarness, TReplay, TSandbox>): void;
// A definition whose schema generics are already erased to the defaults
// (adapter-produced tools, `ToolDefinition`-typed collections): its `run`
// return unions both envelope branches, which no single inferred
// instantiation of the literal overload above accepts.
export function useTool(tool: ToolDefinition): void;
export function useTool(tool: object): void {
	const frame = requireRenderFrame('useTool');
	assertToolDefinition(tool, 'useTool()');
	frame.tools.push(tool);
}

/**
 * Flue `ToolDefinition`s as Pi tools. Each call is its own Pi tool task; the
 * definition (and the closures it captured) comes from the newest render
 * when the task's phase starts, so a tool runs against the agent as it is now.
 */

const EMPTY_PARAMETERS = { type: 'object', properties: {}, additionalProperties: false };

/** What a bridged tool's call reads of the instance: its log and root conversation, and what its `harness` prompts with. */
export type ToolHost = PromptHost & Pick<RenderHost, 'log' | 'root' | 'maxRecordBytes'>;

/** Bridge one tool; the writes its `run` makes go to the call. */
export function bridgeTool(tool: ToolDefinition, host: ToolHost): ToolRegistration {
	return {
		name: tool.name,
		label: tool.name,
		description: tool.description,
		parameters: (tool.input
			? schemaToJsonSchema(tool.input, 'input', `Tool "${tool.name}" input`)
			: EMPTY_PARAMETERS) as never,
		// Pi re-checks a result's `structuredOutput` against this: the values the schema produces.
		...(tool.structuredOutput
			? {
					structuredOutputSchema: schemaToJsonSchema(
						tool.structuredOutput,
						'output',
						`Tool "${tool.name}" structuredOutput`,
					),
				}
			: {}),
		...(tool.replay !== undefined ? { replay: tool.replay } : {}),
		async execute(args: unknown, api: ToolExecutionApi, context: Context) {
			// State writes commit when `run` settles and before each memo store. Data writes
			// are the call's details: Pi copies each value when reported, and the result
			// carries the last one even when its throttled commit has not run yet.
			const call = new LiveCall(
				async (change) => {
					try {
						await api.commit(change, context);
					} catch (error) {
						// Pi refuses an aborted call's own commits. Abort is one way a call ends, so the
						// writes its `run` made commit on the root once it settles. A closing Harness
						// refuses that commit too: the call reruns or settles interrupted.
						if (call.open || !context.abortSignal?.aborted) throw error;
						await host.root.commit(change, withoutAbortSignal(context));
					}
				},
				api.conversationId === host.root.id
					? (details) => {
							// Pi reports a failed progress commit itself; the next report or the result writes the value.
							api.details(details, context).catch(() => {});
						}
					: undefined,
				host.maxRecordBytes,
			);
			// The `run` context: the parsed input (`data`) plus the bridge's facilities.
			const runContext: Record<string, unknown> = {
				context,
				log: host.log,
				toolCallId: api.callId,
				taskId: api.taskId,
				...(tool.harness
					? { harness: createFlueHarness({ host, context, api, sandbox: tool.sandbox === true }) }
					: {}),
				...(tool.replay === 'safe' ? { memo: settlingMemo(api, () => call.settle()) } : {}),
			};
			if (tool.input) runContext.data = await parseToolArgs(tool, tool.input, args);
			if (tool.sandbox) {
				// Pi builds the conversation's environment for every tool call. A getter,
				// so a tool that never reads `sandbox` runs in a sandbox-less agent.
				const sandbox = sandboxAccessor(api.env);
				Object.defineProperty(runContext, 'sandbox', { get: sandbox, enumerable: true });
			}
			let resolved: ResolvedToolResult;
			try {
				resolved = await resolveToolRun(
					tool,
					await call.run(() => tool.run(runContext as Parameters<typeof tool.run>[0])),
				);
			} catch (error) {
				const task = {
					id: api.taskId,
					kind: ToolTask.definition.name,
					conversationId: api.conversationId,
				};
				// The state written before the failure stays; the failure is what the result reports.
				// Writes over the record limit are not saved, and the result doesn't say so: report it.
				await call.close().catch((closeError: unknown) => {
					if (isStateSizeError(closeError)) report({ kind: 'extension_error', task, error: closeError });
				});
				// Pi reports a tool's invalid structured output the same way.
				if (error instanceof Error && authoringErrors.has(error)) {
					report({ kind: 'extension_error', task, error });
				}
				throw error;
			}
			await call.close();
			// Without `output`, the model reads the structured output as JSON text.
			if (resolved.output === undefined && resolved.structuredOutput !== undefined) {
				resolved.output = [{ type: 'text', text: JSON.stringify(resolved.structuredOutput) }];
			}
			return resolved;
		},
	} as ToolRegistration;
}

/**
 * Pi's memo for a replay-safe call. A store first commits the call's pending
 * state writes (`settle`), so a memo never lands ahead of writes made before
 * it; a rerun that skips the memoized work keeps them. Reads do not flush.
 */
function settlingMemo(
	api: ToolExecutionApi,
	settle: () => Promise<void>,
): ToolExecutionApi['memo'] {
	return (async (name: string, ...rest: [Context] | [JsonValue, Context]) => {
		if (rest.length === 1) return api.memo(name, rest[0]);
		await settle();
		return api.memo(name, rest[0], rest[1]);
	}) as ToolExecutionApi['memo'];
}
