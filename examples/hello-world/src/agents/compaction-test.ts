'use agent';
import { useModel, useTool } from '@flue/runtime';
import * as v from 'valibot';

const CODEWORD = 'violet-harbor-7';
const PAGES = 8;
const LINES_PER_PAGE = 500;

/**
 * One page of mock sensor readings, roughly 12k tokens. Deterministic, so
 * every run pushes the same volume into the conversation. Page 1 opens with
 * the codeword the agent must still recall after compaction.
 */
function sensorLogPage(page: number): string {
	const lines = [`# Sensor log, page ${page} of ${PAGES}`];
	if (page === 1) lines.push(`Maintenance window codeword: ${CODEWORD}`);
	let seed = page * 7919;
	const next = () => {
		seed = (seed * 48271) % 2147483647;
		return seed / 2147483647;
	};
	for (let i = 0; i < LINES_PER_PAGE; i++) {
		const minute = (page - 1) * LINES_PER_PAGE + i;
		const sensor = `sensor-${String(Math.floor(next() * 64)).padStart(3, '0')}`;
		const temp = (15 + next() * 15).toFixed(2);
		const humidity = (30 + next() * 40).toFixed(1);
		const pressure = (990 + next() * 40).toFixed(1);
		const status = next() < 0.95 ? 'ok' : 'degraded';
		lines.push(
			`t+${minute}m ${sensor} temp=${temp}C humidity=${humidity}% pressure=${pressure}hPa status=${status}`,
		);
	}
	return lines.join('\n');
}

export function CompactionTest() {
	// Haiku's 200k-token window less a 120k reserve: threshold compaction
	// blocks above 80k tokens, and Pi starts it in the background earlier.
	// Eight ~12k-token pages cross both, while the last ~20k tokens stay
	// verbatim.
	useModel('anthropic/claude-haiku-4-5', {
		compaction: { reserveTokens: 120_000, keepRecentTokens: 20_000 },
	});
	useTool({
		name: 'read_sensor_log',
		description: `Read one page (1-${PAGES}) of the sensor log.`,
		input: v.object({ page: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(PAGES)) }),
		run: ({ data }) => sensorLogPage(data.page),
	});
	return `When asked to run a demo:

1. Call \`read_sensor_log\` with page 1. Its header names a maintenance window codeword: state it in one sentence, then continue.
2. Call \`read_sensor_log\` for pages 2 through ${PAGES}, one call at a time, in order. Do not summarize the pages.
3. Without calling any more tools, reply with exactly two lines:
   codeword: <the maintenance window codeword from page 1>
   compacted: <yes if your context begins with a summary of compacted conversation history, otherwise no>`;
}
