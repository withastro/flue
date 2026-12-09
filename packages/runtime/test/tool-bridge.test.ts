import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from '@earendil-works/pi-ai';
import {
	defineExtension,
	MemoryStorage,
	type NestedToolExecutionResult,
	type Report,
} from '@earendil-works/pi-durable';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { FlueInstance } from '../src/instance.ts';
import { setProvider, useModel } from '../src/model.ts';
import { useExtension } from '../src/render.ts';
import { onReport } from '../src/report.ts';
import { defineTool, useTool } from '../src/tool.ts';

let faux: FauxProviderHandle;
let model: string;

function createProvider(): void {
	faux = fauxProvider({ provider: `pi-tools-${crypto.randomUUID()}` });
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

describe('useTool()', () => {
	it('runs the tool on parsed input and shows its transformed structured output as JSON text', async () => {
		createProvider();
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('lookup', {}), { stopReason: 'toolUse' }),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('done');
			},
		]);
		const received: unknown[] = [];
		function Lookup() {
			useModel(model);
			useTool(
				defineTool({
					name: 'lookup',
					description: 'Look up recent values.',
					input: v.object({ limit: v.optional(v.pipe(v.string(), v.transform(Number)), '10') }),
					structuredOutput: v.pipe(
						v.number(),
						v.transform((count) => ({ count })),
						v.object({ count: v.number() }),
					),
					run: ({ data }) => {
						received.push(data);
						return { structuredOutput: data.limit * 2 };
					},
				}),
			);
			return 'Lookup agent.';
		}
		const instance = await FlueInstance.open({
			agent: Lookup,
			agentName: 'lookup',
			id: 'lookup-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(received).toEqual([{ limit: 10 }]);
		expect(toolResult).toContain('{\\"count\\":20}');
		await instance.close();
	});

	it('shows the validation issue without running the tool when the arguments fail the input schema', async () => {
		createProvider();
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('lookup', { orderId: 'invoice_7' }), {
				stopReason: 'toolUse',
			}),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1));
				return fauxAssistantMessage('done');
			},
		]);
		let ran = false;
		function Orders() {
			useModel(model);
			useTool(
				defineTool({
					name: 'lookup',
					description: 'Look up an order.',
					input: v.object({
						orderId: v.pipe(
							v.string(),
							v.check((id) => id.startsWith('order_'), 'Order IDs start with "order_".'),
						),
					}),
					run: () => {
						ran = true;
						return 'found';
					},
				}),
			);
			return 'Orders agent.';
		}
		const instance = await FlueInstance.open({
			agent: Orders,
			agentName: 'orders',
			id: 'orders-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(ran).toBe(false);
		expect(toolResult).toContain('"isError":true');
		expect(toolResult).toContain('Order IDs start with \\"order_\\".');
		await instance.close();
	});

	it('accepts the arguments an input schema parses, not the values it produces', async () => {
		createProvider();
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('square', { n: '4' }), { stopReason: 'toolUse' }),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1));
				return fauxAssistantMessage('done');
			},
		]);
		function Squares() {
			useModel(model);
			useTool(
				defineTool({
					name: 'square',
					description: 'Square a number.',
					input: v.object({ n: v.pipe(v.string(), v.transform(Number), v.number()) }),
					run: ({ data }) => String(data.n * data.n),
				}),
			);
			return 'Squares agent.';
		}
		const instance = await FlueInstance.open({
			agent: Squares,
			agentName: 'squares',
			id: 'squares-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(toolResult).not.toContain('"isError":true');
		expect(toolResult).toContain('"text":"16"');
		await instance.close();
	});

	it('shows an error when run returns structured output its schema rejects', async () => {
		createProvider();
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('count', {}), { stopReason: 'toolUse' }),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1));
				return fauxAssistantMessage('done');
			},
		]);
		function Counter() {
			useModel(model);
			useTool(
				defineTool({
					name: 'count',
					description: 'Count values.',
					structuredOutput: v.number(),
					run: () => ({ structuredOutput: 'two' }) as never,
				}),
			);
			return 'Counter agent.';
		}
		const instance = await FlueInstance.open({
			agent: Counter,
			agentName: 'counter',
			id: 'counter-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(toolResult).toContain('"isError":true');
		expect(toolResult).toContain(
			'Tool \\"count\\" structuredOutput does not match the required schema:',
		);
		await instance.close();
	});

	it('shows an error and reports an extension_error when run returns an object that is not a tool result', async () => {
		createProvider();
		const reports: Report[] = [];
		onReport((report) => reports.push(report));
		let toolResult = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('lookup', {}), { stopReason: 'toolUse' }),
			(context) => {
				toolResult = JSON.stringify(context.messages.at(-1));
				return fauxAssistantMessage('done');
			},
		]);
		function Lookup() {
			useModel(model);
			useTool(
				defineTool({
					name: 'lookup',
					description: 'Look up a value.',
					run: () => ({ found: true }) as never,
				}),
			);
			return 'Lookup agent.';
		}
		const instance = await FlueInstance.open({
			agent: Lookup,
			agentName: 'lookup',
			id: 'lookup-2',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(toolResult).toContain('"isError":true');
		expect(toolResult).toContain('unexpected key \\"found\\"');
		expect(toolResult).toContain(
			'Tool results accept: output, structuredOutput, isError, control.',
		);
		expect(reports).toEqual([
			expect.objectContaining({
				kind: 'extension_error',
				task: expect.objectContaining({ kind: 'pi.tool' }),
				error: expect.objectContaining({
					message: expect.stringContaining('unexpected key "found"'),
				}),
			}),
		]);
		await instance.close();
	});

	it('ends the turn without another model request when run returns control.terminate', async () => {
		createProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('stop_here', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('never requested'),
		]);
		function Stopper() {
			useModel(model);
			useTool(
				defineTool({
					name: 'stop_here',
					description: 'End the turn.',
					run: () => ({
						output: [{ type: 'text', text: 'halted' }],
						control: { terminate: true },
					}),
				}),
			);
			return 'Stopper agent.';
		}
		const instance = await FlueInstance.open({
			agent: Stopper,
			agentName: 'stopper',
			id: 'stopper-1',
			storage: new MemoryStorage(),
		});
		await prompt(instance, 'go');
		expect(faux.state.callCount).toBe(1);
		await instance.close();
	});
});

