import type { AssistantConversationMessage, ToolCallState } from '@flue/react';

/** What one assistant message renders: its content blocks, tool calls joined with their state. */
export type Part =
	| { type: 'text'; text: string; streaming: boolean }
	| { type: 'reasoning'; text: string; streaming: boolean }
	| { type: 'tool'; tool: ToolCallState };

/** The renderable parts of an assistant message; only its last block can still be streaming. */
export function partsOf(message: AssistantConversationMessage): Part[] {
	const lastIndex = message.message.content.length - 1;
	return message.message.content.flatMap((block, index): Part[] => {
		const streaming = message.streaming && index === lastIndex;
		switch (block.type) {
			case 'text':
				return [{ type: 'text', text: block.text, streaming }];
			case 'thinking':
				return [{ type: 'reasoning', text: block.thinking, streaming }];
			case 'toolCall': {
				const tool = message.tools.find((candidate) => candidate.callId === block.id);
				return tool ? [{ type: 'tool', tool }] : [];
			}
		}
	});
}

/**
 * Whether a part renders anything given the current preferences. Reasoning is
 * only shown when "show thinking" is on; every other part always renders. Used
 * to drop assistant messages that would render empty and to decide when the
 * transient "Thinking…" indicator is needed.
 */
export function isVisiblePart(part: Part, showThinking: boolean): boolean {
	return part.type === 'reasoning' ? showThinking : true;
}
