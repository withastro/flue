import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
	type FauxProviderHandle,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
} from '@earendil-works/pi-ai';
import { defineExtension, hook, MemoryStorage, ToolTask } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PromptFailedError, ResultUnavailableError } from '../src/errors.ts';
import { FlueInstance } from '../src/instance.ts';
import { useAgentStart } from '../src/lifecycle.ts';
import { setProvider, useModel } from '../src/model.ts';
import { local } from '../src/node/local.ts';
import { useExtension } from '../src/render.ts';
import { useSandbox } from '../src/sandbox.ts';
import { useSubagent } from '../src/subagent.ts';
import { defineTool, useTool } from '../src/tool.ts';
import type { FlueHarness, PromptResponse } from '../src/types.ts';

let faux: FauxProviderHandle;
let model: string;

function createProvider(): void {
	faux = fauxProvider({ provider: `pi-harness-tool-${crypto.randomUUID()}` });
	setProvider(faux.provider);
	model = `${faux.provider.id}/${faux.getModel().id}`;
}

/** Deliver one message and wait for the answer text. */
async function prompt(instance: FlueInstance, message: string): Promise<string> {
	const receipt = await instance.submit({ kind: 'user', body: message });
	const reply = await instance.read(receipt.submissionId);
	expect(reply.status).toBe('done');
	return reply.text;
}

/** An agent with one `harness: true` tool, `ask`, whose body is the test's. */
function agentWithAsk(run: (harness: FlueHarness, question: string) => Promise<string>) {
	return function Asker() {
		useModel(model);
		useTool(
			defineTool({
				name: 'ask',
				description: 'Ask the harness',
				input: v.object({ question: v.string() }),
				harness: true,
				run: ({ data, harness }) => run(harness, data.question),
			}),
		);
		return 'You answer with help from your tools.';
	};
}

