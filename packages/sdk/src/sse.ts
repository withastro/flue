/** One `text/event-stream` event: its `event` name and joined `data` lines. */
export interface ServerSentEvent {
	event: string;
	data: string;
}

/**
 * Parse a `text/event-stream` body into events. Comment lines (`: keepalive`)
 * and `id`/`retry` fields are skipped; an event is dispatched at each blank
 * line when it carried data. Returning early cancels the body.
 */
export async function* parseEventStream(
	body: ReadableStream<Uint8Array>,
): AsyncGenerator<ServerSentEvent, void, undefined> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let event = 'message';
	let data: string[] = [];
	try {
		for (;;) {
			const { value, done } = await reader.read();
			buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
			let newline = buffer.indexOf('\n');
			while (newline !== -1) {
				const line = buffer.slice(0, newline).replace(/\r$/, '');
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf('\n');
				if (line === '') {
					if (data.length > 0) yield { event, data: data.join('\n') };
					event = 'message';
					data = [];
					continue;
				}
				if (line.startsWith(':')) continue;
				const colon = line.indexOf(':');
				const field = colon === -1 ? line : line.slice(0, colon);
				const fieldValue = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
				if (field === 'event') event = fieldValue;
				else if (field === 'data') data.push(fieldValue);
			}
			if (done) return;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}
