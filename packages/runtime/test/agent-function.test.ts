import { MemoryStorage } from '@earendil-works/pi-durable';
import { describe, expect, it } from 'vitest';
import { AgentRenderFailedError } from '../src/errors.ts';
import { useModel } from '../src/index.ts';
import { FlueInstance } from '../src/instance.ts';
import { useInstruction } from '../src/render.ts';
import { onReport } from '../src/report.ts';
import type { Agent } from '../src/types.ts';

/**
 * Deliver one message to a fresh instance of `agent`: admission renders it, so
 * a render that throws rejects the delivery with an `AgentRenderFailedError`.
 * Rejects with the agent's own throw, its `cause`.
 */
async function deliver(agent: Agent): Promise<void> {
	onReport(() => {});
	const instance = await FlueInstance.open({
		agent,
		agentName: 'probe',
		id: 'probe-1',
		storage: new MemoryStorage(),
	});
	try {
		await instance.submit({ kind: 'user', body: 'hi' });
	} catch (error) {
		throw error instanceof AgentRenderFailedError ? error.cause : error;
	} finally {
		await instance.close();
	}
}

describe('agent render', () => {
	it('leaves hooks unavailable outside a render when a render throws', async () => {
		await expect(
			deliver(() => {
				throw new Error('render exploded');
			}),
		).rejects.toThrow('render exploded');
		expect(() => useInstruction('outside')).toThrow(
			'useInstruction() was called outside an agent function',
		);
	});
});

describe('useModel()', () => {
	it('rejects the render when it is called twice in one render', async () => {
		await expect(
			deliver(() => {
				useModel('anthropic/claude-haiku-4-5');
				useModel('anthropic/claude-haiku-4-5');
				return '';
			}),
		).rejects.toThrow('useModel() was called twice in one render');
	});
});