const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('harness.prompt()', () => {
	it('returns the answer text, usage, and model from a conversation the tool call owns when a harness tool prompts', async () => {
		createProvider();
		let childPrompt = '';
		let childTools: string[] = [];
		let childUser = '';
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('ask', { question: 'Capital of France?' }), {
				stopReason: 'toolUse',
			}),
			(context) => {
				childPrompt = getCurrentSystemPrompt(context.messages);
				childTools = getCurrentTools(context.messages).map((tool) => tool.name);
				childUser = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('Paris.');
			},
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('It is Paris.');
			},
		]);
		let response: PromptResponse | undefined;
		const instance = await FlueInstance.open({
			agent: agentWithAsk(async (harness, question) => {
				response = await harness.prompt(question);
				return response.text;
			}),
			agentName: 'asker',
			id: 'asker-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'France?')).toBe('It is Paris.');
		expect(response).toMatchObject({
			text: 'Paris.',
			model: { provider: faux.provider.id, modelId: faux.getModel().id },
			usage: { totalTokens: expect.any(Number), cost: { total: expect.any(Number) } },
		});
		expect(childUser).toContain('Capital of France?');
		expect(childPrompt).not.toContain('You answer with help from your tools.');
		expect(childTools).toEqual([]);
		expect(toolResult).toContain('Paris.');
		// The scratch conversation belongs to the call that opened it.
		const owned = await instance.root.commit(
			(tx) => tx.scanConversations({ ownerConversationId: instance.root.id }, 10),
			BACKGROUND_CONTEXT,
		);
		expect(owned.items).toHaveLength(1);
		await instance.close();
	});

	it('continues one scratch conversation when a harness tool prompts twice in one call', async () => {
		createProvider();
		let secondUsers: string[] = [];
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('ask', { question: 'Pick a number.' }), {
				stopReason: 'toolUse',
			}),
			fauxAssistantMessage('Seven.'),
			(context) => {
				secondUsers = context.messages
					.filter((message) => message.role === 'user')
					.map((message) => JSON.stringify(message.content));
				return fauxAssistantMessage('Fourteen.');
			},
			fauxAssistantMessage('Seven, then fourteen.'),
		]);
		const instance = await FlueInstance.open({
			agent: agentWithAsk(async (harness, question) => {
				const first = await harness.prompt(question);
				const second = await harness.prompt('Double it.');
				return `${first.text} ${second.text}`;
			}),
			agentName: 'asker',
			id: 'asker-2',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Numbers.')).toBe('Seven, then fourteen.');
		expect(secondUsers).toHaveLength(2);
		expect(secondUsers[0]).toContain('Pick a number.');
		expect(secondUsers[1]).toContain('Double it.');
		await instance.close();
	});

	it('resolves validated data when a result schema is given and the model calls finish', async () => {
		createProvider();
		let childTools: string[] = [];
		let childUser = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('ask', { question: 'Six times seven?' }), {
				stopReason: 'toolUse',
			}),
			(context) => {
				childTools = getCurrentTools(context.messages).map((tool) => tool.name);
				childUser = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage(fauxToolCall('finish', { answer: 42 }), {
					stopReason: 'toolUse',
				});
			},
			fauxAssistantMessage('42.'),
		]);
		let data: unknown;
		const instance = await FlueInstance.open({
			agent: agentWithAsk(async (harness, question) => {
				const response = await harness.prompt(question, {
					result: v.object({ answer: v.number() }),
				});
				data = response.data;
				return String(response.data.answer);
			}),
			agentName: 'asker',
			id: 'asker-3',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Math.')).toBe('42.');
		expect(data).toEqual({ answer: 42 });
		expect(childTools).toEqual(['finish', 'give_up']);
		expect(childUser).toContain('call the `finish` tool');
		await instance.close();
	});

	it('reminds the model to call finish and then resolves the result when it first answers in text', async () => {
		createProvider();
		let reminder = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('ask', { question: 'Six times seven?' }), {
				stopReason: 'toolUse',
			}),
			fauxAssistantMessage('I think it is 42.'),
			(context) => {
				reminder = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage(fauxToolCall('finish', { result: 42 }), {
					stopReason: 'toolUse',
				});
			},
			fauxAssistantMessage('42.'),
		]);
		let data: unknown;
		const instance = await FlueInstance.open({
			agent: agentWithAsk(async (harness, question) => {
				const response = await harness.prompt(question, { result: z.number() });
				data = response.data;
				return String(response.data);
			}),
			agentName: 'asker',
			id: 'asker-4',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Math.')).toBe('42.');
		expect(data).toBe(42);
		expect(reminder).toContain('You ended your turn without calling `finish`');
		await instance.close();
	});

	it('rejects with ResultUnavailableError when the model never calls finish', async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('ask', { question: 'Anything?' }), {
				stopReason: 'toolUse',
			}),
			fauxAssistantMessage('No.'),
			fauxAssistantMessage('Still no.'),
			fauxAssistantMessage('Never.'),
			fauxAssistantMessage('Done.'),
		]);
		let failure: unknown;
		const instance = await FlueInstance.open({
			agent: agentWithAsk(async (harness, question) => {
				try {
					await harness.prompt(question, { result: v.object({ answer: v.string() }) });
					return 'answered';
				} catch (error) {
					failure = error;
					return 'no result';
				}
			}),
			agentName: 'asker',
			id: 'asker-no-result',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Anything.')).toBe('Done.');
		expect(failure).toBeInstanceOf(ResultUnavailableError);
		const error = failure as ResultUnavailableError;
		expect(error.meta).toEqual({ outcome: 'no_result', reason: error.reason });
		expect(error.assistantText).toBe('No.\nStill no.\nNever.');
		await instance.close();
	});

	it("rejects with PromptFailedError when the prompt's run fails", async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('ask', { question: 'Fail?' }), { stopReason: 'toolUse' }),
			fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'provider exploded' }),
			fauxAssistantMessage('It failed.'),
		]);
		let failure: unknown;
		const instance = await FlueInstance.open({
			agent: agentWithAsk(async (harness, question) => {
				failure = await harness.prompt(question).catch((error: unknown) => error);
				return 'failed';
			}),
			agentName: 'asker',
			id: 'asker-failed',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Fail.')).toBe('It failed.');
		expect(failure).toBeInstanceOf(PromptFailedError);
		expect((failure as PromptFailedError).meta).toEqual({ reason: 'model_error' });
		await instance.close();
	});

	it('gives each prompt its own result when a harness tool prompts concurrently', async () => {
		createProvider();
		const lastUser = (context: Parameters<FauxResponseFactory>[0]) =>
			JSON.stringify(context.messages.filter((message) => message.role === 'user').at(-1)?.content);
		const child: FauxResponseFactory = (context) =>
			lastUser(context).includes('Name a color.')
				? fauxAssistantMessage(fauxToolCall('finish', { color: 'red' }), { stopReason: 'toolUse' })
				: fauxAssistantMessage(fauxToolCall('finish', { count: 3 }), { stopReason: 'toolUse' });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('ask', { question: 'Name a color.' }), {
				stopReason: 'toolUse',
			}),
			child,
			child,
			fauxAssistantMessage('Red and three.'),
		]);
		let results: unknown[] = [];
		const instance = await FlueInstance.open({
			agent: agentWithAsk(async (harness, question) => {
				const [color, count] = await Promise.all([
					harness.prompt(question, { result: v.object({ color: v.string() }) }),
					harness.prompt('Name a count.', { result: v.object({ count: v.number() }) }),
				]);
				results = [color.data, count.data];
				return 'asked';
			}),
			agentName: 'asker',
			id: 'asker-concurrent',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Ask both.')).toBe('Red and three.');
		expect(results).toEqual([{ color: 'red' }, { count: 3 }]);
		await instance.close();
	});

	it('answers the next prompt when an earlier prompt on the same harness was aborted mid-generation', async () => {
		createProvider();
		const controller = new AbortController();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('ask', { question: 'Slow question.' }), {
				stopReason: 'toolUse',
			}),
			async (_context, options) => {
				controller.abort();
				await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve));
				return fauxAssistantMessage('', { stopReason: 'aborted' });
			},
			fauxAssistantMessage('Again.'),
			fauxAssistantMessage('Recovered.'),
		]);
		let first: unknown;
		let second = '';
		const instance = await FlueInstance.open({
			agent: agentWithAsk(async (harness, question) => {
				first = await harness
					.prompt(question, { signal: controller.signal })
					.catch((error) => error);
				second = (await harness.prompt('Again?')).text;
				return second;
			}),
			agentName: 'asker',
			id: 'asker-abort',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Ask.')).toBe('Recovered.');
		expect(first).toBeInstanceOf(Error);
		expect(second).toBe('Again.');
		await instance.close();
	});

	it("prompts on the delegate's model when a delegate's harness tool prompts without a model", async () => {
		faux = fauxProvider({
			provider: `pi-harness-tool-${crypto.randomUUID()}`,
			models: [{ id: 'big' }, { id: 'small' }],
		});
		setProvider(faux.provider);
		const used: string[] = [];
		faux.setResponses([
			(_context, _options, _state, requestModel) => {
				used.push(requestModel.id);
				return fauxAssistantMessage(
					fauxToolCall('task', { agent: 'summarizer', prompt: 'Summarize.' }),
					{ stopReason: 'toolUse' },
				);
			},
			(_context, _options, _state, requestModel) => {
				used.push(requestModel.id);
				return fauxAssistantMessage(fauxToolCall('summarize', {}), { stopReason: 'toolUse' });
			},
			(_context, _options, _state, requestModel) => {
				used.push(requestModel.id);
				return fauxAssistantMessage('A summary.');
			},
			(_context, _options, _state, requestModel) => {
				used.push(requestModel.id);
				return fauxAssistantMessage('Summarized.');
			},
			(_context, _options, _state, requestModel) => {
				used.push(requestModel.id);
				return fauxAssistantMessage('The summarizer is done.');
			},
		]);
		let response: PromptResponse | undefined;
		function Summarizer() {
			useModel(`${faux.provider.id}/small`);
			useTool(
				defineTool({
					name: 'summarize',
					description: 'Summarize with a model call',
					input: v.object({}),
					harness: true,
					run: async ({ harness }) => {
						response = await harness.prompt('Write a summary.');
						return response.text;
					},
				}),
			);
			return 'You summarize.';
		}
		function Editor() {
			useModel(`${faux.provider.id}/big`);
			useSubagent({
				name: 'summarizer',
				description: 'Summarizes.',
				agent: Summarizer,
			});
			return 'You are an editor.';
		}
		const instance = await FlueInstance.open({
			agent: Editor,
			agentName: 'editor',
			id: 'editor-harness-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Summarize it.')).toBe('The summarizer is done.');
		expect(used).toEqual(['big', 'small', 'small', 'small', 'big']);
		expect(response?.model).toEqual({ provider: faux.provider.id, modelId: 'small' });
		await instance.close();
	});

	it('answers each prompt with its own result when a rerun skips a memoized prompt', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-harness-rerun-'));
		dirs.push(dir);
		const file = join(dir, 'instance.sqlite');
		let entered: (() => void) | undefined;
		const enteredAfterDraft = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release: (() => void) | undefined;
		let goAway = true;
		let drafted = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('reply', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('The ticket asks for a refund.'),
			fauxAssistantMessage('Dear customer, your refund is on its way.'),
			fauxAssistantMessage('Replied.'),
		]);
		function Support() {
			useModel(model);
			useTool(
				defineTool({
					name: 'reply',
					description: 'Draft a reply to the ticket',
					input: v.object({}),
					harness: true,
					replay: 'safe',
					run: async ({ harness, memo, context }) => {
						let summary = await memo<string>('summary', context);
						if (summary === undefined) {
							summary = (await harness.prompt('Summarize the ticket.')).text;
							await memo('summary', summary, context);
						}
						drafted = (await harness.prompt(`Draft a reply to: ${summary}`)).text;
						if (goAway) {
							entered?.();
							await new Promise<void>((resolve) => {
								release = resolve;
							});
							throw new Error('process went away');
						}
						return drafted;
					},
				}),
			);
			return 'You answer support tickets.';
		}
		const options = { agent: Support, agentName: 'support', id: 'support-1' };
		const first = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		await first.submit({ kind: 'user', body: 'Reply to the ticket.' }, { requestId: 'ticket-1' });
		await enteredAfterDraft;
		// The process goes away after the second prompt answered; the summary memo is stored.
		const closing = first.close();
		release?.();
		await closing;

		goAway = false;
		drafted = '';
		const second = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		const again = await second.submit(
			{ kind: 'user', body: 'Reply to the ticket.' },
			{ requestId: 'ticket-1' },
		);
		expect((await second.read(again.submissionId)).text).toBe('Replied.');
		expect(drafted).toBe('Dear customer, your refund is on its way.');
		expect(faux.state.callCount).toBe(4);
		await second.close();
	});

	it('finishes a result prompt with its finish tool when the run was interrupted and resumed', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-harness-resume-'));
		dirs.push(dir);
		const file = join(dir, 'instance.sqlite');
		let entered: (() => void) | undefined;
		const enteredGrading = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let rerun: (() => void) | undefined;
		const reranGrading = new Promise<void>((resolve) => {
			rerun = resolve;
		});
		let restarted = false;
		let grade: unknown;
		// After the restart, the model calls `finish` when the request offers it.
		const resumed: FauxResponseFactory = async (context) => {
			const tools = getCurrentTools(context.messages).map((tool) => tool.name);
			if (tools.includes('grade')) return fauxAssistantMessage('Graded.');
			if (tools.includes('finish')) {
				return fauxAssistantMessage(fauxToolCall('finish', { grade: 9 }), {
					stopReason: 'toolUse',
				});
			}
			return fauxAssistantMessage('Nine out of ten.');
		};
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('grade', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('An essay about rivers.'),
			async (_context, options) => {
				entered?.();
				await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve));
				return fauxAssistantMessage('', { stopReason: 'aborted' });
			},
			async (context, options, state, model) => {
				// The resumed grading run's request waits for the tool's rerun to reach it.
				await reranGrading;
				return resumed(context, options, state, model);
			},
			resumed,
			resumed,
			resumed,
		]);
		function Grader() {
			useModel(model);
			useTool(
				defineTool({
					name: 'grade',
					description: 'Grade the essay',
					input: v.object({}),
					harness: true,
					replay: 'safe',
					run: async ({ harness }) => {
						await harness.prompt('Read the essay.');
						const grading = harness.prompt('Grade it out of ten.', {
							result: v.object({ grade: v.number() }),
						});
						if (restarted) rerun?.();
						grade = (await grading).data;
						return 'graded';
					},
				}),
			);
			return 'You grade essays.';
		}
		const options = { agent: Grader, agentName: 'grader', id: 'grader-1' };
		const first = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		await first.submit({ kind: 'user', body: 'Grade the essay.' }, { requestId: 'essay-1' });
		await enteredGrading;
		// The process goes away while the grading prompt's run is mid-request.
		await first.close();

		restarted = true;
		const second = await FlueInstance.open({
			...options,
			storage: await openNodeSqliteStorage(file),
		});
		const again = await second.submit(
			{ kind: 'user', body: 'Grade the essay.' },
			{ requestId: 'essay-1' },
		);
		expect((await second.read(again.submissionId)).text).toBe('Graded.');
		expect(grade).toEqual({ grade: 9 });
		await second.close();
	});
});

