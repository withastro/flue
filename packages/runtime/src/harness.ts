/**
 * The `FlueHarness` a `harness: true` tool receives: model calls in a bare
 * scratch conversation.
 *
 * A tool call owns one scratch conversation: it opens on the first
 * `prompt()`, later prompts continue it, aborting the call aborts it, and a
 * replay-safe rerun finds it again and its prompts by request id.
 *
 * Bare means the agent's instructions, skills, subagents, tools, and
 * extensions stay out. With `sandbox`, the model gets the sandbox's tools,
 * and the conversation selects the agent's `useExtension` extensions after
 * its own, as a delegate does, so their tool hooks guard those tools too;
 * Pi's environment provider is harness-wide, so the tools act on the
 * agent's sandbox.
 */

import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { ImageContent, TextContent, Usage } from '@earendil-works/pi-ai';
import {
	type Conversation,
	type ConversationId,
	type ConversationInit,
	defineExtension,
	defineTool,
	type EntryRecord,
	GenerationTask,
	hook,
	type InputSubmissionDraft,
	type SettledSubmissionRecord,
	type Submission,
	type SubmissionDraft,
	type ToolExecutionApi,
	type ToolRegistration,
} from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import {
	assistantText,
	imageDataLength,
	MAX_IMAGE_DATA_LENGTH,
	promptRunEntries,
} from './entries.ts';
import { formatIssues, PromptFailedError, ResultUnavailableError } from './errors.ts';
import { modelRef, resolveModel } from './model.ts';
import type { RenderHost } from './render.ts';
import type { StandardSchemaV1 } from './standard-schema.ts';
import type {
	FlueHarness,
	PromptOptions,
	PromptResponse,
	PromptResultResponse,
} from './types.ts';
import {
	abortErrorFor,
	isObjectJsonSchema,
	isStandardSchema,
	parseSchema,
	schemaToJsonSchema,
} from './util.ts';

/** What `harness.prompt()` reads of the instance: the Harness it prompts on and the current render. */
export type PromptHost = Pick<RenderHost, 'harness' | 'rendered'>;

interface FlueHarnessScope {
	host: PromptHost;
	context: Context;
	/** The tool call that owns the scratch conversation. */
	api: ToolExecutionApi;
	/** Give prompts the sandbox's tools (when the agent declares a sandbox). */
	sandbox: boolean;
}

type AnyPromptOptions = PromptOptions<StandardSchemaV1 | undefined>;

export function createFlueHarness(scope: FlueHarnessScope): FlueHarness {
	const { api } = scope;
	let scratch: Promise<Conversation> | undefined;
	// How many prompts of each fingerprint this execution has issued.
	const issued = new Map<string, number>();
	// Prompts share the scratch conversation, so they run one at a time: each
	// starts once the previous one's run has settled, whatever its outcome.
	let queue: Promise<void> = Promise.resolve();
	const harness = {
		prompt(text: string, options: AnyPromptOptions = {}) {
			const invalid = invalidResultSchema(options);
			if (invalid) return Promise.reject(invalid);
			if (imageDataLength(options.images ?? []) > MAX_IMAGE_DATA_LENGTH) {
				return Promise.reject(
					new Error(
						`[flue] harness.prompt() options.images exceed the ${MAX_IMAGE_DATA_LENGTH} character ` +
							"limit on a prompt's base64 image data.",
					),
				);
			}
			const fingerprint = promptFingerprint(text, options);
			const occurrence = issued.get(fingerprint) ?? 0;
			issued.set(fingerprint, occurrence + 1);
			const key = `${api.taskId}:${fingerprint}:${occurrence}`;
			if (!scratch) {
				scratch = openToolScratch(scope, api);
				// A failed open is retried by the next prompt instead of being kept.
				scratch.catch(() => {
					scratch = undefined;
				});
			}
			const opening = scratch;
			const signal = promptSignal(options, scope);
			const previous = queue;
			const turn = opening
				.then((conversation) =>
					conversation.commit(
						(tx) => tx.submissionByRequest(conversation.id, `flue.prompt:${key}`),
						scope.context,
					),
				)
				.then(async (existing) => {
					// A run a restart cut off resumes on its own: its extension is
					// installed now, as it would wait behind that very run.
					const resuming = existing?.status === 'queued' || existing?.status === 'placed';
					if (!resuming) await previous;
					if (signal.aborted) throw abortErrorFor(signal);
					const answered = existing !== undefined && !resuming;
					return runPrompt(scope, opening, key, text, options, signal, answered);
				});
			// An aborted or failed run may still be winding down; input submitted
			// meanwhile would queue behind it and never be placed.
			queue = turn.then(
				() => settleScratch(opening, scope.context),
				() => settleScratch(opening, scope.context),
			);
			return turn;
		},
	};
	return harness as FlueHarness;
}

