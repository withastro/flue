import * as fs from 'node:fs';
import * as path from 'node:path';
import { build, createServer, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { flue } from '../src/index.ts';
import {
	createFixture,
	type Fixture,
	getAvailablePort,
	TEST_MODEL_MODULE,
	waitFor,
} from './helpers/fixture.ts';

const fixtures: Fixture[] = [];
const servers: ViteDevServer[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.close().catch(() => undefined);
	}
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function markdownImportsFixture(): Fixture {
	const fixture = createFixture({
		'src/test-model.ts': TEST_MODEL_MODULE,
		'src/guide.md': '# Fixture guide\n',
		'src/skills/explore/SKILL.md':
			'---\nname: explore\ndescription: Explore a repository.\n---\nExplore carefully.\n',
		// An odd-named markdown file is NOT a skill import: it loads as markdown
		// text, and userland builds the skill from it with defineSkill().
		'src/prompts/playbook.md': 'Take notes.\n',
		'src/agents/echo.ts': `'use agent';
import { useInstruction, useModel, useSkill } from '@flue/runtime';
import explore from '../skills/explore/SKILL.md';
import guide from '../guide.md';
export function Echo() {
	useModel('flue-test/fake-model');
	useSkill(explore);
	useInstruction(guide);
}
`,
		'src/app.ts': `import { Hono } from 'hono';
import { defineSkill } from '@flue/runtime';
import { createAgentRouter } from '@flue/runtime/routing';
import './test-model.ts';
import { Echo } from './agents/echo.ts';
import explore from './skills/explore/SKILL.md';
import playbook from './prompts/playbook.md';
import guide from './guide.md';

const notes = defineSkill({ name: 'notes', description: 'Note-taking playbook.', instructions: playbook });
const app = new Hono();
app.get('/api/guide', (c) => c.text(guide));
app.get('/api/skill', (c) => c.json({ name: explore.name, notes: notes.name }));
app.route('/agents/echo', createAgentRouter(Echo));
export default app;
`,
	});
	fixtures.push(fixture);
	return fixture;
}

describe('markdown and skill imports (node target)', () => {
	it('serves markdown, SKILL.md, and defineSkill-from-markdown imports when vite dev loads the app', async () => {
		const fixture = markdownImportsFixture();
		const port = await getAvailablePort();
		const server = await createServer({
			root: fixture.root,
			configFile: false,
			logLevel: 'error',
			plugins: flue(),
			server: { port, strictPort: true, host: '127.0.0.1' },
		});
		await server.listen();
		servers.push(server);
		const baseUrl = `http://127.0.0.1:${port}`;

		const guide = await waitFor(
			async () => {
				const response = await fetch(`${baseUrl}/api/guide`);
				return response.ok ? response.text() : false;
			},
			{ description: 'the markdown import route' },
		);
		expect(guide).toBe('# Fixture guide\n');

		const skill = await fetch(`${baseUrl}/api/skill`);
		expect(await skill.json()).toEqual({ name: 'explore', notes: 'notes' });

		const admitted = await fetch(`${baseUrl}/agents/echo/attr-1`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message: { kind: 'user', body: 'hello' } }),
		});
		expect(admitted.status).toBe(202);
	}, 60_000);

	it('packages markdown and SKILL.md imports into the artifact when vite build runs', async () => {
		const fixture = markdownImportsFixture();
		await build({ root: fixture.root, configFile: false, logLevel: 'error', plugins: flue() });

		const distDir = path.join(fixture.root, 'dist');
		const bundle = fs
			.readdirSync(distDir)
			.filter((name) => name.endsWith('.mjs'))
			.map((name) => fs.readFileSync(path.join(distDir, name), 'utf8'))
			.join('\n');
		expect(bundle).toContain('# Fixture guide');
		expect(bundle).toContain('Take notes.');
		expect(bundle).toContain('Explore a repository.');
	}, 120_000);
});
