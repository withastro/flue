import { describe, expect, it } from 'vitest';
import { cloudflareEntryOptimizeDeps, generateCloudflareEntry } from '../src/cloudflare-entry.ts';

describe('generateCloudflareEntry()', () => {
	it('emits one import per module file and one DO class per agent export when a file exports several agents', () => {
		const entry = generateCloudflareEntry({
			appEntry: '/proj/src/app.ts',
			cloudflareEntry: undefined,
			providers: undefined,
			agents: [
				{
					agentName: 'Zeta',
					exportName: 'Zeta',
					filePath: '/proj/src/agents/team.ts',
					className: 'FlueZetaAgent',
				},
				{
					agentName: 'Alpha',
					exportName: 'Alpha',
					filePath: '/proj/src/agents/team.ts',
					className: 'FlueAlphaAgent',
				},
			],
		});

		// One namespace import for the shared file.
		expect(entry).toContain(`import * as __flue_agent_module_0__ from "/proj/src/agents/team.ts";`);
		expect(entry).not.toContain('__flue_agent_module_1__');

		// Two registrations and two DO classes off the same namespace.
		expect(entry).toContain(`{ agentName: "Zeta", agent: __flue_agent_module_0__["Zeta"] },`);
		expect(entry).toContain(`{ agentName: "Alpha", agent: __flue_agent_module_0__["Alpha"] },`);
		expect(entry).toContain('export const FlueZetaAgent = createFlueAgentClass({');
		expect(entry).toContain('export const FlueAlphaAgent = createFlueAgentClass({');
	});

	it('uses forward slashes in import specifiers when paths have Windows separators', () => {
		const entry = generateCloudflareEntry({
			appEntry: 'C:\\proj\\src\\app.ts',
			cloudflareEntry: undefined,
			providers: undefined,
			agents: [
				{
					agentName: 'Echo',
					exportName: 'Echo',
					filePath: 'C:\\proj\\src\\agents\\echo.ts',
					className: 'FlueEchoAgent',
				},
			],
		});
		expect(entry).toContain(`import userApp from "C:/proj/src/app.ts";`);
		expect(entry).toContain(
			`import * as __flue_agent_module_0__ from "C:/proj/src/agents/echo.ts";`,
		);
	});
});

describe('cloudflareEntryOptimizeDeps()', () => {
	const agent = (filePath: string, agentName: string) => ({
		agentName,
		exportName: agentName,
		filePath,
		className: `Flue${agentName}Agent`,
	});

	it("points the scan at the generated entry's imports and pre-bundles its bare imports when the runtime is installed", () => {
		const deps = cloudflareEntryOptimizeDeps({
			root: '/proj',
			appEntry: '/proj/src/app.ts',
			cloudflareEntry: '/proj/src/cloudflare.ts',
			providers: ['anthropic', 'cloudflare'],
			agents: [
				agent('/proj/src/agents/(group)/triage.ts', 'Triage'),
				agent('/proj/src/agents/(group)/triage.ts', 'Review'),
			],
			runtimeInstalled: true,
			projectReachesAgents: false,
		});
		expect(deps.entries).toEqual([
			'src/app.ts',
			'src/cloudflare.ts',
			'src/agents/\\(group\\)/triage.ts',
		]);
		expect(deps.include).toEqual([
			'@flue/vite > agents',
			'@flue/vite > agents/harness/pi',
			'@flue/runtime',
			'@flue/runtime/internal',
			'@flue/runtime/cloudflare/internal',
			'@flue/runtime/cloudflare',
			'@flue/runtime > @earendil-works/pi-ai/providers/anthropic',
		]);
	});
});
