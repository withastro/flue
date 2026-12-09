import { type FauxProviderHandle, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Report } from '../src/index.ts';
import type { Flue } from '../src/node/start.ts';

let faux: FauxProviderHandle;
let model: string;
let flue: Flue | undefined;

// The report handler is process-wide, so each test reads the runtime from fresh modules.
let onReport: typeof import('../src/index.ts').onReport;
let useModel: typeof import('../src/index.ts').useModel;
let useResponseFinish: typeof import('../src/index.ts').useResponseFinish;
let init: typeof import('../src/index.ts').init;
let start: typeof import('../src/node/start.ts').start;

beforeEach(async () => {
	vi.resetModules();
	({ onReport, useModel, useResponseFinish, init } = await import('../src/index.ts'));
	({ start } = await import('../src/node/start.ts'));
});

function createProvider() {
	faux = fauxProvider({ provider: `report-${crypto.randomUUID()}` });
	model = `${faux.provider.id}/${faux.getModel().id}`;
	return faux.provider;
}

afterEach(async () => {
	await flue?.stop();
	flue = undefined;
	vi.restoreAllMocks();
});

describe('onReport()', () => {
	it('receives the Pi report with its kind when a response hook throws', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('answered')]);
		const hookError = new Error('metadata failed');
		function Reviewer() {
			useModel(model);
			useResponseFinish(() => {
				throw hookError;
			});
			return 'Review the change.';
		}
		const reports: Report[] = [];
		onReport((report) => reports.push(report));
		flue = await start({ agents: [Reviewer], providers: [provider] });

		const agent = init(Reviewer, { id: 'r-1' });
		const reply = await agent.read(await agent.dispatch('review'));

		expect(reply.status).toBe('done');
		expect(reports).toEqual([
			expect.objectContaining({
				kind: 'extension_error',
				error: expect.objectContaining({ cause: hookError }),
			}),
		]);
	});

	it('prints the kind and the error to the console when no handler is registered', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('answered')]);
		const hookError = new Error('metadata failed');
		function Reviewer() {
			useModel(model);
			useResponseFinish(() => {
				throw hookError;
			});
			return 'Review the change.';
		}
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		flue = await start({ agents: [Reviewer], providers: [provider] });

		const agent = init(Reviewer, { id: 'r-1' });
		await agent.read(await agent.dispatch('review'));

		expect(consoleError).toHaveBeenCalledWith(
			'[flue] extension_error:',
			expect.objectContaining({ cause: hookError }),
		);
	});

	it('finishes the run when the handler throws', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('answered')]);
		function Reviewer() {
			useModel(model);
			useResponseFinish(() => {
				throw new Error('metadata failed');
			});
			return 'Review the change.';
		}
		let calls = 0;
		onReport(() => {
			calls++;
			throw new Error('handler failed');
		});
		flue = await start({ agents: [Reviewer], providers: [provider] });

		const agent = init(Reviewer, { id: 'r-1' });
		const reply = await agent.read(await agent.dispatch('review'));

		expect(reply).toMatchObject({ status: 'done', text: 'answered' });
		expect(calls).toBe(1);
	});

	it('delivers reports only to the latest handler when onReport() is called twice', async () => {
		const provider = createProvider();
		faux.setResponses([fauxAssistantMessage('answered')]);
		function Reviewer() {
			useModel(model);
			useResponseFinish(() => {
				throw new Error('metadata failed');
			});
			return 'Review the change.';
		}
		const first: Report[] = [];
		const second: Report[] = [];
		onReport((report) => first.push(report));
		onReport((report) => second.push(report));
		flue = await start({ agents: [Reviewer], providers: [provider] });

		const agent = init(Reviewer, { id: 'r-1' });
		await agent.read(await agent.dispatch('review'));

		expect(first).toEqual([]);
		expect(second).toHaveLength(1);
	});
});
