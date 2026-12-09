import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { build, createServer, type Plugin } from 'vite';
import { describe, expect, it } from 'vitest';
import { markdownImportPlugin } from '../src/markdown-import-plugin.ts';

async function resolveId(
	plugin: Plugin,
	source: string,
	importer: string,
	options: { scan?: boolean } = {},
) {
	const hook = plugin.resolveId;
	if (typeof hook !== 'function') throw new Error('Expected a resolveId hook');
	return hook.call({} as never, source, importer, options as never);
}

/** A package.json `imports` map plus the Flue markdown/skill fixture files. */
async function writeSubpathFixture(root: string): Promise<void> {
	await fs.promises.mkdir(path.join(root, 'src', 'prompts'), { recursive: true });
	await fs.promises.mkdir(path.join(root, 'src', 'skills', 'example'), { recursive: true });
	await fs.promises.writeFile(
		path.join(root, 'package.json'),
		JSON.stringify(
			{
				name: 'flue-markdown-subpath',
				private: true,
				type: 'module',
				imports: { '#src/*': './src/*' },
			},
			null,
			2,
		),
	);
	await fs.promises.writeFile(
		path.join(root, 'src', 'prompts', 'core.md'),
		'# Core prompt\n\nhello world',
	);
	await fs.promises.writeFile(
		path.join(root, 'src', 'prompts', 'relative.md'),
		'# Relative prompt\n\nrelative world',
	);
	await fs.promises.writeFile(
		path.join(root, 'src', 'skills', 'example', 'SKILL.md'),
		'---\nname: example\ndescription: An example skill.\n---\n# Example\n\nskill body',
	);
}

/** The concatenated chunk code of a single-entry lib build (write: false). */
async function bundleCode(root: string): Promise<string> {
	const result = await build({
		root,
		logLevel: 'silent',
		resolve: {
			// The virtual skill module imports `@flue/runtime/internal`;
			// point it at the built package from this repo's workspace.
			alias: {
				'@flue/runtime/internal': await import.meta.resolve('@flue/runtime/internal'),
			},
		},
		plugins: [markdownImportPlugin()],
		build: {
			write: false,
			lib: { entry: path.join(root, 'src', 'main.ts'), formats: ['es'] },
		},
	});
	const chunks = (Array.isArray(result) ? result : [result]).flatMap((bundle) => {
		if (!('output' in bundle)) return []; // build() can also return a watcher
		return bundle.output;
	});
	return chunks
		.filter((output) => output.type === 'chunk')
		.map((output) => output.code)
		.join('\n');
}

