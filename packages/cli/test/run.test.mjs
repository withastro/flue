import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sanitizedChildEnv } from './child-env.mjs';

const cli = new URL('../dist/flue.js', import.meta.url);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const fixtureRoots = [];

process.on('exit', () => {
	for (const root of fixtureRoots) fs.rmSync(root, { recursive: true, force: true });
});

// ─── Fixtures ────────────────────────────────────────────────────────────────

function createFixtureRoot() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flue-cli-run-'));
	fixtureRoots.push(root);
	const flueScope = path.join(root, 'node_modules', '@flue');
	fs.mkdirSync(flueScope, { recursive: true });
	fs.symlinkSync(
		path.join(repositoryRoot, 'packages', 'runtime'),
		path.join(flueScope, 'runtime'),
		'dir',
	);
	// The faux model provider lives in pi-ai; agents under test register it
	// in-process. It must resolve to the same install the runtime uses.
	const piScope = path.join(root, 'node_modules', '@earendil-works');
	fs.mkdirSync(piScope, { recursive: true });
	fs.symlinkSync(
		path.join(repositoryRoot, 'packages', 'runtime', 'node_modules', '@earendil-works', 'pi-ai'),
		path.join(piScope, 'pi-ai'),
		'dir',
	);
	fs.mkdirSync(path.join(root, 'src', 'agents'), { recursive: true });
	return root;
}

/**
 * An agent whose (faux, keyless) model reports how many messages were in the
 * model context — lets tests observe conversation continuation.
 */
function writeEchoAgent(root, name = 'hello') {
	const fnName = name.charAt(0).toUpperCase() + name.slice(1);
	fs.writeFileSync(
		path.join(root, 'src', 'agents', `${name}.mjs`),
		`import { setProvider, useModel } from '@flue/runtime';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';

const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
faux.setResponses([
	(context) =>
		fauxAssistantMessage(
			'reply from ${name}: context-messages=' +
				context.messages.filter((message) => message.role !== 'system').length,
		),
]);
setProvider(faux.provider);

export function ${fnName}() {
	useModel('faux/faux-model');
}
// The identity override rides the e2e path on purpose: the wire-visible
// agent name stays lower-case while the function keeps the React-style
// capitalized name.
${fnName}.agentName = '${name}';
`,
	);
	return path.join('src', 'agents', `${name}.mjs`);
}

/** An agent that streams slowly (newline-separated words) so tests can interrupt it. */
function writeSlowAgent(root) {
	fs.writeFileSync(
		path.join(root, 'src', 'agents', 'slow.mjs'),
		`import { setProvider, useModel } from '@flue/runtime';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';

const faux = fauxProvider({
	provider: 'faux',
	models: [{ id: 'faux-model' }],
	tokensPerSecond: 20,
});
faux.setResponses([
	fauxAssistantMessage(Array.from({ length: 400 }, (_, i) => 'word' + i).join('\\n')),
]);
setProvider(faux.provider);

export function Slow() {
	useModel('faux/faux-model');
}
`,
	);
	return path.join('src', 'agents', 'slow.mjs');
}

// ─── Spawning ────────────────────────────────────────────────────────────────

