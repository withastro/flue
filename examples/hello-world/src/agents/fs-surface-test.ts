'use agent';
import { bash, useModel, useSandbox, useTool } from '@flue/runtime';
import { Bash, InMemoryFs } from 'just-bash';
import { sh, unwrap } from '../lib/shell.ts';

const scratch = bash(() => new Bash({ fs: new InMemoryFs() }));

export function FsSurfaceTest() {
	useModel('anthropic/claude-haiku-4-5');
	useSandbox(scratch);
	useTool({
		name: 'fs-surface-test',
		description: 'Exercise the sandbox filesystem surface (a Pi ExecutionEnv).',
		sandbox: true,
		async run({ sandbox: fs, context: ctx }) {
			const results: Record<string, boolean> = {};
			unwrap(await fs.writeFile('/tmp/agent.txt', 'agent.fs content', ctx));
			results['writeFile/readTextFile round-trip'] =
				unwrap(await fs.readTextFile('/tmp/agent.txt', ctx)) === 'agent.fs content';
			unwrap(await fs.writeFile('/tmp/agent-visible.txt', 'staged by the tool', ctx));
			results['visible to sandbox.exec'] =
				(await sh(fs, 'cat /tmp/agent-visible.txt')).stdout.trim() === 'staged by the tool';
			unwrap(await fs.createDir('/tmp/scratch', { recursive: true }, ctx));
			unwrap(await fs.writeFile('/tmp/scratch/a.txt', 'a', ctx));
			unwrap(await fs.writeFile('/tmp/scratch/b.txt', 'b', ctx));
			const entries = unwrap(await fs.listDir('/tmp/scratch', ctx))
				.map((entry) => entry.name)
				.sort();
			results.listDir = entries.length === 2 && entries[0] === 'a.txt' && entries[1] === 'b.txt';
			const existsBefore = unwrap(await fs.exists('/tmp/scratch/a.txt', ctx));
			unwrap(await fs.remove('/tmp/scratch', { recursive: true, force: true }, ctx));
			results['exists + remove'] =
				existsBefore && !unwrap(await fs.exists('/tmp/scratch/a.txt', ctx));
			unwrap(await fs.writeFile('/tmp/stat-target.txt', 'hello', ctx));
			const info = unwrap(await fs.fileInfo('/tmp/stat-target.txt', ctx));
			results['fileInfo returns FileInfo'] = info.kind === 'file' && info.size === 5;
			const bytes = unwrap(await fs.readBinaryFile('/tmp/stat-target.txt', ctx));
			results['readBinaryFile returns bytes'] = new TextDecoder().decode(bytes) === 'hello';
			return JSON.stringify({ results, allPassed: Object.values(results).every(Boolean) });
		},
	});
	return 'When asked to run a demo, call the `fs-surface-test` tool and report its result.';
}
