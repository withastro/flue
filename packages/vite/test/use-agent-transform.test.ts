import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { UseAgentTransformAgent } from '../src/use-agent-transform.ts';
import { transformUseAgentModule } from '../src/use-agent-transform.ts';

const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/**
 * Transform `code` as the module at a fresh temp path, write the result there,
 * and import it in a plain Node process (real ESM, as a build runs it), returning
 * the `agentName` of each export.
 */
async function transformAndImport(code: string, agents: readonly UseAgentTransformAgent[]) {
	const dir = await mkdtemp(join(tmpdir(), 'flue-use-agent-'));
	dirs.push(dir);
	const file = join(dir, 'agent.mjs');
	const result = await transformUseAgentModule({ code, id: file, filePath: file, agents });
	if (!result) throw new Error('Expected the module to transform.');
	await writeFile(file, result.code);
	const script = `const m = await import(${JSON.stringify(pathToFileURL(file).href)}); console.log(JSON.stringify(Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.agentName]))));`;
	const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
		encoding: 'utf8',
	});
	return JSON.parse(output) as Record<string, string | undefined>;
}

describe('transformUseAgentModule()', () => {
	it('sets the agentName static to the scanned name when the module leaves it unset', async () => {
		const names = await transformAndImport(
			[
				`'use agent';`,
				`export function Triage() { return 'triage'; }`,
				`export default function Main() { return 'main'; }`,
			].join('\n'),
			[
				{ exportName: 'Triage', agentName: 'Triage' },
				{ exportName: 'default', agentName: 'Main' },
			],
		);

		expect(names.Triage).toBe('Triage');
		expect(names.default).toBe('Main');
	});

	it('emits a sourcemap carrying the authored source when the module transforms', async () => {
		const id = '/project/src/agents/triage.ts';
		const result = await transformUseAgentModule({
			code: [`'use agent';`, `export function Triage() { return 'triage'; }`].join('\n'),
			id,
			filePath: id,
			agents: [{ exportName: 'Triage', agentName: 'Triage' }],
		});

		// Composed sourcemaps lose the authored module unless the map carries it.
		expect(result?.map.sources).toEqual([id]);
		expect(result?.map.sourcesContent?.[0]).toContain(`'use agent';`);
	});
});
