import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	AgentIdentifierCollisionError,
	AnonymousAgentExportError,
	DuplicateAgentNameError,
	InvalidAgentNameError,
	scanAgents,
} from '../src/agent-scan.ts';

/** One exported capitalized agent function. */
function agentBody(name: string): string {
	return `export function ${name}() {\n  return 'be helpful';\n}`;
}

const fixtureRoots: string[] = [];

afterEach(async () => {
	await Promise.all(
		fixtureRoots.splice(0).map((root) => fs.promises.rm(root, { recursive: true, force: true })),
	);
});

/** Writes an on-disk fixture tree and returns its root directory. */
async function makeFixture(files: Record<string, string>): Promise<string> {
	const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'flue-agent-scan-'));
	fixtureRoots.push(root);
	for (const [relativePath, content] of Object.entries(files)) {
		const filePath = path.join(root, relativePath);
		await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
		await fs.promises.writeFile(filePath, content);
	}
	// macOS tmpdir is a symlink (/var → /private/var); resolve so result
	// paths compare cleanly against fixture paths.
	return fs.promises.realpath(root);
}

async function expectRejection<T extends Error>(
	scan: Promise<unknown>,
	errorClass: new (...args: never[]) => T,
): Promise<T> {
	try {
		await scan;
	} catch (error) {
		expect(error).toBeInstanceOf(errorClass);
		return error as T;
	}
	expect.unreachable('expected the scan to reject');
}

