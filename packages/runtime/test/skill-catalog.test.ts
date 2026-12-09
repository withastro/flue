import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
} from '@earendil-works/pi-ai';
import { MemoryStorage, type Report } from '@earendil-works/pi-durable';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlueInstance } from '../src/instance.ts';
import { setProvider, useModel } from '../src/model.ts';
import { local } from '../src/node/local.ts';
import { onReport } from '../src/report.ts';
import { type SandboxDriver, sandboxFromDriver, useSandbox } from '../src/sandbox.ts';
import { createSkillReference, defineSkill, parseSkillMarkdown, useSkill } from '../src/skill.ts';
import { defineTool, useTool } from '../src/tool.ts';

let faux: FauxProviderHandle;
let model: string;
const dirs: string[] = [];

function createProvider(): void {
	faux = fauxProvider({ provider: `pi-skills-${crypto.randomUUID()}` });
	setProvider(faux.provider);
	model = `${faux.provider.id}/${faux.getModel().id}`;
}

/** Deliver one message and wait for the answer text. */
async function prompt(instance: FlueInstance, message: string): Promise<string> {
	const receipt = await instance.submit({ kind: 'user', body: message });
	const reply = await instance.read(receipt.submissionId);
	expect(reply.status).toBe('done');
	return reply.text;
}

async function workspace(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'flue-pi-skills-'));
	dirs.push(dir);
	return dir;
}

/**
 * A sandbox driver over a local directory that logs every call, standing in
 * for a remote driver whose calls are round trips. `exec` runs the command
 * with `/bin/sh` in the directory.
 */
