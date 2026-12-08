// flue-blueprint: tooling/vitest-evals@1
import {
	type AssistantConversationMessage,
	type ConversationMessage,
	conversationMessages,
	createFlueClient,
} from '@flue/sdk';
import {
	createHarness,
	type JsonValue,
	type TranscriptEvent,
	type UsageSummary,
} from 'vitest-evals';

export interface FlueAgentHarnessOptions {
	/**
	 * Absolute URL where the agent's routes are mounted (wherever the
	 * application's app.ts mounts `createAgentRouter(...)`). Each eval case runs
	 * against a fresh agent instance at `<agentUrl>/eval-<uuid>`.
	 */
	agentUrl: string;
	/** Harness display name; defaults to the agent URL's last path segment. */
	name?: string;
	token?: string;
	headers?: Record<string, string>;
}

function textOf(content: readonly { type: string; text?: string }[]): string {
	return content
		.filter((part): part is { type: 'text'; text: string } => part.type === 'text')
		.map((part) => part.text)
		.join('');
}

function assistantMessages(messages: ConversationMessage[]): AssistantConversationMessage[] {
	return messages.filter(
		(message): message is AssistantConversationMessage => message.type === 'assistant',
	);
}

// Flatten the instance's conversation into vitest-evals transcript events: a
// `message` event per turn with text, and a `tool_call`/`tool_result` pair per
// tool call.
function toTranscriptEvents(messages: ConversationMessage[]): TranscriptEvent[] {
	return messages.flatMap((message): TranscriptEvent[] => {
		if (message.type === 'user') {
			return [{ type: 'message', role: 'user', content: message.message.body }];
		}
		if (message.type !== 'assistant') return [];
		const events: TranscriptEvent[] = [];
		const text = textOf(message.message.content);
		if (text) events.push({ type: 'message', role: 'assistant', content: text });
		for (const tool of message.tools) {
			events.push({
				type: 'tool_call',
				id: tool.callId,
				name: tool.name,
				arguments: tool.args as Record<string, JsonValue>,
			});
			if (!tool.result) continue;
			const output = textOf(tool.result.content);
			events.push(
				tool.result.isError
					? {
							type: 'tool_result',
							toolCallId: tool.callId,
							name: tool.name,
							error: { message: output },
						}
					: { type: 'tool_result', toolCallId: tool.callId, name: tool.name, content: output },
			);
		}
		return events;
	});
}

// Token usage summed over every assistant message of the run; provider and
// model are the last message's, which Pi reports on each assistant message.
function usageOf(messages: AssistantConversationMessage[]): UsageSummary | undefined {
	const last = messages.at(-1);
	if (!last) return undefined;
	const totals = { input: 0, output: 0, totalTokens: 0, cost: 0 };
	for (const { message } of messages) {
		totals.input += message.usage.input;
		totals.output += message.usage.output;
		totals.totalTokens += message.usage.totalTokens;
		totals.cost += message.usage.cost.total;
	}
	return {
		provider: last.message.provider,
		model: last.message.model,
		inputTokens: totals.input,
		outputTokens: totals.output,
		totalTokens: totals.totalTokens,
		toolCalls: messages.reduce((count, message) => count + message.tools.length, 0),
		metadata: { cost: totals.cost },
	};
}

export function createFlueAgentHarness(options: FlueAgentHarnessOptions) {
	const agentUrl = options.agentUrl.replace(/\/+$/, '');
	const agentName = options.name ?? (agentUrl.split('/').at(-1) as string);

	return createHarness<string, string>({
		name: `flue-${agentName}-agent`,
		run: async ({ input, signal }) => {
			// A fresh instance per case: the client addresses one agent instance,
			// so append a new id to the agent's mount URL.
			const client = createFlueClient({
				url: `${agentUrl}/eval-${crypto.randomUUID()}`,
				token: options.token,
				headers: options.headers,
			});
			const receipt = await client.dispatch({ message: input }, { signal });
			const reply = await client.read(receipt, { signal });
			if (reply.status !== 'done') {
				throw new Error(`Flue agent submission ${reply.status}: ${reply.reason ?? 'no reply'}`);
			}
			// The settled instance's conversation, projected from its Pi view.
			const messages = conversationMessages(await client.view({ signal }));
			const usage = usageOf(assistantMessages(messages));

			return {
				output: reply.text,
				events: toTranscriptEvents(messages),
				...(usage ? { usage } : {}),
			};
		},
	});
}
