import {
	type AssistantConversationMessage,
	type ConversationSnapshotMessage,
	type ToolCallState,
	useFlueAgent,
} from '@flue/react';
import { type FormEvent, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

function App() {
	const [input, setInput] = useState('');
	// The chat's id lives in the page URL (`?chat=<id>`), so a reload reopens the
	// same conversation, showing its newest messages first.
	const [conversationId] = useState(chatIdFromUrl);
	const [demoId] = useState(() => crypto.randomUUID());
	const [actionError, setActionError] = useState<string>();
	const [loadingEarlier, setLoadingEarlier] = useState(false);
	// A conversation is addressed by URL: the mount path app.ts chose for the
	// agent (`app.route('/api/agents/assistant', ...)`) plus a caller-chosen
	// conversation id. Relative URLs resolve against the browser origin.
	const agent = useFlueAgent({ url: `/api/agents/assistant/${conversationId}` });
	const demo = useFlueAgent({ url: `/api/agents/demo/${demoId}` });

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const message = input.trim();
		if (!message) return;
		setInput('');
		setActionError(undefined);
		try {
			// A message sent while the assistant answers joins that answer.
			await agent.send({ message, whenBusy: 'steer' });
		} catch (error) {
			setInput(message);
			setActionError(error instanceof Error ? error.message : String(error));
		}
	}

	// The demo agent's deterministic job is a model-callable tool, so
	// triggering it is a message into the demo conversation — its tool call,
	// data writes, and final reply stream back like any other agent turn.
	async function triggerDemo() {
		setActionError(undefined);
		try {
			await demo.send(`Run the demo action. requestedAt: ${new Date().toISOString()}`);
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		}
	}

	// The hook holds the newest messages; each call loads the page before them.
	async function loadEarlier() {
		setActionError(undefined);
		setLoadingEarlier(true);
		try {
			await agent.loadEarlier();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setLoadingEarlier(false);
		}
	}

	async function stop() {
		setActionError(undefined);
		try {
			await agent.abort();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		}
	}

	return (
		<main>
			<header>
				<p className="eyebrow">Flue React hooks</p>
				<h1>Chat and background-action test bed</h1>
			</header>
			<section>
				<div className="section-heading">
					<h2>Agent chat</h2>
					<span className={`status ${agent.status}`}>{agent.status}</span>
				</div>
				<div className="messages" aria-live="polite">
					{agent.hasEarlier && (
						<button
							className="load-earlier"
							disabled={loadingEarlier}
							onClick={loadEarlier}
							type="button"
						>
							{loadingEarlier ? 'Loading…' : 'Load earlier messages'}
						</button>
					)}
					{agent.messages.length === 0 && <p className="empty">Send a message to begin.</p>}
					{agent.messages.map((message) => (
						<Message key={message.id} message={message} />
					))}
				</div>
				<form onSubmit={submit}>
					<input
						aria-label="Message"
						autoComplete="off"
						onChange={(event) => setInput(event.target.value)}
						placeholder="Say hello"
						value={input}
					/>
					<button disabled={!input.trim()} type="submit">
						Send
					</button>
					{agent.status === 'running' && (
						<button onClick={stop} type="button">
							Stop
						</button>
					)}
				</form>
			</section>
			<section>
				<div className="section-heading">
					<h2>Demo agent (background action)</h2>
					<span className={`status ${demo.status}`}>{demo.status}</span>
				</div>
				<button onClick={triggerDemo} type="button">
					Run demo action
				</button>
				<div className="messages" aria-live="polite">
					{demo.messages.length === 0 && (
						<p className="empty">The demo conversation appears here.</p>
					)}
					{demo.messages.map((message) => (
						<Message key={message.id} message={message} />
					))}
				</div>
			</section>
			{(actionError || agent.error || demo.error) && (
				<p className="error">{actionError ?? (agent.error ?? demo.error)?.message}</p>
			)}
		</main>
	);
}

/**
 * One conversation message: a delivered user message (or this client's
 * not-yet-placed send), an assistant message with its tool calls, or a data
 * write from `useDataWriter` (the demo's job card).
 */
function Message({ message }: { message: ConversationSnapshotMessage }) {
	if (message.type === 'user' || message.type === 'local') {
		const delivered = message.message;
		const text =
			delivered.kind === 'user' ? delivered.body : `<${delivered.type}> ${delivered.body}`;
		return (
			<article className="message user">
				<strong>user</strong>
				<p>{text}</p>
				{message.type === 'local' && (
					<small className={`send-status ${message.status}`}>
						{message.status === 'failed' ? (message.error?.message ?? 'failed') : message.status}
					</small>
				)}
			</article>
		);
	}
	if (message.type === 'data') {
		return (
			<article className="message assistant">
				<strong>{message.name}</strong>
				<pre className="data-part">{JSON.stringify(message.data)}</pre>
			</article>
		);
	}
	if (message.type !== 'assistant') {
		const label =
			message.type === 'pi.compaction' ? 'summary' : message.type === 'pi.reset' ? 'reset' : 'note';
		const content = message.message?.content ?? '';
		const text =
			typeof content === 'string'
				? content
				: content.map((block) => (block.type === 'text' ? block.text : '')).join('');
		return (
			<article className="message user">
				<strong>{label}</strong>
				{text && <p>{text}</p>}
			</article>
		);
	}
	return <AssistantMessage message={message} />;
}

function AssistantMessage({ message }: { message: AssistantConversationMessage }) {
	return (
		<article className={`message assistant${message.streaming ? ' streaming' : ''}`}>
			<strong>assistant</strong>
			{message.message.content.map((block, index) => {
				// Content blocks are append-only within a message, so position is a stable identity.
				const key = `${index}:${block.type}`;
				if (block.type === 'text') return <p key={key}>{block.text}</p>;
				if (block.type === 'thinking')
					return (
						<details key={key}>
							<summary>Reasoning</summary>
							{block.thinking}
						</details>
					);
				const tool = message.tools.find((candidate) => candidate.callId === block.id);
				return tool ? <ToolCall key={key} tool={tool} /> : null;
			})}
			{message.metadata && <small className="metadata">{JSON.stringify(message.metadata)}</small>}
		</article>
	);
}

function ToolCall({ tool }: { tool: ToolCallState }) {
	return (
		<pre>
			{tool.name}: {tool.status}
			{tool.output ? `\n${tool.output}` : ''}
		</pre>
	);
}

/** The `?chat=` id of the page URL, set to a new one when the URL has none. */
function chatIdFromUrl(): string {
	const url = new URL(window.location.href);
	const existing = url.searchParams.get('chat');
	if (existing) return existing;
	const id = crypto.randomUUID();
	url.searchParams.set('chat', id);
	window.history.replaceState(null, '', url);
	return id;
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing React root element');

createRoot(root).render(<App />);
