'use agent';
import { bash, useModel, useSandbox, useTool } from '@flue/runtime';
import { Bash, InMemoryFs } from 'just-bash';

export function WithCustomBash() {
	useModel('anthropic/claude-haiku-4-5');
	const fs = new InMemoryFs();
	useSandbox(() => bash(() => new Bash({ fs })), []);
	useTool({
		name: 'prove-custom-bash',
		description: 'Write and read a file inside the customized virtual sandbox.',
		sandbox: true,
		async run({ sandbox, context }) {
			// `sandbox` is Pi's ExecutionEnv over the just-bash runtime:
			// the shell writes the file, the filesystem reads it back.
			const written = await sandbox.exec(
				'echo "custom bash succeeded" > proof.txt',
				undefined,
				context,
			);
			if (!written.ok) throw written.error;
			const proof = await sandbox.readTextFile('proof.txt', context);
			if (!proof.ok) throw proof.error;
			return proof.value.trim();
		},
	});
	return 'When asked to run the demo, call the `prove-custom-bash` action and report its result.';
}
