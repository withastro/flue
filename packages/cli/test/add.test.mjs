import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sanitizedChildEnv } from './child-env.mjs';

const cli = new URL('../dist/flue.js', import.meta.url);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

let server;
let registryUrl;

function stripFrontmatter(source) {
	if (!source.startsWith('---\n')) return source;
	const end = source.indexOf('\n---\n', 4);
	if (end < 0) return source;
	return source.slice(end + '\n---\n'.length).replace(/^\n+/, '');
}

/** Every blueprint file in the repository with its parsed JSON frontmatter. */
function readBlueprints() {
	return readdirSync(join(repoRoot, 'blueprints'))
		.filter((file) => file.endsWith('.md') && file !== 'README.md')
		.map((file) => {
			const source = readFileSync(join(repoRoot, 'blueprints', file), 'utf8');
			const json = source.slice('---\n'.length, source.indexOf('\n---\n', 4));
			const stem = file.slice(0, -'.md'.length);
			return { file, slug: stem.split('--').at(-1), source, frontmatter: JSON.parse(json) };
		});
}

async function runCli(args, envOverrides = {}) {
	const child = spawn(process.execPath, [cli.pathname, ...args], {
		// Strip coding-agent markers (CLAUDECODE, CODEX_*, ...) so the CLI
		// prints human instructions instead of raw blueprint Markdown when the
		// tests themselves run under a coding agent.
		env: sanitizedChildEnv({ FLUE_REGISTRY_URL: registryUrl, ...envOverrides }),
		stdio: ['ignore', 'pipe', 'pipe'],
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
	const [code, signal] = await once(child, 'exit');
	return { code, signal, stdout, stderr };
}

before(async () => {
	// Serves the repository's blueprints the way the www registry does: by
	// slug (kind roots by kind), frontmatter stripped.
	const blueprints = readBlueprints();
	server = createServer((request, response) => {
		const slug = /^\/([^/]+)\.md$/.exec(request.url ?? '')?.[1];
		const blueprint = blueprints.find((entry) => entry.slug === slug);
		if (!blueprint) {
			response.writeHead(404).end('Not found');
			return;
		}
		response.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
		response.end(stripFrontmatter(blueprint.source));
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	registryUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
	server.close();
	await once(server, 'close');
});

describe('flue add', () => {
	it('lists every named blueprint and every generic kind when no name is given', async () => {
		const result = await runCli(['add']);
		assert.equal(result.code, 0);
		const literal = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		for (const { frontmatter, slug } of readBlueprints()) {
			if (frontmatter.root) {
				assert.ok(result.stderr.includes(`flue add ${frontmatter.kind} <url>`), result.stderr);
			} else {
				const { kind, website } = frontmatter;
				const row = `${literal(`flue add ${kind} ${slug}`)}\\s+${kind}\\s+${literal(website)}`;
				assert.match(result.stderr, new RegExp(row));
			}
		}
	});

	it('prints the registry Markdown verbatim when a named blueprint is selected with --print', async () => {
		const result = await runCli(['add', 'channel', 'slack', '--print']);
		assert.equal(result.code, 0);
		const source = readFileSync(join(repoRoot, 'blueprints', 'channel--slack.md'), 'utf8');
		assert.equal(result.stdout, stripFrontmatter(source));
	});

	it('substitutes any absolute research URL into the generic kind blueprint', async () => {
		const url = 'git+ssh://git@example.test/provider.git';
		const result = await runCli(['add', 'channel', url, '--print']);
		assert.equal(result.code, 0);
		assert.ok(result.stdout.includes(`\`${url}\``));
		assert.ok(!result.stdout.includes('{{URL}}'));
	});

	it('shell-quotes URLs in human instructions', async () => {
		const url = 'https://docs.example.test/?a=1&b=two';
		const result = await runCli(['add', 'channel', url]);
		assert.equal(result.code, 0);
		assert.ok(result.stderr.includes(`flue add channel '${url}'`));
		assert.ok(result.stderr.includes(`flue add channel '${url}' --print | claude`));
	});

	it('rejects a blueprint name under the wrong kind', async () => {
		const result = await runCli(['add', 'database', 'slack', '--print']);
		assert.equal(result.code, 1);
		assert.ok(result.stderr.includes('Blueprint "slack" not found for kind "database"'));
		assert.ok(result.stderr.includes('flue add database <url>'));
		assert.ok(!result.stderr.includes('flue add channel slack'));
	});
});

describe('flue update', () => {
	it('prints the exact same named blueprint as flue add', async () => {
		const added = await runCli(['add', 'channel', 'slack', '--print']);
		const updated = await runCli(['update', 'channel', 'slack', '--print']);

		assert.equal(updated.code, 0);
		assert.equal(updated.stdout, added.stdout);
	});
});

describe('registry stalls', () => {
	/** A registry that accepts the request and then never responds. */
	async function createStalledRegistry() {
		const sockets = new Set();
		let sawRequest;
		const requested = new Promise((resolve) => {
			sawRequest = resolve;
		});
		const stalled = createServer(() => sawRequest());
		stalled.on('connection', (socket) => sockets.add(socket));
		stalled.listen(0, '127.0.0.1');
		await once(stalled, 'listening');
		return {
			url: `http://127.0.0.1:${stalled.address().port}`,
			requested,
			close: async () => {
				for (const socket of sockets) socket.destroy();
				stalled.close();
				await once(stalled, 'close');
			},
		};
	}

	it('SIGINT terminates `flue add` while a registry fetch is pending', async () => {
		const registry = await createStalledRegistry();
		try {
			const child = spawn(process.execPath, [cli.pathname, 'add', 'channel', 'slack', '--print'], {
				env: sanitizedChildEnv({ FLUE_REGISTRY_URL: registry.url }),
				stdio: ['ignore', 'ignore', 'ignore'],
			});
			await registry.requested;
			child.kill('SIGINT');
			const [code, signal] = await once(child, 'exit');
			// Node's default signal disposition must be in force outside `flue run`:
			// the process dies by SIGINT. A process-wide handler would suppress it
			// and keep the CLI alive until the fetch settles.
			assert.equal(signal, 'SIGINT');
			assert.equal(code, null);
		} finally {
			await registry.close();
		}
	});

	it('fails with a clear timeout error when the registry never responds', async () => {
		const registry = await createStalledRegistry();
		try {
			const result = await runCli(['add', 'channel', 'slack', '--print'], {
				FLUE_REGISTRY_URL: registry.url,
				FLUE_REGISTRY_TIMEOUT_MS: '250',
			});
			assert.equal(result.code, 1);
			assert.match(result.stderr, /Timed out after 250ms waiting for the blueprint registry/);
		} finally {
			await registry.close();
		}
	});
});