describe('tool results', () => {
	/** Run one model call of `name`, returning the tool result message the model received next. */
	async function callOnce(name: string, agent: () => string): Promise<Record<string, unknown>> {
		let message: Record<string, unknown> = {};
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall(name, {}), { stopReason: 'toolUse' }),
			(context) => {
				message = context.messages.at(-1) as unknown as Record<string, unknown>;
				return fauxAssistantMessage('done');
			},
		]);
		const instance = await FlueInstance.open({
			agent,
			agentName: 'results',
			id: `results-${crypto.randomUUID()}`,
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		await instance.close();
		return message;
	}

	it('gives the model the image blocks a tool returns', async () => {
		createProvider();
		const message = await callOnce('chart', () => {
			useModel(model);
			useTool({
				name: 'chart',
				description: 'Draw a chart.',
				run: () => ({
					output: [
						{ type: 'text', text: 'The chart:' },
						{ type: 'image', data: 'aGk=', mimeType: 'image/png' },
					],
				}),
			});
			return 'Charts agent.';
		});
		expect(message.content).toEqual([
			{ type: 'text', text: 'The chart:' },
			{ type: 'image', data: 'aGk=', mimeType: 'image/png' },
		]);
		expect(message.isError).toBe(false);
	});

	it('gives the model an error result instead of the images when a tool returns more image data than the limit', async () => {
		createProvider();
		const message = await callOnce('screenshot', () => {
			useModel(model);
			useTool({
				name: 'screenshot',
				description: 'Capture the screen.',
				run: () => ({
					output: [
						{ type: 'image', data: 'A'.repeat(3 * 1024 * 1024), mimeType: 'image/png' },
						{ type: 'image', data: 'A'.repeat(3 * 1024 * 1024), mimeType: 'image/png' },
					],
				}),
			});
			return 'Screens agent.';
		});
		expect(message.isError).toBe(true);
		expect(JSON.stringify(message.content)).not.toContain('AAAA');
	});

	it('gives the model an error result when a tool returns isError without throwing', async () => {
		createProvider();
		const message = await callOnce('lookup', () => {
			useModel(model);
			useTool({
				name: 'lookup',
				description: 'Look up an order.',
				run: () => ({ output: [{ type: 'text', text: 'No such order.' }], isError: true }),
			});
			return 'Orders agent.';
		});
		expect(message.content).toEqual([{ type: 'text', text: 'No such order.' }]);
		expect(message.isError).toBe(true);
	});

	it('gives a nested executeTool call the parsed structured output', async () => {
		createProvider();
		const nested: NestedToolExecutionResult[] = [];
		const Caller = defineExtension({
			name: 'caller',
			tools: [
				{
					name: 'call_measure',
					description: 'Call measure.',
					parameters: { type: 'object', properties: {} } as never,
					async execute(_args, api, context) {
						nested.push(await api.executeTool('measure', { meters: '3' }, context));
						return { output: [{ type: 'text', text: 'called' }] };
					},
				},
			],
		});
		await callOnce('call_measure', () => {
			useModel(model);
			useExtension(Caller);
			useTool({
				name: 'measure',
				description: 'Measure a length.',
				input: v.object({ meters: v.pipe(v.string(), v.transform(Number), v.number()) }),
				structuredOutput: v.object({ centimeters: v.number() }),
				run: ({ data }) => ({ structuredOutput: { centimeters: data.meters * 100 } }),
			});
			return 'Measures agent.';
		});
		expect(nested).toHaveLength(1);
		expect(nested[0]?.isError).toBe(false);
		expect(nested[0]?.structuredOutput).toEqual({ centimeters: 300 });
	});
});
