import {
	type ConversationSnapshot,
	type ConversationStore,
	createConversation,
	createFlueClient,
	type FlueClient,
} from '@flue/sdk';
import { useMemo, useSyncExternalStore } from 'react';

export interface UseFlueAgentOptions {
	/**
	 * URL of one agent instance: wherever the application mounts the agent's
	 * routes plus the instance id (`/api/agents/triage/123`). A relative URL
	 * resolves against the browser origin; during server rendering it leaves
	 * the hook dormant until hydration. Omit (together with `client`) to keep
	 * the hook dormant.
	 */
	url?: string;
	/**
	 * A configured client (`createFlueClient({ url, token })`); takes
	 * precedence over `url`. Memoize it: a new client replaces the conversation.
	 */
	client?: FlueClient;
}

export interface UseFlueAgentResult extends ConversationSnapshot {
	send: ConversationStore['send'];
	abort: ConversationStore['abort'];
	loadEarlier: ConversationStore['loadEarlier'];
}

const dormantView: ConversationSnapshot = {
	view: undefined,
	messages: [],
	hasEarlier: false,
	status: 'idle',
	error: undefined,
};
const getDormantView = (): ConversationSnapshot => dormantView;
const subscribeDormant = () => () => {};
const dormantSend = async (): Promise<never> => {
	throw new Error('[flue] useFlueAgent() cannot send without an agent instance url');
};
const dormantAbort = async () => ({ aborted: false });
const dormantLoadEarlier = async () => {};

function isAbsoluteUrl(url: string): boolean {
	try {
		new URL(url);
		return true;
	} catch {
		return false;
	}
}

/** Follow one agent instance's conversation and send messages into it. */
export function useFlueAgent(options: UseFlueAgentOptions = {}): UseFlueAgentResult {
	const client = useMemo(() => {
		if (options.client) return options.client;
		if (options.url === undefined) return undefined;
		// A relative URL needs the browser origin; server rendering stays dormant.
		if (globalThis.location === undefined && !isAbsoluteUrl(options.url)) return undefined;
		return createFlueClient({ url: options.url });
	}, [options.client, options.url]);
	// The conversation follows its stream only while subscribed, so creating
	// one during render opens nothing.
	const conversation = useMemo(() => (client ? createConversation(client) : undefined), [client]);
	const view = useSyncExternalStore(
		conversation?.subscribe ?? subscribeDormant,
		conversation?.getSnapshot ?? getDormantView,
		getDormantView,
	);
	return {
		...view,
		send: conversation?.send ?? dormantSend,
		abort: conversation?.abort ?? dormantAbort,
		loadEarlier: conversation?.loadEarlier ?? dormantLoadEarlier,
	};
}