/**
 * The rejection for a `result` that is not a Standard Schema the model can
 * read as JSON Schema; later code trusts the schema.
 */
function invalidResultSchema(options: AnyPromptOptions): Error | undefined {
	if (options.result === undefined) return undefined;
	if (!isStandardSchema(options.result)) {
		return new Error(
			'[flue] harness.prompt() options.result must be a Standard Schema (Valibot, Zod, ArkType, ...).',
		);
	}
	try {
		schemaToJsonSchema(options.result, 'input', 'harness.prompt() options.result');
	} catch (error) {
		return error as Error;
	}
	return undefined;
}

/** A prompt's cancellation: `options.signal` together with the caller scope's own signal. */
function promptSignal(options: AnyPromptOptions, scope: FlueHarnessScope): AbortSignal {
	const signals = [options.signal, scope.context.abortSignal].filter(
		(signal): signal is AbortSignal => signal !== undefined,
	);
	if (signals.length === 0) return new AbortController().signal;
	return signals.length === 1 ? (signals[0] as AbortSignal) : AbortSignal.any(signals);
}

/**
 * What a prompt asks, hashed: its text, images, model selection, and result
 * schema (as the JSON Schema the model reads). A prompt's key is the tool's
 * task id, this fingerprint, and how many earlier prompts of this execution
 * had the same one, so a rerun finds each prompt's request again whichever
 * earlier prompts it skips. An identity within one task, not a security
 * boundary: a 32-bit FNV-1a hash.
 */
