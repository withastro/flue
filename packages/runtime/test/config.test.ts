import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
	loadFlueConfig,
	mergeFlueConfig,
	parseFlueConfig,
	resolveFlueProject,
} from '../src/config.ts';

const tempDirs: string[] = [];

function tempProject(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flue-config-test-'));
	tempDirs.push(dir);
	return dir;
}

function write(root: string, relative: string, content = ''): string {
	const absolute = path.join(root, relative);
	fs.mkdirSync(path.dirname(absolute), { recursive: true });
	fs.writeFileSync(absolute, content);
	return absolute;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('parseFlueConfig()', () => {
	it('rejects the config when it has unknown fields', () => {
		expect(() => parseFlueConfig({ root: '.' }, 'flue.config.ts')).toThrow(
			/Invalid config in flue\.config\.ts/,
		);
		expect(() => parseFlueConfig({ output: 'dist' })).toThrow(/Invalid config/);
	});
});

describe('mergeFlueConfig()', () => {
	it('takes defined inline fields over file fields when both set them', () => {
		expect(
			mergeFlueConfig(
				{ target: 'node', app: './src/app.ts', agents: 'src/**/*.ts' },
				{ target: 'cloudflare', db: './src/db.ts' },
			),
		).toEqual({
			target: 'cloudflare',
			app: './src/app.ts',
			db: './src/db.ts',
			cloudflare: undefined,
			agents: 'src/**/*.ts',
		});
	});
});

describe('loadFlueConfig()', () => {
	it('loads the default export when the project has a config module', async () => {
		const root = tempProject();
		write(root, 'flue.config.mjs', "export default { target: 'node', agents: 'src/**/*.ts' };\n");

		const loaded = await loadFlueConfig({ cwd: root });

		expect(loaded.configPath).toBe(path.join(root, 'flue.config.mjs'));
		expect(loaded.config).toEqual({ target: 'node', agents: 'src/**/*.ts' });
	});
});

describe('resolveFlueProject()', () => {
	it('finds default entries beneath the source root when the config names none', () => {
		const root = tempProject();
		write(root, 'src/app.ts');
		write(root, 'src/db.mts');

		const project = resolveFlueProject({ root, config: { target: 'node' } });

		expect(project).toEqual({
			root,
			sourceRoot: path.join(root, 'src'),
			target: 'node',
			app: path.join(root, 'src/app.ts'),
			db: path.join(root, 'src/db.mts'),
			cloudflare: undefined,
			agents: undefined,
		});
	});

	it('picks .flue/, then src/, then the root as the source root when they exist', () => {
		const withFlue = tempProject();
		fs.mkdirSync(path.join(withFlue, '.flue'));
		fs.mkdirSync(path.join(withFlue, 'src'));
		expect(resolveFlueProject({ root: withFlue }).sourceRoot).toBe(path.join(withFlue, '.flue'));

		const withSrc = tempProject();
		fs.mkdirSync(path.join(withSrc, 'src'));
		expect(resolveFlueProject({ root: withSrc }).sourceRoot).toBe(path.join(withSrc, 'src'));

		const bare = tempProject();
		expect(resolveFlueProject({ root: bare }).sourceRoot).toBe(bare);
	});
});