describe('sandbox', () => {
	it('gives the prompt the sandbox tools acting on the agent sandbox when a tool declares harness and sandbox', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-harness-sandbox-'));
		dirs.push(dir);
		let childTools: string[] = [];
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('draft', {}), { stopReason: 'toolUse' }),
			(context) => {
				childTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(
					fauxToolCall('write', { path: 'note.txt', content: 'from the harness' }),
					{ stopReason: 'toolUse' },
				);
			},
			fauxAssistantMessage('Written.'),
			fauxAssistantMessage('Drafted.'),
		]);
		let readBack = '';
		function Drafter() {
			useModel(model);
			useSandbox(() => local({ cwd: dir }), []);
			useTool({
				name: 'draft',
				description: 'Draft a note',
				harness: true,
				sandbox: true,
				run: async ({ harness, sandbox, context }) => {
					await harness.prompt('Write the note.');
					const read = await sandbox.readTextFile('note.txt', context);
					readBack = read.ok ? read.value : '';
					return readBack;
				},
			});
			return 'You draft notes.';
		}
		const instance = await FlueInstance.open({
			agent: Drafter,
			agentName: 'drafter',
			id: 'drafter-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Draft.')).toBe('Drafted.');
		expect(childTools).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash']));
		expect(childTools).not.toContain('draft');
		expect(await readFile(join(dir, 'note.txt'), 'utf8')).toBe('from the harness');
		expect(readBack).toBe('from the harness');
		await instance.close();
	});

	it("applies the root's useExtension tool hooks when the prompt calls a sandbox tool", async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-harness-guard-'));
		dirs.push(dir);
		let childToolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('draft', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage(fauxToolCall('bash', { command: 'echo hi > note.txt' }), {
				stopReason: 'toolUse',
			}),
			(context) => {
				childToolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('Blocked.');
			},
			fauxAssistantMessage('Drafted.'),
		]);
		const Guard = defineExtension({
			name: 'guard',
			hooks: [
				hook(ToolTask, {
					beforeTool: (call) =>
						call.name === 'bash' ? { block: 'bash is not allowed' } : undefined,
				}),
			],
		});
		function Drafter() {
			useModel(model);
			useSandbox(() => local({ cwd: dir }), []);
			useExtension(Guard);
			useTool({
				name: 'draft',
				description: 'Draft a note',
				harness: true,
				sandbox: true,
				run: async ({ harness }) => (await harness.prompt('Write the note.')).text,
			});
			return 'You draft notes.';
		}
		const instance = await FlueInstance.open({
			agent: Drafter,
			agentName: 'drafter',
			id: 'drafter-guarded',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Draft.')).toBe('Drafted.');
		expect(childToolResult).toContain('bash is not allowed');
		await expect(readFile(join(dir, 'note.txt'), 'utf8')).rejects.toThrow();
		await instance.close();
	});

	it('writes into the agent sandbox when a lifecycle hook writes through its sandbox', async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-harness-hook-'));
		dirs.push(dir);
		faux.setResponses([fauxAssistantMessage('Ready.')]);
		function Seeder() {
			useModel(model);
			useSandbox(() => local({ cwd: dir }), []);
			useAgentStart(async ({ sandbox, context }) => {
				await sandbox.writeFile('seed.txt', 'seeded by the hook', context);
			});
			return 'You work in a seeded workspace.';
		}
		const instance = await FlueInstance.open({
			agent: Seeder,
			agentName: 'seeder',
			id: 'seeder-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Start.')).toBe('Ready.');
		expect(await readFile(join(dir, 'seed.txt'), 'utf8')).toBe('seeded by the hook');
		await instance.close();
	});
});