describe('scanAgents()', () => {
	it('finds directive-marked modules recursively and derives durable identifiers when the source root nests them', async () => {
		const root = await makeFixture({
			'agents/triage.ts': `'use agent';\n${agentBody('Triage')}`,
			'nested/deeper/escalation.ts': `'use agent';\n${agentBody('EscalationBot')}`,
			'app.ts': `export default {};`,
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results).toEqual([
			{
				filePath: path.join(root, 'agents/triage.ts'),
				exportName: 'Triage',
				agentName: 'Triage',
				className: 'FlueTriageAgent',
			},
			{
				filePath: path.join(root, 'nested/deeper/escalation.ts'),
				exportName: 'EscalationBot',
				agentName: 'EscalationBot',
				className: 'FlueEscalationBotAgent',
			},
		]);
	});

	it('lists every agent in source order when one module exports several', async () => {
		const root = await makeFixture({
			'agents/team.ts': [
				`'use agent';`,
				agentBody('Zeta'),
				agentBody('Alpha'),
				`export const Middle = () => 'arrow agents count';`,
			].join('\n'),
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results.map((result) => result.agentName)).toEqual(['Zeta', 'Alpha', 'Middle']);
		expect(results.map((result) => result.exportName)).toEqual(['Zeta', 'Alpha', 'Middle']);
	});

	it('lists only the capitalized exported functions when a module exports other values', async () => {
		const root = await makeFixture({
			'agents/mixed.ts': [
				`'use agent';`,
				agentBody('Agent'),
				`export function helper() { return 1; }`, // lowercase → helper
				`export const also = () => 2;`, // lowercase → helper
				`export const SCHEMA_LIKE = { shape: true };`, // not a function
				`export class Machine {}`, // classes are never agents
				`function Hidden() {}`, // not exported
			].join('\n'),
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results.map((result) => result.agentName)).toEqual(['Agent']);
	});

	it('lists a named default-exported function under the default export when the module has one', async () => {
		const root = await makeFixture({
			'agents/main.ts': `'use agent';\nexport default function MainAgent() { return 'x'; }`,
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results).toMatchObject([
			{ exportName: 'default', agentName: 'MainAgent', className: 'FlueMainAgentAgent' },
		]);
	});

	it('lists local functions under the exported name when they are exported via specifiers', async () => {
		const root = await makeFixture({
			'agents/specifiers.ts': [
				`'use agent';`,
				`function Original() { return 'x'; }`,
				`const Arrow = () => 'y';`,
				`export { Original, Arrow as Renamed };`,
			].join('\n'),
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results.map((result) => [result.exportName, result.agentName])).toEqual([
			['Original', 'Original'],
			['Renamed', 'Renamed'],
		]);
	});

	it('lists an agent only where it is defined when another module re-exports it', async () => {
		const root = await makeFixture({
			'agents/source.ts': `'use agent';\n${agentBody('Actual')}`,
			'agents/hub.ts': [
				`'use agent';`,
				agentBody('HubAgent'),
				`export { Actual as Smuggled } from './source.ts';`,
				`export * from './source.ts';`,
			].join('\n'),
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results.map((result) => result.agentName)).toEqual(['HubAgent', 'Actual']);
	});

	it('rejects the module when a default-exported function is anonymous', async () => {
		const root = await makeFixture({
			'agents/anonymous.ts': `'use agent';\nexport default function () { return 'x'; }`,
		});
		const error = await expectRejection(
			scanAgents({ sourceRoot: root }),
			AnonymousAgentExportError,
		);
		expect(error.filePath).toBe(path.join(root, 'agents/anonymous.ts'));

		const arrow = await makeFixture({
			'agents/arrow.ts': `'use agent';\nexport default () => 'x';`,
		});
		await expectRejection(scanAgents({ sourceRoot: arrow }), AnonymousAgentExportError);
	});

	it('ignores the directive string when it sits outside the prologue', async () => {
		const root = await makeFixture({
			'after-import.ts': `import * as os from 'node:os';\n'use agent';\nexport default os;`,
			'after-statement.ts': `const x = 1;\n'use agent';\nexport default x;`,
			'in-function.ts': `export default function run() {\n  'use agent';\n}`,
			'as-expression.ts': `const marker = 'use agent';\nexport default marker;`,
			'in-larger-expression.ts': `('use agent').length;\nexport default 1;`,
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results).toEqual([]);
	});

	it('scans only .ts, .mts, .js and .mjs modules when other extensions carry the directive', async () => {
		const root = await makeFixture({
			'agent-a.ts': `'use agent';\n${agentBody('AgentA')}`,
			'agent-b.mts': `'use agent';\n${agentBody('AgentB')}`,
			'agent-c.js': `'use agent';\n${agentBody('AgentC')}`,
			'agent-d.mjs': `'use agent';\n${agentBody('AgentD')}`,
			'agent-e.tsx': `'use agent';\n${agentBody('AgentE')}`,
			'agent-f.txt': `'use agent';`,
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results.map((result) => result.agentName)).toEqual([
			'AgentA',
			'AgentB',
			'AgentC',
			'AgentD',
		]);
	});

	it('skips dependency, build-output, generated and dot directories and dotfiles when they carry the directive', async () => {
		const root = await makeFixture({
			'kept.ts': `'use agent';\n${agentBody('Kept')}`,
			'node_modules/dep/agent-a.ts': `'use agent';\n${agentBody('DepA')}`,
			'nested/node_modules/dep/agent-b.ts': `'use agent';\n${agentBody('DepB')}`,
			'dist/agent-c.ts': `'use agent';\n${agentBody('DistC')}`,
			'.cloudflare/agent-f.ts': `'use agent';\n${agentBody('GenF')}`,
			'.hidden/agent-g.ts': `'use agent';\n${agentBody('HidG')}`,
			'.dotfile-agent.ts': `'use agent';\n${agentBody('DotH')}`,
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results.map((result) => result.agentName)).toEqual(['Kept']);
	});

	it('scans only the glob matches and keeps the standard exclusions when an agents glob is set', async () => {
		const root = await makeFixture({
			'agents/triage.ts': `'use agent';\n${agentBody('Triage')}`,
			'agents/node_modules/dep/vendored.ts': `'use agent';\n${agentBody('Vendored')}`,
			'elsewhere/other.ts': `'use agent';\n${agentBody('Other')}`,
		});

		const results = await scanAgents({ sourceRoot: root, agents: 'agents/**/*.ts' });

		expect(results.map((result) => result.agentName)).toEqual(['Triage']);
	});

	it('rejects the scan with both file paths when two files declare the same agent name', async () => {
		const root = await makeFixture({
			'agents/triage.ts': `'use agent';\n${agentBody('Triage')}`,
			'more/other.mts': `'use agent';\n${agentBody('Triage')}`,
			'unique.ts': `'use agent';\n${agentBody('Unique')}`,
		});

		const error = await expectRejection(scanAgents({ sourceRoot: root }), DuplicateAgentNameError);
		expect(error.duplicates).toEqual([
			{
				agentName: 'Triage',
				filePaths: [
					`${path.join(root, 'agents/triage.ts')}#Triage`,
					`${path.join(root, 'more/other.mts')}#Triage`,
				],
			},
		]);
	});

	it('rejects the scan when distinct names collide on generated durable identifiers', async () => {
		// Both identities are legal and distinct, but the kebab/camel folding
		// of agentClassName() maps them to the same Durable Object class.
		const root = await makeFixture({
			'agents/pascal.ts': `'use agent';\n${agentBody('IssueTriage')}`,
			'agents/kebab.ts': `'use agent';\n${agentBody('Kebab')}\nKebab.agentName = 'issue-triage';`,
		});

		const error = await expectRejection(
			scanAgents({ sourceRoot: root }),
			AgentIdentifierCollisionError,
		);
		expect(error.collisions.map((collision) => collision.identifier)).toEqual([
			'FlueIssueTriageAgent',
		]);
		expect(error.collisions[0]?.agents).toEqual(
			expect.arrayContaining([
				{ agentName: 'IssueTriage', filePath: path.join(root, 'agents/pascal.ts') },
				{ agentName: 'issue-triage', filePath: path.join(root, 'agents/kebab.ts') },
			]),
		);
	});

	it('accepts PascalCase and kebab-case names and rejects the scan when a name is neither', async () => {
		const valid = await makeFixture({
			'agents/pascal.ts': `'use agent';\n${agentBody('IssueTriage')}`,
			'agents/kebab.ts': `'use agent';\n${agentBody('Kebab')}\nKebab.agentName = 'issue-helper';`,
		});
		const results = await scanAgents({ sourceRoot: valid });
		expect(results.map((result) => result.agentName)).toEqual(['issue-helper', 'IssueTriage']);

		const invalid = await makeFixture({
			'agents/snake.ts': `'use agent';\n${agentBody('Snake_Case')}`,
		});
		const error = await expectRejection(scanAgents({ sourceRoot: invalid }), InvalidAgentNameError);
		expect(error.invalidAgents).toEqual([
			{ agentName: 'Snake_Case', filePath: path.join(invalid, 'agents/snake.ts') },
		]);
	});

	it('skips parsing a file when it lacks the raw directive text', async () => {
		const root = await makeFixture({
			'broken-non-candidate.ts': `const = broken syntax here`,
			'kept.ts': `'use agent';\n${agentBody('Kept')}`,
		});

		const results = await scanAgents({ sourceRoot: root });

		expect(results.map((result) => result.agentName)).toEqual(['Kept']);
	});

	describe('`agentName` static name override', () => {
		it('derives every identifier from the agentName static when the agent sets one', async () => {
			const root = await makeFixture({
				'agents/foo.ts': `'use agent';\n${agentBody('Foo')}\nFoo.agentName = 'issue-triage';`,
			});

			const results = await scanAgents({ sourceRoot: root });

			expect(results).toEqual([
				{
					filePath: path.join(root, 'agents/foo.ts'),
					exportName: 'Foo',
					agentName: 'issue-triage',
					className: 'FlueIssueTriageAgent',
				},
			]);
		});
	});
});