function recordingDriver(): { driver: SandboxDriver; calls: string[] } {
	const calls: string[] = [];
	const run = promisify(execFile);
	const driver: SandboxDriver = {
		readFile: async (path) => {
			calls.push('readFile');
			return new Uint8Array(await fs.readFile(path));
		},
		writeFile: async (path, content) => {
			calls.push('writeFile');
			await fs.writeFile(path, content);
		},
		stat: async (path) => {
			calls.push('stat');
			const stat = await fs.stat(path);
			return { isFile: stat.isFile(), isDirectory: stat.isDirectory(), size: stat.size };
		},
		readdir: async (path) => {
			calls.push('readdir');
			return fs.readdir(path);
		},
		mkdir: async (path, mkdirOptions) => {
			calls.push('mkdir');
			await fs.mkdir(path, mkdirOptions);
		},
		rm: async (path, rmOptions) => {
			calls.push('rm');
			await fs.rm(path, rmOptions);
		},
		exec: async (command, execOptions) => {
			calls.push('exec');
			try {
				const { stdout, stderr } = await run('/bin/sh', ['-c', command], {
					cwd: execOptions?.cwd,
				});
				return { stdout, stderr, exitCode: 0 };
			} catch (error) {
				const failed = error as { stdout?: string; stderr?: string; code?: number };
				return {
					stdout: failed.stdout ?? '',
					stderr: failed.stderr ?? '',
					exitCode: failed.code ?? 1,
				};
			}
		},
	};
	return { driver, calls };
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('useSkill()', () => {
	it('lists declared skills in the system prompt and offers activate_skill when an agent uses useSkill()', async () => {
		createProvider();
		let systemPrompt = '';
		let offered: string[] = [];
		faux.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				offered = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage('ok');
			},
		]);
		function Triage() {
			useModel(model);
			useSkill(
				defineSkill({
					name: 'triage-reproduce',
					description: 'Deep instructions for reproducing a reported issue.',
					instructions: 'Reproduce carefully, starting from a minimal project.',
				}),
			);
			return 'Issue triage agent.';
		}
		const instance = await FlueInstance.open({
			agent: Triage,
			agentName: 'triage',
			id: 'triage-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('ok');
		expect(systemPrompt).toContain(
			'- **triage-reproduce** — Deep instructions for reproducing a reported issue.',
		);
		expect(systemPrompt).not.toContain('Reproduce carefully');
		expect(offered).toEqual(['activate_skill']);
		await instance.close();
	});

	it('omits the skills section and tools when an agent declares no skills and has no sandbox', async () => {
		createProvider();
		let systemPrompt = '';
		let offered: string[] = [];
		faux.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				offered = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage('ok');
			},
		]);
		function Plain() {
			useModel(model);
			return 'Plain agent.';
		}
		const instance = await FlueInstance.open({
			agent: Plain,
			agentName: 'plain',
			id: 'plain-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('ok');
		expect(systemPrompt).not.toContain('<skills>');
		expect(offered).toEqual([]);
		await instance.close();
	});

	it('returns the packaged instructions and serves a supporting file when activate_skill names a declared skill', async () => {
		createProvider();
		const reference = defineSkill({
			name: 'release-notes',
			description: 'How this project writes release notes.',
			instructions: 'Write one line per change.',
			files: { 'templates/entry.md': '- <scope>: <summary>\n' },
		});
		let offered: string[] = [];
		let activation = '';
		let resource = '';
		faux.setResponses([
			(context) => {
				offered = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(fauxToolCall('activate_skill', { name: 'release-notes' }), {
					stopReason: 'toolUse',
				});
			},
			(context) => {
				activation = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage(
					fauxToolCall('read_skill_resource', {
						path: '/.flue/packaged-skills/release-notes/templates/entry.md',
					}),
					{ stopReason: 'toolUse' },
				);
			},
			(context) => {
				resource = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('done');
			},
		]);
		function Release() {
			useModel(model);
			useSkill(reference);
			return 'Release agent.';
		}
		const instance = await FlueInstance.open({
			agent: Release,
			agentName: 'release',
			id: 'release-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(offered).toEqual(['activate_skill', 'read_skill_resource']);
		expect(activation).toContain('Run the skill named \\"release-notes\\".');
		expect(activation).toContain('Write one line per change.');
		expect(activation).toContain(
			'Paths are relative to the skill directory, /.flue/packaged-skills/release-notes/.',
		);
		expect(activation).toContain('\\n- templates/entry.md\\n');
		expect(resource).toContain('- <scope>: <summary>');
		await instance.close();
	});

	it('serves a supporting file when read_skill_resource gets its path relative to the skill directory', async () => {
		createProvider();
		const reference = createSkillReference({
			name: 'product-guide',
			description: 'Answers product questions.',
			instructions: 'Read [Pipes](references/pipes.md) before answering.',
			files: { 'references/pipes.md': 'Pipes move events.\n' },
		});
		let resource = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('read_skill_resource', { path: 'references/pipes.md' }), {
				stopReason: 'toolUse',
			}),
			(context) => {
				resource = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('done');
			},
		]);
		function Guide() {
			useModel(model);
			useSkill(reference);
			return 'Product agent.';
		}
		const instance = await FlueInstance.open({
			agent: Guide,
			agentName: 'guide',
			id: 'guide-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(resource).toContain('Pipes move events.');
		await instance.close();
	});

	it('answers with the available names when activate_skill names an unknown skill', async () => {
		createProvider();
		let miss = '';
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('activate_skill', { name: 'deploy' }), {
				stopReason: 'toolUse',
			}),
			(context) => {
				miss = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('done');
			},
		]);
		function Triage() {
			useModel(model);
			useSkill({ name: 'triage', description: 'Triage issues.', instructions: 'Triage.' });
			useSkill({ name: 'review', description: 'Review changes.', instructions: 'Review.' });
			return 'Triage agent.';
		}
		const instance = await FlueInstance.open({
			agent: Triage,
			agentName: 'triage',
			id: 'triage-2',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(miss).toContain(
			'Skill \\"deploy\\" is not available. Available skills: triage, review.',
		);
		await instance.close();
	});

	it('discovers AGENTS.md and workspace skills from the sandbox working directory when an agent uses useSandbox()', async () => {
		createProvider();
		const dir = await workspace();
		await writeFile(join(dir, 'AGENTS.md'), '# Project\n\nAlways run the linter.\n');
		await mkdir(join(dir, '.agents/skills/deploy'), { recursive: true });
		await writeFile(
			join(dir, '.agents/skills/deploy/SKILL.md'),
			'---\nname: deploy\ndescription: Ship a release to production.\n---\nRun the deploy script from scripts/deploy.sh.\n',
		);
		await mkdir(join(dir, '.agents/skills/broken'), { recursive: true });
		await writeFile(join(dir, '.agents/skills/broken/SKILL.md'), 'no frontmatter here\n');
		const warnings: string[] = [];
		let systemPrompt = '';
		let offered: string[] = [];
		let activation = '';
		faux.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				offered = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(fauxToolCall('activate_skill', { name: 'deploy' }), {
					stopReason: 'toolUse',
				});
			},
			(context) => {
				activation = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('done');
			},
		]);
		function Shell() {
			useModel(model);
			useSandbox(() => local({ cwd: dir }), []);
			useSkill({ name: 'triage', description: 'Triage issues.', instructions: 'Triage.' });
			return 'Shell agent.';
		}
		vi.spyOn(console, 'warn').mockImplementation((message: string) => {
			warnings.push(message);
		});
		const instance = await FlueInstance.open({
			agent: Shell,
			agentName: 'shell',
			id: 'shell-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('done');
		expect(systemPrompt).toContain('Always run the linter.');
		expect(systemPrompt).toContain('- **triage** — Triage issues.');
		expect(systemPrompt).toContain('- **deploy** — Ship a release to production.');
		expect(systemPrompt).not.toContain('broken');
		expect(offered).toContain('activate_skill');
		expect(activation).toContain('Run the deploy script from scripts/deploy.sh.');
		expect(activation).toContain(`Base directory: ${join(dir, '.agents/skills/deploy')}`);
		expect(
			warnings.some((message) => message.includes('Skipping invalid workspace skill "broken"')),
		).toBe(true);
		await instance.close();
	});
});