function startRun(cwd, args, env = {}) {
	const childEnv = sanitizedChildEnv({ NO_COLOR: '1', ...env });
	delete childEnv.FORCE_COLOR;
	const child = spawn(process.execPath, [cli.pathname, 'run', ...args], {
		cwd,
		env: childEnv,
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
	return {
		child,
		stdout: () => stdout,
		stderr: () => stderr,
		waitForStderr(text, timeoutMs = 60_000) {
			return waitFor(
				() => stderr.includes(text),
				timeoutMs,
				() => `Timed out waiting for stderr: ${text}\n\nstderr:\n${stderr}\nstdout:\n${stdout}`,
			);
		},
		async exited() {
			const [code, signal] = await once(child, 'exit');
			return { code, signal, stdout, stderr };
		},
	};
}

function runCli(cwd, args, env = {}) {
	return startRun(cwd, args, env).exited();
}

async function waitFor(predicate, timeoutMs, message) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(message());
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

// ─── Happy path ──────────────────────────────────────────────────────────────

test('streams activity to stderr, prints the final message to stdout, persists the default db, binds no port', async () => {
	const root = createFixtureRoot();
	const agent = writeEchoAgent(root);

	// Any net.Server.listen() call in the child marks the run as a failure.
	const guardPath = path.join(root, 'listen-guard.mjs');
	fs.writeFileSync(
		guardPath,
		`import net from 'node:net';
const originalListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
	process.stderr.write('LISTEN-DETECTED\\n');
	return originalListen.apply(this, args);
};
`,
	);

	const result = await runCli(root, [agent, '--message', 'Hi there'], {
		NODE_OPTIONS: `--import ${pathToFileURL(guardPath).href}`,
	});

	assert.equal(result.code, 0, result.stderr);
	// stdout carries exactly the final assistant message (pipeable).
	assert.equal(result.stdout, 'reply from hello: context-messages=1\n');
	// stderr carries the banner, the echoed user message, the streamed
	// assistant text, and the conversation id.
	assert.match(result.stderr, /flue run/);
	assert.match(result.stderr, /agent\s+hello/);
	assert.match(result.stderr, /user\n\s+Hi there/);
	assert.match(result.stderr, /assistant\n\s+reply from hello/);
	assert.match(result.stderr, /id\s+\S+/);
	assert.match(result.stderr, /agent completed/);
	assert.ok(!result.stderr.includes('LISTEN-DETECTED'), `a port was bound:\n${result.stderr}`);
	// Default storage lands in the project-local cache, one file per instance, and is not wiped.
	const instanceFiles = fs.readdirSync(
		path.join(root, 'node_modules', '.cache', 'flue', 'run', 'hello'),
	);
	assert.equal(instanceFiles.filter((file) => file.endsWith('.sqlite')).length, 1);
	// No build artifacts are written: the run is module-loading only.
	assert.equal(fs.existsSync(path.join(root, 'dist')), false);
	assert.equal(fs.existsSync(path.join(root, '.flue-vite')), false);
	assert.equal(fs.existsSync(path.join(root, 'node_modules', '.vite')), false);
});

test('--id continues the same conversation across invocations', async () => {
	const root = createFixtureRoot();
	const agent = writeEchoAgent(root);

	const first = await runCli(root, [agent, '--message', 'first', '--id', 'conv-1']);
	assert.equal(first.code, 0, first.stderr);
	assert.equal(first.stdout, 'reply from hello: context-messages=1\n');
	assert.match(first.stderr, /id\s+conv-1/);

	// Second process, same id: the model context now holds the first
	// exchange's user+assistant messages plus the new user message.
	const second = await runCli(root, [agent, '--message', 'second', '--id', 'conv-1']);
	assert.equal(second.code, 0, second.stderr);
	assert.equal(second.stdout, 'reply from hello: context-messages=3\n');

	// A different id starts fresh in the same db.
	const other = await runCli(root, [agent, '--message', 'other', '--id', 'conv-2']);
	assert.equal(other.code, 0, other.stderr);
	assert.equal(other.stdout, 'reply from hello: context-messages=1\n');
});

test('a discovered db entry supplies storage instead of the default cache directory', async () => {
	const root = createFixtureRoot();
	const agent = writeEchoAgent(root);
	fs.writeFileSync(
		path.join(root, 'src', 'db.mjs'),
		`import path from 'node:path';
import { sqlite } from '@flue/runtime/node';
export default sqlite(path.resolve(process.cwd(), 'custom-data'));
`,
	);

	const result = await runCli(root, [agent, '--message', 'hi', '--id', 'custom-1']);
	assert.equal(result.code, 0, result.stderr);
	assert.match(result.stderr, /db\s+src[\\/]db\.mjs/);
	assert.ok(fs.existsSync(path.join(root, 'custom-data', 'hello', 'custom-1.sqlite')));
	assert.ok(!fs.existsSync(path.join(root, 'node_modules', '.cache', 'flue', 'run')));
});

test('--json prints a machine-readable envelope to stdout', async () => {
	const root = createFixtureRoot();
	const agent = writeEchoAgent(root);

	const result = await runCli(root, [agent, '--message', 'hi', '--id', 'json-conv', '--json']);
	assert.equal(result.code, 0, result.stderr);
	const envelope = JSON.parse(result.stdout);
	assert.deepEqual(Object.keys(envelope).sort(), [
		'agent',
		'data',
		'id',
		'requestId',
		'status',
		'submissionId',
		'text',
	]);
	assert.deepEqual(envelope.data, {});
	assert.equal(envelope.id, 'json-conv');
	assert.equal(envelope.agent, 'hello');
	assert.equal(envelope.status, 'done');
	assert.equal(envelope.text, 'reply from hello: context-messages=1');
	assert.ok(Number.isSafeInteger(envelope.submissionId) && envelope.submissionId > 0);
});

test('numeric-looking --id and -m values arrive as their literal command-line text', async () => {
	const root = createFixtureRoot();
	const agent = writeEchoAgent(root);

	// cac's parser coerces numeric-looking values (`007` → 7); ids are durable
	// keys, so the conversation must be the literal `007`, and the short alias
	// and a second numeric value in the same command line must not cross over.
	const result = await runCli(root, [agent, '-m', '010', '--id', '007', '--json']);
	assert.equal(result.code, 0, result.stderr);
	assert.equal(JSON.parse(result.stdout).id, '007');
	assert.match(result.stderr, /user\n\s+010\n/);
	assert.ok(
		fs.existsSync(path.join(root, 'node_modules', '.cache', 'flue', 'run', 'hello', '007.sqlite')),
	);
});

test('--json emits an error envelope for a setup failure', async () => {
	const root = createFixtureRoot();

	const result = await runCli(root, ['src/agents/missing.mjs', '--message', 'hi', '--json']);
	assert.equal(result.code, 1);
	// --json guarantees exactly one JSON object on stdout for every failure mode.
	const envelope = JSON.parse(result.stdout);
	assert.equal(envelope.status, undefined);
	assert.match(envelope.error.message, /missing\.mjs/);
});

test('a repeated --request-id reads the original reply instead of sending again', async () => {
	const root = createFixtureRoot();
	const agent = writeEchoAgent(root);
	const args = [agent, '-m', 'hi', '--id', 'keyed-conv', '--request-id', 'job-1', '--json'];

	const first = await runCli(root, args);
	assert.equal(first.code, 0, first.stderr);
	const retried = await runCli(root, args);
	assert.equal(retried.code, 0, retried.stderr);

	const original = JSON.parse(first.stdout);
	const repeat = JSON.parse(retried.stdout);
	assert.equal(repeat.submissionId, original.submissionId);
	assert.equal(repeat.text, 'reply from hello: context-messages=1');
});

test('--initial-data seeds creation and is ignored on continues, like dispatch initialData', async () => {
	const root = createFixtureRoot();
	const agent = writeEchoAgent(root);

	// Creation with a chosen id and data works (the CI pattern).
	const created = await runCli(root, [
		agent,
		'--message',
		'hi',
		'--id',
		'seeded-conv',
		'--initial-data',
		'{"issue": 17307}',
		'--json',
	]);
	assert.equal(created.code, 0, created.stderr);

	// --initial-data at an existing conversation continues it; the seed is silently
	// ignored (dispatch initialData semantics).
	const continued = await runCli(root, [
		agent,
		'--message',
		'again',
		'--id',
		'seeded-conv',
		'--initial-data',
		'{"issue": 99999}',
		'--json',
	]);
	assert.equal(continued.code, 0, continued.stderr);

	// Malformed JSON is rejected at flag parse.
	const badJson = await runCli(root, [agent, '--message', 'x', '--initial-data', '{nope']);
	assert.notEqual(badJson.code, 0);
	assert.match(badJson.stderr, /must be valid JSON/);
});

// ─── SIGINT ──────────────────────────────────────────────────────────────────

test('SIGINT aborts the instance, waits for the aborted reply, and exits non-zero', async () => {
	const root = createFixtureRoot();
	const agent = writeSlowAgent(root);

	const run = startRun(root, [agent, '--message', 'go']);
	// Wait until assistant text is streaming, then interrupt.
	await run.waitForStderr('word1');
	run.child.kill('SIGINT');
	const result = await run.exited();

	assert.equal(result.code, 130, `stderr:\n${result.stderr}`);
	assert.match(result.stderr, /Agent run aborted\./);
	// The final message never reaches stdout on an aborted run.
	assert.equal(result.stdout, '');
});

// ─── Diagnostics ─────────────────────────────────────────────────────────────

test('a bare name that is not a file asks for a module path', async () => {
	const root = createFixtureRoot();
	writeEchoAgent(root);

	const result = await runCli(root, ['hello', '--message', 'hi']);
	assert.equal(result.code, 1);
	assert.match(result.stderr, /takes a module path, not a name/);
	assert.match(result.stderr, /src\/agents\/hello\.ts/);
});

test('multi-agent modules run via --name and fail without a selection', async () => {
	const root = createFixtureRoot();
	fs.writeFileSync(
		path.join(root, 'src', 'agents', 'team.mjs'),
		`import { setProvider, useModel } from '@flue/runtime';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';

const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
faux.setResponses([fauxAssistantMessage('reply from the team')]);
setProvider(faux.provider);

export function First() {
	useModel('faux/faux-model');
}
export function Second() {
	useModel('faux/faux-model');
}
Second.agentName = 'second-shift';
// A default export carries no special weight — it is one agent among several.
export default function Main() {
	useModel('faux/faux-model');
}
`,
	);

	const picked = await runCli(root, [
		'src/agents/team.mjs',
		'--name',
		'First',
		'--message',
		'hi',
		'--json',
	]);
	assert.equal(picked.code, 0, picked.stderr);
	assert.equal(JSON.parse(picked.stdout).agent, 'First');

	// --name matches the agent's name (its identity), not the export key.
	const renamed = await runCli(root, [
		'src/agents/team.mjs',
		'--name',
		'second-shift',
		'--message',
		'hi',
		'--json',
	]);
	assert.equal(renamed.code, 0, renamed.stderr);
	assert.equal(JSON.parse(renamed.stdout).agent, 'second-shift');

	// The default export is selected by its function name, like any other.
	const viaDefault = await runCli(root, [
		'src/agents/team.mjs',
		'--name',
		'Main',
		'--message',
		'hi',
		'--json',
	]);
	assert.equal(viaDefault.code, 0, viaDefault.stderr);
	assert.equal(JSON.parse(viaDefault.stdout).agent, 'Main');

	// Several agents, no --name: fail listing the choices — the default
	// export is NOT silently preferred.
	const unpicked = await runCli(root, ['src/agents/team.mjs', '--message', 'hi']);
	assert.equal(unpicked.code, 1);
	assert.match(unpicked.stderr, /defines 3 agents \(First, second-shift, Main\)/);
	assert.match(unpicked.stderr, /Pick one with --name/);

	// A name that matches nothing lists what exists; the overridden export
	// key is not an agent name.
	const wrong = await runCli(root, ['src/agents/team.mjs', '--name', 'Second', '--message', 'hi']);
	assert.equal(wrong.code, 1);
	assert.match(wrong.stderr, /does not match an agent/);
	assert.match(wrong.stderr, /First, second-shift, Main/);
});
