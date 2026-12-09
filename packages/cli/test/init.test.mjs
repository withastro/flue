import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { sanitizedChildEnv } from './child-env.mjs';

const cli = new URL('../dist/flue.js', import.meta.url);

async function runInit(args) {
	const env = sanitizedChildEnv({ NO_COLOR: '1' });
	delete env.FORCE_COLOR;
	const child = spawn(process.execPath, [cli.pathname, 'init', ...args], {
		stdio: ['ignore', 'pipe', 'pipe'],
		env,
	});
	let stdout = '';
	let stderr = '';
	child.stdout.setEncoding('utf8');
	child.stderr.setEncoding('utf8');
	child.stdout.on('data', (chunk) => {
		stdout += chunk;
	});
	child.stderr.on('data', (chunk) => {
		stderr += chunk;
	});
	const [code] = await once(child, 'exit');
	return { code, stdout, stderr };
}

describe('flue init', () => {
	const dirs = [];
	function tempProjectDir() {
		const dir = mkdtempSync(path.join(tmpdir(), 'flue-init-'));
		dirs.push(dir);
		return dir;
	}
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
	});

	it('scaffolds a local-run node skeleton for --target node', async () => {
		const dir = tempProjectDir();
		const result = await runInit(['--target', 'node', '--root', dir]);
		assert.equal(result.code, 0, result.stderr);

		const config = readFileSync(path.join(dir, 'flue.config.ts'), 'utf8');
		assert.ok(config.includes(`import { defineConfig } from '@flue/runtime/config';`));
		assert.ok(config.includes(`target: 'node'`));

		const hello = readFileSync(path.join(dir, 'src', 'agents', 'hello.ts'), 'utf8');
		assert.ok(hello.startsWith(`'use agent';`));
		assert.ok(hello.includes('export function Hello()'));

		const db = readFileSync(path.join(dir, 'src', 'db.ts'), 'utf8');
		assert.ok(db.includes(`import { sqlite } from '@flue/runtime/node';`));

		const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
		assert.equal(pkg.type, 'module');
		assert.ok(pkg.dependencies['@flue/runtime']);
		assert.ok(pkg.devDependencies['@flue/cli']);
		assert.ok(!pkg.scripts.dev, 'no dev server script without --deploy');
		assert.ok(!pkg.dependencies.hono, 'no hono without --deploy');
		assert.ok(!pkg.devDependencies['@flue/vite'], 'no vite plugin without --deploy');

		for (const file of ['tsconfig.json', '.gitignore', '.env', 'AGENTS.md', 'README.md']) {
			assert.ok(existsSync(path.join(dir, file)), `missing ${file}`);
		}
		const gitignore = readFileSync(path.join(dir, '.gitignore'), 'utf8');
		assert.ok(gitignore.includes('.env'));

		assert.ok(!existsSync(path.join(dir, 'vite.config.ts')), 'no vite config without --deploy');
		assert.ok(!existsSync(path.join(dir, 'src', 'app.ts')), 'no route map without --deploy');
		assert.ok(
			!existsSync(path.join(dir, 'cloudflare.config.ts')),
			'node target writes no cloudflare.config.ts',
		);
		assert.ok(
			!existsSync(path.join(dir, 'src', 'cloudflare.ts')),
			'node target writes no cloudflare.ts',
		);
	});

	it('adds the server setup for --target node --deploy', async () => {
		const dir = tempProjectDir();
		const result = await runInit(['--target', 'node', '--deploy', '--root', dir]);
		assert.equal(result.code, 0, result.stderr);

		const viteConfig = readFileSync(path.join(dir, 'vite.config.ts'), 'utf8');
		assert.ok(viteConfig.includes(`import { flue } from '@flue/vite';`));
		assert.ok(viteConfig.includes('plugins: [flue()]'));
		assert.ok(!viteConfig.includes('cloudflare'));

		const app = readFileSync(path.join(dir, 'src', 'app.ts'), 'utf8');
		assert.ok(app.includes(`import { Hono } from 'hono';`));
		assert.ok(app.includes(`app.route('/agents/hello', createAgentRouter(Hello));`));
		assert.ok(app.includes('export default app;'));

		const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
		assert.equal(pkg.scripts.dev, 'vite dev');
		assert.equal(pkg.scripts.start, 'node dist/server.mjs');
		assert.ok(pkg.dependencies.hono);
		assert.ok(pkg.devDependencies['@flue/vite']);
		assert.ok(!pkg.devDependencies.cf, 'node target needs no cf');

		assert.ok(existsSync(path.join(dir, 'src', 'db.ts')));
		assert.ok(
			!existsSync(path.join(dir, 'cloudflare.config.ts')),
			'node target writes no cloudflare.config.ts',
		);
	});

	it('implies --deploy for the cloudflare target and writes its files', async () => {
		const dir = tempProjectDir();
		const result = await runInit(['--target', 'cloudflare', '--root', dir]);
		assert.equal(result.code, 0, result.stderr);

		const viteConfig = readFileSync(path.join(dir, 'vite.config.ts'), 'utf8');
		assert.ok(viteConfig.includes(`import { cloudflare } from '@cloudflare/vite-plugin';`));
		assert.ok(viteConfig.includes(`import { flue, flueWorkerConfig } from '@flue/vite';`));
		assert.ok(viteConfig.includes('plugins: [flue(), cloudflare({ config: flueWorkerConfig() })]'));

		const cloudflareConfig = readFileSync(path.join(dir, 'cloudflare.config.ts'), 'utf8');
		assert.ok(cloudflareConfig.includes(`import { bindings, defineConfig } from 'cf/config';`));
		assert.ok(cloudflareConfig.includes('observability: { traces: { enabled: true } },'));
		assert.ok(cloudflareConfig.includes('// AI: bindings.ai(),'));
		assert.ok(cloudflareConfig.includes('ANTHROPIC_API_KEY: bindings.secret(),'));
		const hello = readFileSync(path.join(dir, 'src', 'agents', 'hello.ts'), 'utf8');
		assert.ok(hello.includes('uncomment the AI binding'));

		assert.ok(existsSync(path.join(dir, 'src', 'app.ts')));
		assert.ok(existsSync(path.join(dir, 'src', 'cloudflare.ts')));
		assert.ok(!existsSync(path.join(dir, 'src', 'db.ts')), 'cloudflare target writes no db.ts');

		const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
		assert.equal(pkg.scripts.dev, 'vite dev');
		assert.equal(pkg.scripts.build, 'vite build');
		assert.equal(pkg.scripts.deploy, 'cf deploy');
		assert.ok(pkg.devDependencies['@cloudflare/vite-plugin']);
		assert.ok(pkg.devDependencies.cf);

		const gitignore = readFileSync(path.join(dir, '.gitignore'), 'utf8');
		assert.ok(gitignore.includes('.cloudflare/'));
	});

	it('requires confirmation (or --force) to scaffold into a non-empty directory', async () => {
		const dir = tempProjectDir();
		writeFileSync(path.join(dir, 'notes.txt'), 'existing file\n');

		// stdin is not a TTY here, so the confirmation cannot be prompted.
		const refused = await runInit([dir, '--target', 'node']);
		assert.equal(refused.code, 1);
		assert.ok(refused.stderr.includes('not empty'), refused.stderr);
		assert.ok(refused.stderr.includes('--force'), refused.stderr);
		assert.ok(!existsSync(path.join(dir, 'flue.config.ts')), 'no files written when refused');

		const forced = await runInit([dir, '--target', 'node', '--force']);
		assert.equal(forced.code, 0, forced.stderr);
		assert.ok(existsSync(path.join(dir, 'flue.config.ts')));
		assert.equal(readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'existing file\n');
	});
});