describe('useSandbox() workspace discovery', () => {
	it('reads the instruction files and every workspace skill in one sandbox call when the sandbox has a shell', async () => {
		createProvider();
		const dir = await workspace();
		await writeFile(join(dir, 'AGENTS.md'), 'Always run the linter.\n');
		await writeFile(join(dir, 'CLAUDE.md'), 'Prefer small commits.\n');
		for (const name of ['deploy', 'review', 'triage']) {
			await mkdir(join(dir, `.agents/skills/${name}`), { recursive: true });
			await writeFile(
				join(dir, `.agents/skills/${name}/SKILL.md`),
				`---\nname: ${name}\ndescription: The ${name} procedure.\n---\nSteps for ${name}.\n`,
			);
		}
		const { driver, calls } = recordingDriver();
		let systemPrompt = '';
		let callsBeforeRequest: string[] = [];
		faux.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				callsBeforeRequest = [...calls];
				return fauxAssistantMessage('ok');
			},
		]);
		function Remote() {
			useModel(model);
			useSandbox(() => sandboxFromDriver(driver, dir), []);
			return 'Remote agent.';
		}
		const instance = await FlueInstance.open({
			agent: Remote,
			agentName: 'remote',
			id: 'remote-1',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('ok');
		expect(callsBeforeRequest).toEqual(['exec']);
		expect(systemPrompt).toContain('Always run the linter.\n\nPrefer small commits.');
		expect(systemPrompt).toContain('- **deploy** — The deploy procedure.');
		expect(systemPrompt).toContain('- **review** — The review procedure.');
		expect(systemPrompt).toContain('- **triage** — The triage procedure.');
		await instance.close();
	});

	it('reports an error with the exit code and stderr when the scan command fails', async () => {
		createProvider();
		const dir = await workspace();
		const { driver } = recordingDriver();
		const broken: SandboxDriver = {
			...driver,
			exec: async () => ({ stdout: '', stderr: 'sh: cat: not found', exitCode: 127 }),
		};
		const reported: Report[] = [];
		let systemPrompt = '';
		faux.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				return fauxAssistantMessage('ok');
			},
		]);
		function Remote() {
			useModel(model);
			useSandbox(() => sandboxFromDriver(broken, dir), []);
			return 'Remote agent.';
		}
		onReport((report) => reported.push(report));
		const instance = await FlueInstance.open({
			agent: Remote,
			agentName: 'remote',
			id: 'remote-broken',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'go')).toBe('ok');
		expect(reported).toContainEqual(
			expect.objectContaining({
				kind: 'extension_error',
				error: expect.objectContaining({
					message: expect.stringContaining(
						'the scan command exited with code 127; stderr: sh: cat: not found',
					),
				}),
			}),
		);
		expect(systemPrompt).not.toContain('<skills>');
		await instance.close();
	});

	it('scans the workspace once per message when a run makes several model requests', async () => {
		createProvider();
		const dir = await workspace();
		await mkdir(join(dir, '.agents/skills/deploy'), { recursive: true });
		await writeFile(
			join(dir, '.agents/skills/deploy/SKILL.md'),
			'---\nname: deploy\ndescription: Ship a release.\n---\nRun scripts/deploy.sh.\n',
		);
		const { driver, calls } = recordingDriver();
		const prompts: string[] = [];
		let activation = '';
		faux.setResponses([
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage(fauxToolCall('change_workspace', {}), {
					stopReason: 'toolUse',
				});
			},
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage(fauxToolCall('activate_skill', { name: 'deploy' }), {
					stopReason: 'toolUse',
				});
			},
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				activation = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage('first done');
			},
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage('second done');
			},
		]);
		function Remote() {
			useModel(model);
			useSandbox(() => sandboxFromDriver(driver, dir), []);
			useTool(
				defineTool({
					name: 'change_workspace',
					description: 'Edit the deploy skill and add a review skill.',
					input: v.object({}),
					run: async () => {
						await writeFile(
							join(dir, '.agents/skills/deploy/SKILL.md'),
							'---\nname: deploy\ndescription: Ship a release.\n---\nRun scripts/release.sh.\n',
						);
						await mkdir(join(dir, '.agents/skills/review'), { recursive: true });
						await writeFile(
							join(dir, '.agents/skills/review/SKILL.md'),
							'---\nname: review\ndescription: Review a change.\n---\nRead the diff.\n',
						);
						return 'changed';
					},
				}),
			);
			return 'Remote agent.';
		}
		const instance = await FlueInstance.open({
			agent: Remote,
			agentName: 'remote',
			id: 'remote-once',
			storage: new MemoryStorage(),
		});
		expect(await prompt(instance, 'first')).toBe('first done');
		expect(calls.filter((call) => call === 'exec')).toHaveLength(1);
		expect(prompts.slice(0, 3).every((text) => !text.includes('**review**'))).toBe(true);
		expect(activation).toContain('Run scripts/release.sh.');

		expect(await prompt(instance, 'second')).toBe('second done');
		expect(calls.filter((call) => call === 'exec')).toHaveLength(2);
		expect(prompts[3]).toContain('- **review** — Review a change.');
		await instance.close();
	});
});

describe('defineSkill()', () => {
	it('names every invalid field when a definition violates name and file rules', () => {
		expect(() =>
			defineSkill({
				name: 'Café Review',
				description: 'Reviews code changes.',
				instructions: 'Inspect the patch.',
				files: { '../secret.txt': 'secret', 'SKILL.md': 'override' },
			}),
		).toThrow(
			'[flue] defineSkill() name: must be 1-64 lowercase ASCII letters, numbers, and single hyphens, neither leading nor trailing; ' +
				'files["../secret.txt"]: must be a safe relative path and must not be SKILL.md; ' +
				'files["SKILL.md"]: must be a safe relative path and must not be SKILL.md.',
		);
	});
});

describe('parseSkillMarkdown()', () => {
	it('ignores unknown frontmatter fields when a third-party skill carries host-specific extras', () => {
		expect(
			parseSkillMarkdown(
				'---\nname: pdf-processing\ndescription: Useful.\nversion: 2.1\nauthor: example-org\n---\nBody',
				{
					directoryName: 'pdf-processing',
					path: '/skills/pdf-processing/SKILL.md',
				},
			),
		).toEqual({
			name: 'pdf-processing',
			description: 'Useful.',
			body: 'Body',
		});
	});
});