function promptFingerprint(text: string, options: AnyPromptOptions): string {
	const result = options.result
		? schemaToJsonSchema(options.result, 'input', 'harness.prompt() options.result')
		: null;
	const asked = JSON.stringify([
		text,
		options.images ?? [],
		options.model ?? null,
		options.thinkingLevel ?? null,
		result,
	]);
	let hash = 0x811c9dc5;
	for (let index = 0; index < asked.length; index++) {
		hash = Math.imul(hash ^ asked.charCodeAt(index), 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Resolve once the scratch conversation's run has ended, never rejecting. */
async function settleScratch(opening: Promise<Conversation>, context: Context): Promise<void> {
	try {
		await (await opening).waitForIdle(context);
	} catch {
		// A failed open or an aborted caller leaves nothing to wait for.
	}
}

/**
 * The conversation a tool call owns, created by its first use: Pi's
 * ownership index remembers it, so a rerun after a crash finds it again.
 * `init` runs only in the creating commit. A new conversation starts as a
 * copy of the calling conversation's agent.
 */
export async function ownedConversation(
	api: ToolExecutionApi,
	context: Context,
	init?: ConversationInit,
): Promise<ConversationId> {
	return api.commit(async (tx) => {
		const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
		if (existing !== undefined) return existing.id;
		const created = await tx.createConversation({
			ownership: { kind: 'task', taskId: api.taskId },
		});
		await init?.(tx, created.id);
		return created.id;
	}, context);
}

/**
 * Submit one input to a conversation a tool call owns, and wait for it to
 * settle. Resolves the input's record once the conversation answered it; an
 * input that settles unanswered rejects with `unanswered(reason)`.
 */
export async function answerInOwnedConversation(
	conversation: { submit(draft: SubmissionDraft, context: Context): Promise<Submission> },
	input: { content: InputSubmissionDraft['content']; requestId: string },
	context: Context,
	unanswered: (reason: string) => Error,
): Promise<Extract<SettledSubmissionRecord, { type: 'input'; status: 'done' }>> {
	const submission = await conversation.submit({ type: 'input', ...input }, context);
	const settled = await submission.wait(context);
	if (settled.status !== 'done') throw unanswered(settled.reason);
	if (settled.type !== 'input') {
		throw new Error('[flue] invariant: an owned conversation settled its input as a write.');
	}
	return settled;
}

/** A tool call's scratch conversation, owned by the call. */
async function openToolScratch(
	scope: FlueHarnessScope,
	api: ToolExecutionApi,
): Promise<Conversation> {
	const { host, context } = scope;
	const id = await ownedConversation(api, context);
	const conversation = await host.harness.conversation(id, context);
	if (!conversation) throw new Error('[flue] invariant: the harness conversation is missing.');
	return conversation;
}

/**
 * One prompt: configure the scratch conversation for this call (model, an
 * extension carrying the sandbox tools and the result tools, and with the
 * sandbox the agent's `useExtension` extensions), submit, wait, and read
 * the answer back out of the transcript. The response has `data` only for
 * a `result` prompt.
 */
async function runPrompt(
	scope: FlueHarnessScope,
	opening: Promise<Conversation>,
	key: string,
	text: string,
	options: AnyPromptOptions,
	signal: AbortSignal,
	answered: boolean,
): Promise<PromptResponse | PromptResultResponse<unknown>> {
	const context = withAbortSignal(signal, scope.context);
	const conversation = await opening;
	// A prompt defaults to the agent of the conversation the tool runs in, a
	// delegate's own useModel() included.
	const agent = await scope.api.agent(context);
	const current = scope.host.rendered.currentModel();
	const model =
		options.model !== undefined
			? modelRef(resolveModel(options.model))
			: (agent.model ?? { provider: current.provider, modelId: current.modelId });
	// Unset clears the level the conversation copied from its owner, so Pi's default applies.
	const thinkingLevel =
		options.thinkingLevel ?? agent.thinkingLevel ?? current.thinkingLevel ?? null;

	const result = options.result ? resultParts(options.result) : undefined;
	// Named by the tool's task: provider call ids repeat across a conversation, task ids do not.
	const requestId = `flue.prompt:${key}`;
	const extension = defineExtension({
		name: `flue:prompt:${key}`,
		tools: [
			...((scope.sandbox ? scope.host.rendered.sandboxTools() : undefined) ?? []),
			...(result?.tools ?? []),
		],
		...(result ? { hooks: [hook(GenerationTask, { onYield: result.onYield })] } : {}),
	});
	// A settled prompt's answer is read back as it is; its conversation may have moved on.
	const uninstall = answered ? () => {} : scope.host.rendered.install(extension);
	// Aborting the call stops the scratch conversation's run, not only the wait.
	const onAbort = () => void conversation.abort(BACKGROUND_CONTEXT).catch(() => {});
	signal.addEventListener('abort', onAbort, { once: true });
	try {
		if (!answered) {
			await conversation.configure(
				{
					model,
					thinkingLevel,
					extensions: [extension, ...(scope.sandbox ? scope.host.rendered.userExtensions() : [])],
				},
				context,
			);
		}
		const prompt = result ? `${text}\n${RESULT_FOOTER}` : text;
		const content: string | (TextContent | ImageContent)[] = options.images?.length
			? [{ type: 'text', text: prompt }, ...options.images]
			: prompt;
		const settled = await answerInOwnedConversation(
			conversation,
			{ content, requestId },
			context,
			(reason) =>
				// An abort that cascaded from an owner settles the input `aborted` too.
				reason === 'aborted'
					? abortErrorFor(signal.aborted ? signal : AbortSignal.abort())
					: new PromptFailedError({ reason }),
		);
		// The run's tool results (a `finish` call's among them) land after its
		// `answer` entry; a rerun's later prompts may already follow them.
		const entries = await promptRunEntries(conversation, settled, context);
		const usage = sumUsage(entries);
		const responseModel = { provider: model.provider, modelId: model.modelId };
		if (!result) {
			const answer = entries.find((entry) => entry.id === settled.answer);
			return { text: assistantText(answer), usage, model: responseModel };
		}
		const outcome = resultOutcome(entries);
		const transcript = entries.map(assistantText).filter(Boolean).join('\n');
		if (outcome?.type === 'finished') {
			return { text: transcript, data: outcome.value, usage, model: responseModel };
		}
		throw outcome
			? new ResultUnavailableError({
					outcome: 'gave_up',
					reason: outcome.reason,
					assistantText: transcript,
				})
			: new ResultUnavailableError({
					outcome: 'no_result',
					reason: `The model ended without calling \`${FINISH_TOOL_NAME}\`.`,
					assistantText: transcript,
				});
	} catch (error) {
		if (signal.aborted) throw abortErrorFor(signal);
		throw error;
	} finally {
		signal.removeEventListener('abort', onAbort);
		uninstall();
	}
}

/**
 * The spend of one operation: every assistant message and tool result
 * between its input and its answer, summed as Pi's `pi.usage` sums them.
 * The total is the provider's billed cost only when every summed message's
 * was; one catalog estimate makes the sum an estimate.
 */
function sumUsage(entries: readonly EntryRecord[]): Usage {
	const total: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let counted = 0;
	let fromProvider = 0;
	for (const entry of entries) {
		const message = entry.model?.[0];
		const usage =
			message?.role === 'assistant' || message?.role === 'toolResult' ? message.usage : undefined;
		if (!usage) continue;
		counted += 1;
		if (usage.cost.totalFromProvider) fromProvider += 1;
		total.input += usage.input;
		total.output += usage.output;
		total.cacheRead += usage.cacheRead;
		total.cacheWrite += usage.cacheWrite;
		total.totalTokens += usage.totalTokens;
		if (usage.cacheWrite1h !== undefined)
			total.cacheWrite1h = (total.cacheWrite1h ?? 0) + usage.cacheWrite1h;
		if (usage.reasoning !== undefined) total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
		total.cost.input += usage.cost.input;
		total.cost.output += usage.cost.output;
		total.cost.cacheRead += usage.cost.cacheRead;
		total.cost.cacheWrite += usage.cost.cacheWrite;
		total.cost.total += usage.cost.total;
	}
	if (counted > 0 && fromProvider === counted) total.cost.totalFromProvider = true;
	return total;
}

/**
 * The `finish` and `give_up` tools a `harness.prompt()` with a `result`
 * schema gives the model, and reading the outcome back from the transcript.
 */

const FINISH_TOOL_NAME = 'finish';
const GIVE_UP_TOOL_NAME = 'give_up';
/** Reminders sent when the model answers in text instead of calling `finish`; then the result is unavailable. */
const MAX_RESULT_REMINDERS = 2;

const RESULT_FOOTER = [
	`When the task is complete, call the \`${FINISH_TOOL_NAME}\` tool with your final answer as its arguments. The arguments are validated against the required schema; if validation fails you will receive an error and may try again.`,
	`If you determine that you cannot complete the task or cannot produce a result that conforms to the required schema, call the \`${GIVE_UP_TOOL_NAME}\` tool with a clear \`reason\`.`,
	`Do not respond with the answer in plain text — only a successful \`${FINISH_TOOL_NAME}\` (or \`${GIVE_UP_TOOL_NAME}\`) call counts.`,
].join('\n');

const RESULT_REMINDER =
	`You ended your turn without calling \`${FINISH_TOOL_NAME}\` or \`${GIVE_UP_TOOL_NAME}\`. ` +
	`Either call \`${FINISH_TOOL_NAME}\` with your final answer, or call \`${GIVE_UP_TOOL_NAME}\` with a reason if you cannot determine the answer.`;

const GiveUpParams = obj({
	reason: str({
		minLength: 1,
		description: 'A clear explanation of why the task cannot be completed.',
	}),
});

/**
 * The `finish` and `give_up` pair for one schema. `finish` validates with
 * the schema (a throw is an error result the model corrects); a success ends the
 * run through `control.terminate`. The outcome is read back from the
 * transcript, so a rerun after a crash finds a result the child already gave.
 */
function resultParts(schema: StandardSchemaV1): {
	tools: ToolRegistration[];
	onYield: () => { kind: 'continue'; continue: string } | undefined;
} {
	// Tool parameters are an object at the top level; anything else is wrapped as `{ result }`.
	const inner = schemaToJsonSchema(schema, 'input', 'harness.prompt() options.result');
	const wrapped = !isObjectJsonSchema(inner);
	const parameters = wrapped
		? {
				type: 'object',
				properties: { result: inner },
				required: ['result'],
				additionalProperties: false,
			}
		: inner;
	let settled = false;
	let reminders = 0;
	const finish = {
		name: FINISH_TOOL_NAME,
		label: FINISH_TOOL_NAME,
		description:
			'Call this tool when the task is complete, with your final answer as the arguments. ' +
			'They are validated against the required schema; on a validation error, correct the payload and call it again. ' +
			`The first successful \`${FINISH_TOOL_NAME}\` call ends the task; do not call it again afterwards.`,
		parameters: parameters as never,
		replay: 'safe' as const,
		async execute(args: unknown) {
			if (settled) return alreadyDone();
			const candidate = wrapped ? (args as { result: unknown }).result : args;
			const parsed = await parseSchema(schema, candidate);
			if (!parsed.success) {
				throw new Error(
					`Result does not match the required schema: ${formatIssues(parsed.issues)}. Call \`${FINISH_TOOL_NAME}\` again with a corrected payload.`,
				);
			}
			settled = true;
			return {
				output: [{ type: 'text' as const, text: 'Result accepted. The task is complete.' }],
				details: { result: parsed.output as JsonValue },
				control: { terminate: true as const },
			};
		},
	} as ToolRegistration;
	const giveUp = defineTool({
		name: GIVE_UP_TOOL_NAME,
		description:
			'Call this tool only if you have determined that you cannot complete the task or cannot produce a result that conforms to the required schema. ' +
			'Provide a clear `reason`. This ends the task with a failure.',
		parameters: GiveUpParams,
		replay: 'safe',
		async execute(args) {
			if (settled) return alreadyDone();
			settled = true;
			return {
				output: [{ type: 'text', text: 'Acknowledged.' }],
				details: { reason: args.reason },
				control: { terminate: true },
			};
		},
	});
	return {
		tools: [finish, giveUp],
		onYield: () => {
			if (settled || reminders >= MAX_RESULT_REMINDERS) return undefined;
			reminders++;
			return { kind: 'continue', continue: RESULT_REMINDER };
		},
	};
}

function alreadyDone() {
	return {
		output: [
			{
				type: 'text' as const,
				text: 'A result was already submitted; the task is complete. Do not call this tool again.',
			},
		],
		isError: true,
		// The outcome is settled: a mixed round (finish + give_up) must still stop.
		control: { terminate: true as const },
	};
}

/** The first `finish` or `give_up` result in the transcript, read from the tool result's details. */
function resultOutcome(
	entries: readonly EntryRecord[],
): { type: 'finished'; value: unknown } | { type: 'gave_up'; reason: string } | undefined {
	for (const entry of entries) {
		const message = entry.model?.[0];
		if (message?.role !== 'toolResult' || message.isError) continue;
		const details = message.details as { result?: unknown; reason?: unknown } | undefined;
		if (message.toolName === FINISH_TOOL_NAME && details && 'result' in details) {
			return { type: 'finished', value: details.result };
		}
		if (message.toolName === GIVE_UP_TOOL_NAME && typeof details?.reason === 'string') {
			return { type: 'gave_up', reason: details.reason };
		}
	}
	return undefined;
}
