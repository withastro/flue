import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
} from '@earendil-works/pi-ai';
import { defineExtension, hook, MemoryStorage, ToolTask } from '@earendil-works/pi-durable';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlueInstance } from '../src/instance.ts';
import { setProvider, useModel } from '../src/model.ts';
import { local } from '../src/node/local.ts';
import { useExtension, useInstruction } from '../src/render.ts';
import { useSandbox } from '../src/sandbox.ts';
import { usePersistentState } from '../src/state.ts';
import { generalSubagent, useSubagent } from '../src/subagent.ts';
import { defineTool, useTool } from '../src/tool.ts';

let faux: FauxProviderHandle;
let model: string;
const dirs: string[] = [];

function createProvider(models?: { id: string; reasoning?: boolean }[]): void {
	faux = fauxProvider({
		provider: `pi-subagents-${crypto.randomUUID()}`,
		...(models ? { models } : {}),
	});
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

afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('task tool', () => {
	it('delegates to a declared subagent in its own conversation and returns its answer when the model calls task', async () => {
		createProvider();
		const prompts: string[] = [];
		const offered: string[][] = [];
		let childUser = '';
		let toolResult = '';
		faux.setResponses([
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage(
					fauxToolCall('task', { agent: 'poet', prompt: 'Write one word about roses.' }),
					{ stopReason: 'toolUse' },
				);
			},
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				childUser = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('Crimson.');
			},
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('The poet says: Crimson.');
			},
		]);
		function Poet() {
			useInstruction('Answer with one word.');
			return 'You are a poet.';
		}
		function Editor() {
			useModel(model);
			useTool(
				defineTool({
					name: 'spellcheck',
					description: 'Spellcheck',
					input: v.object({}),
					run: () => 'ok',
				}),
			);
			useSubagent({ name: 'poet', description: 'Writes short verse.', agent: Poet });
			return 'You are an editor.';
		}
		const instance = await FlueInstance.open({
			agent: Editor,
			agentName: 'editor',
			id: 'editor-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Get me a word about roses.')).toBe('The poet says: Crimson.');
		expect(prompts[0]).toContain('## Available Agents');
		expect(prompts[0]).toContain('**poet** — Writes short verse.');
		expect(offered[0]).toEqual(['spellcheck', 'task']);
		expect(prompts[1]).toContain('You are a poet.');
		expect(prompts[1]).toContain('Answer with one word.');
		expect(prompts[1]).not.toContain('You are an editor.');
		expect(offered[1]).toEqual([]);
		expect(childUser).toContain('Write one word about roses.');
		expect(toolResult).toContain('Crimson.');

		// The call's details name the child, so a UI can attach to it.
		const page = await instance.root.entries({}, 50, undefined, BACKGROUND_CONTEXT);
		const call = page.items.find((entry) => entry.model?.[0]?.role === 'toolResult');
		expect(call?.model?.[0]).toMatchObject({
			role: 'toolResult',
			details: { agent: 'poet', conversationId: expect.any(Number) },
		});
		await instance.close();
	});

	it('answers with a factual miss when the model names an agent that is not declared', async () => {
		createProvider();
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('task', { agent: 'nobody', prompt: 'Do a thing.' }), {
				stopReason: 'toolUse',
			}),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('There is no such agent.');
			},
		]);
		function Poet() {
			return 'You are a poet.';
		}
		function Editor() {
			useModel(model);
			useSubagent({ name: 'poet', description: 'Writes short verse.', agent: Poet });
			return 'You are an editor.';
		}
		const instance = await FlueInstance.open({
			agent: Editor,
			agentName: 'editor',
			id: 'editor-2',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Ask nobody.')).toBe('There is no such agent.');
		expect(toolResult).toContain('No agent named');
		expect(toolResult).toContain('nobody');
		expect(toolResult).toContain('poet');
		// No child ran: the miss is a tool result, not a delegation.
		expect(faux.state.callCount).toBe(2);
		await instance.close();
	});

	it("runs the delegate's own tools in the child conversation when the delegate declares tools", async () => {
		createProvider();
		let childToolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('task', { agent: 'poet', prompt: 'Rhyme roses.' }), {
				stopReason: 'toolUse',
			}),
			fauxAssistantMessage(fauxToolCall('rhyme', { word: 'roses' }), { stopReason: 'toolUse' }),
			(context) => {
				childToolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('Moses.');
			},
			fauxAssistantMessage('Roses rhymes with Moses.'),
		]);
		const rhymed: string[] = [];
		function Poet() {
			useTool(
				defineTool({
					name: 'rhyme',
					description: 'Find a rhyme',
					input: v.object({ word: v.string() }),
					run: ({ data }) => {
						rhymed.push(data.word);
						return `${data.word} -> Moses`;
					},
				}),
			);
			return 'You are a poet.';
		}
		function Editor() {
			useModel(model);
			useSubagent({ name: 'poet', description: 'Writes short verse.', agent: Poet });
			return 'You are an editor.';
		}
		const instance = await FlueInstance.open({
			agent: Editor,
			agentName: 'editor',
			id: 'editor-3',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Rhyme roses.')).toBe('Roses rhymes with Moses.');
		expect(rhymed).toEqual(['roses']);
		expect(childToolResult).toContain('roses -> Moses');
		await instance.close();
	});

	it("commits a root state write when an inline delegate's tool makes it", async () => {
		createProvider();
		let childToolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('task', { agent: 'reviewer', prompt: 'Review it.' }), {
				stopReason: 'toolUse',
			}),
			fauxAssistantMessage(fauxToolCall('approve', {}), { stopReason: 'toolUse' }),
			(context) => {
				childToolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('Approved.');
			},
			fauxAssistantMessage('The reviewer approved it.'),
		]);
		function Editor() {
			useModel(model);
			const [, setStatus] = usePersistentState('status', 'pending');
			useSubagent({
				name: 'reviewer',
				description: 'Reviews drafts.',
				agent: () => {
					useTool(
						defineTool({
							name: 'approve',
							description: 'Approve the draft',
							input: v.object({}),
							run: () => {
								setStatus('approved');
								return 'ok';
							},
						}),
					);
					return 'You review drafts.';
				},
			});
			return 'You are an editor.';
		}
		const instance = await FlueInstance.open({
			agent: Editor,
			agentName: 'editor',
			id: 'editor-7',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Review the draft.')).toBe('The reviewer approved it.');
		expect(childToolResult).toContain('ok');
		expect(instance.state()).toEqual({ status: 'approved' });
		await instance.close();
	});

	it("applies the root's useExtension tool hooks when the delegate calls a tool", async () => {
		createProvider();
		let childToolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('task', { agent: 'poet', prompt: 'Rhyme roses.' }), {
				stopReason: 'toolUse',
			}),
			fauxAssistantMessage(fauxToolCall('rhyme', { word: 'roses' }), { stopReason: 'toolUse' }),
			(context) => {
				childToolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('Blocked.');
			},
			fauxAssistantMessage('The poet was blocked.'),
		]);
		const Guard = defineExtension({
			name: 'guard',
			hooks: [
				hook(ToolTask, {
					beforeTool: (call) =>
						call.name === 'rhyme' ? { block: 'Rhyming is not allowed' } : undefined,
				}),
			],
		});
		const rhymed: string[] = [];
		function Poet() {
			useTool(
				defineTool({
					name: 'rhyme',
					description: 'Find a rhyme',
					input: v.object({ word: v.string() }),
					run: ({ data }) => {
						rhymed.push(data.word);
						return `${data.word} -> Moses`;
					},
				}),
			);
			return 'You are a poet.';
		}
		function Editor() {
			useModel(model);
			useExtension(Guard);
			useSubagent({ name: 'poet', description: 'Writes short verse.', agent: Poet });
			return 'You are an editor.';
		}
		const instance = await FlueInstance.open({
			agent: Editor,
			agentName: 'editor',
			id: 'editor-guarded',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Rhyme roses.')).toBe('The poet was blocked.');
		expect(rhymed).toEqual([]);
		expect(childToolResult).toContain('Rhyming is not allowed');
		await instance.close();
	});

	it('lets a delegate delegate further when it declares subagents of its own', async () => {
		createProvider();
		const prompts: string[] = [];
		const offered: string[][] = [];
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('task', { agent: 'poet', prompt: 'Write a verse.' }), {
				stopReason: 'toolUse',
			}),
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage(
					fauxToolCall('task', { agent: 'critic', prompt: 'Judge: roses are red.' }),
					{ stopReason: 'toolUse' },
				);
			},
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage('Fine.');
			},
			fauxAssistantMessage('Roses are red (critic: fine).'),
			fauxAssistantMessage('Done: roses are red.'),
		]);
		function Critic() {
			return 'You judge verse.';
		}
		function Poet() {
			useSubagent({ name: 'critic', description: 'Judges verse.', agent: Critic });
			return 'You are a poet.';
		}
		function Editor() {
			useModel(model);
			useSubagent({ name: 'poet', description: 'Writes short verse.', agent: Poet });
			return 'You are an editor.';
		}
		const instance = await FlueInstance.open({
			agent: Editor,
			agentName: 'editor',
			id: 'editor-4',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'A verse, please.')).toBe('Done: roses are red.');
		expect(prompts[0]).toContain('You are a poet.');
		expect(prompts[0]).toContain('**critic** — Judges verse.');
		expect(offered[0]).toEqual(['task']);
		expect(prompts[1]).toContain('You judge verse.');
		expect(prompts[1]).not.toContain('Available Agents');
		expect(offered[1]).toEqual([]);
		await instance.close();
	});

	it('offers no task tool to a delegate when it is nested at the depth cap', async () => {
		createProvider();
		const offered: string[][] = [];
		faux.setResponses([
			(context) => {
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage(fauxToolCall('task', { agent: 'self', prompt: 'Go deeper.' }), {
					stopReason: 'toolUse',
				});
			},
			(context) => {
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage(fauxToolCall('task', { agent: 'self', prompt: 'Go deeper.' }), {
					stopReason: 'toolUse',
				});
			},
			(context) => {
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage(fauxToolCall('task', { agent: 'self', prompt: 'Go deeper.' }), {
					stopReason: 'toolUse',
				});
			},
			(context) => {
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage(fauxToolCall('task', { agent: 'self', prompt: 'Go deeper.' }), {
					stopReason: 'toolUse',
				});
			},
			(context) => {
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage('Bottom.');
			},
			fauxAssistantMessage('Depth 3 done.'),
			fauxAssistantMessage('Depth 2 done.'),
			fauxAssistantMessage('Depth 1 done.'),
			fauxAssistantMessage('Done.'),
		]);
		function Recurser() {
			useSubagent({ name: 'self', description: 'Delegates to itself.', agent: Recurser });
			return 'You delegate.';
		}
		function Root() {
			useModel(model);
			useSubagent({ name: 'self', description: 'Delegates to itself.', agent: Recurser });
			return 'You are the root.';
		}
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const instance = await FlueInstance.open({
			agent: Root,
			agentName: 'root',
			id: 'root-depth',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'Go deep.')).toBe('Done.');
		expect(offered).toEqual([['task'], ['task'], ['task'], ['task'], []]);
		await instance.close();
	});

	it('runs the delegate on its own model when its agent function calls useModel()', async () => {
		createProvider([{ id: 'big' }, { id: 'small' }]);
		const used: string[] = [];
		faux.setResponses([
			(_context, _options, _state, requestModel) => {
				used.push(requestModel.id);
				return fauxAssistantMessage(fauxToolCall('task', { agent: 'poet', prompt: 'One word.' }), {
					stopReason: 'toolUse',
				});
			},
			(_context, _options, _state, requestModel) => {
				used.push(requestModel.id);
				return fauxAssistantMessage('Crimson.');
			},
			(_context, _options, _state, requestModel) => {
				used.push(requestModel.id);
				return fauxAssistantMessage('Crimson, says the poet.');
			},
		]);
		function Poet() {
			useModel(`${faux.provider.id}/small`);
			return 'You are a poet.';
		}
		function Editor() {
			useModel(model);
			useSubagent({
				name: 'poet',
				description: 'Writes short verse.',
				agent: Poet,
			});
			return 'You are an editor.';
		}
		const instance = await FlueInstance.open({
			agent: Editor,
			agentName: 'editor',
			id: 'editor-5',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'One word.')).toBe('Crimson, says the poet.');
		expect(used).toEqual(['big', 'small', 'big']);
		await instance.close();
	});

	it("gives generalSubagent the parent's sandbox tools and none of its instructions when the model delegates to it", async () => {
		createProvider();
		const dir = await mkdtemp(join(tmpdir(), 'flue-pi-subagents-'));
		dirs.push(dir);
		let childPrompt = '';
		let childTools: string[] = [];
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall('task', { agent: 'flue-general', prompt: 'List the files here.' }),
				{ stopReason: 'toolUse' },
			),
			(context) => {
				childPrompt = getCurrentSystemPrompt(context.messages);
				childTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage('Nothing here.');
			},
			fauxAssistantMessage('The directory is empty.'),
		]);
		function Explorer() {
			useModel(model);
			useSandbox(() => local({ cwd: dir }), []);
			useSubagent(generalSubagent);
			return 'You explore directories.';
		}
		const instance = await FlueInstance.open({
			agent: Explorer,
			agentName: 'explorer',
			id: 'explorer-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'What is here?')).toBe('The directory is empty.');
		expect(childTools).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash']));
		expect(childTools).not.toContain('task');
		expect(childPrompt).not.toContain('You explore directories.');
		await instance.close();
	});
});