describe('markdownImportPlugin()', () => {
	it('rewrites markdown imports when the importer is a .tsx or .jsx module containing JSX', async () => {
		const fixtureRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'flue-markdown-jsx-'));
		try {
			await fs.promises.mkdir(path.join(fixtureRoot, 'src'), { recursive: true });
			await fs.promises.writeFile(path.join(fixtureRoot, 'src', 'instructions.md'), '# Be brief\n');
			await fs.promises.writeFile(
				path.join(fixtureRoot, 'src', 'view.tsx'),
				[
					"import type { ReactNode } from 'react';",
					"import instructions from './instructions.md';",
					'export const view: ReactNode = <div>{instructions}</div>;',
					'',
				].join('\n'),
			);
			await fs.promises.writeFile(
				path.join(fixtureRoot, 'src', 'view.jsx'),
				[
					"import instructions from './instructions.md';",
					'export const view = <div>{instructions}</div>;',
					'',
				].join('\n'),
			);

			const server = await createServer({
				root: fixtureRoot,
				configFile: false,
				logLevel: 'silent',
				// Classic JSX needs no runtime import, so the fixture needs no React install.
				oxc: { jsx: { runtime: 'classic' } },
				plugins: [markdownImportPlugin()],
				server: { middlewareMode: true, fs: { allow: [fs.realpathSync(fixtureRoot)] } },
			});
			try {
				const tsx = await server.transformRequest('/src/view.tsx');
				expect(tsx?.code).toContain('__x00__flue-markdown:');
				const jsx = await server.transformRequest('/src/view.jsx');
				expect(jsx?.code).toContain('__x00__flue-markdown:');
			} finally {
				await server.close();
			}
		} finally {
			await fs.promises.rm(fixtureRoot, { recursive: true, force: true });
		}
	});

	it('leaves a SKILL.md edge to the Agents SDK when its virtual skill registry imports it', async () => {
		await expect(
			resolveId(
				markdownImportPlugin(),
				'/workspace/src/skills/example/SKILL.md',
				'\0agents:skills:/workspace/src/skills',
			),
		).resolves.toBeNull();
	});

	it('leaves a SKILL.md edge to Vite when its dependency scan, which runs no transforms, resolves it', async () => {
		await expect(
			resolveId(
				markdownImportPlugin(),
				'../skills/example/SKILL.md',
				'/workspace/src/agents/triage.ts',
				{ scan: true },
			),
		).resolves.toBeNull();
	});

	// The fixture's package.json maps `#src/*` to `./src/*`. Both Flue forms
	// must be transformed (an untransformed one reaches Vite as raw Markdown
	// parsed as JS), and `#src/skills/example/SKILL.md?url` proves Vite — not
	// Flue's text loader — owns the queried skill edge.
	it('builds .md and SKILL.md imports when they go through a package.json imports map', async () => {
		const fixtureRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'flue-markdown-subpath-'));
		try {
			await writeSubpathFixture(fixtureRoot);
			await fs.promises.writeFile(
				path.join(fixtureRoot, 'src', 'main.ts'),
				[
					"import core from '#src/prompts/core.md';",
					"import raw from '#src/prompts/core.md?raw';",
					"import relative from './prompts/relative.md';",
					"import skill from '#src/skills/example/SKILL.md';",
					"import skillUrl from '#src/skills/example/SKILL.md?url';",
					'console.log(core, raw, relative, skill, skillUrl);',
					'',
				].join('\n'),
			);

			const code = await bundleCode(fixtureRoot);

			// Subpath and relative .md imports both load as markdown text.
			expect(code).toContain('# Core prompt');
			expect(code).toContain('hello world');
			expect(code).toContain('# Relative prompt');
			expect(code).toContain('relative world');
			// The subpath SKILL.md import is packaged as a skill.
			expect(code).toContain('An example skill.');
			expect(code).toContain('# Example\\n\\nskill body');
			// `#src/skills/example/SKILL.md?url` stays a Vite-native query: it is
			// inlined as a data URL rather than going through Flue's loader.
			expect(code).toContain('data:text/markdown;base64,');
		} finally {
			await fs.promises.rm(fixtureRoot, { recursive: true, force: true });
		}
	});

	it('fails the build naming the file when a skill directory contains a binary file', async () => {
		const fixtureRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'flue-markdown-binary-'));
		try {
			await writeSubpathFixture(fixtureRoot);
			await fs.promises.writeFile(
				path.join(fixtureRoot, 'src', 'skills', 'example', 'logo.png'),
				new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
			);
			await fs.promises.writeFile(
				path.join(fixtureRoot, 'src', 'main.ts'),
				"import skill from '#src/skills/example/SKILL.md';\nconsole.log(skill);\n",
			);

			await expect(bundleCode(fixtureRoot)).rejects.toThrow('binary file "logo.png"');
		} finally {
			await fs.promises.rm(fixtureRoot, { recursive: true, force: true });
		}
	});

	// `#` and `?` are legal in POSIX file and directory names (and `#` on
	// Windows): a resolved filesystem id must not be treated like a raw import
	// specifier. Vite resolves JavaScript from this root fine; the plugin must
	// read the Markdown files as-is instead of truncating at the `#`.
	it('keeps # in resolved filesystem paths when the project root contains it', async () => {
		const fixtureBase = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'flue-markdown-subpath-'));
		const fixtureRoot = path.join(fixtureBase, 'project-#-copy');
		try {
			await writeSubpathFixture(fixtureRoot);
			await fs.promises.writeFile(
				path.join(fixtureRoot, 'src', 'main.ts'),
				[
					"import core from '#src/prompts/core.md';",
					"import relative from './prompts/relative.md';",
					'console.log(core, relative);',
					'',
				].join('\n'),
			);

			const code = await bundleCode(fixtureRoot);

			expect(code).toContain('# Core prompt');
			expect(code).toContain('relative world');
		} finally {
			await fs.promises.rm(fixtureBase, { recursive: true, force: true });
		}
	});
});
