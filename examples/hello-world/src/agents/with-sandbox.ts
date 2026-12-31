'use agent';
import { Daytona } from '@daytona/sdk';
import { type SandboxFactory, useModel, useSandbox, useTool } from '@flue/runtime';
import { sh } from '../lib/shell.ts';
import { daytona } from '../sandboxes/daytona';

// A module-scope factory keeps its identity across renders, so each agent
// instance creates its Daytona sandbox once, the first time it uses it.
const daytonaSandbox: SandboxFactory = {
	async createSandbox(options) {
		const client = new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
		// Daytona can queue a create until it has capacity. Have it give up on a
		// create it cannot place within two minutes, and wait a little longer
		// than that so the SDK reports Daytona's answer.
		const sandbox = await client.v2.create({ createTimeoutSeconds: 120, waitSeconds: 130 });
		try {
			if (sandbox.state !== 'started') await sandbox.wait();
			return await daytona(sandbox).createSandbox(options);
		} catch (error) {
			// Flue calls `createSandbox()` again on the next use: delete this
			// sandbox so a failed attempt leaves nothing queued or running.
			await sandbox.delete().catch(() => {});
			throw error;
		}
	},
};

export function WithSandbox() {
	useModel('anthropic/claude-sonnet-4-6');
	useSandbox(daytonaSandbox);
	useTool({
		name: 'sandbox-test',
		description: 'Exercise shell primitives inside a remote Daytona sandbox.',
		sandbox: true,
		async run({ sandbox: shell }) {
			const uname = await sh(shell, 'uname -a');
			const unameOk = uname.exitCode === 0 && uname.stdout.includes('Linux');
			await sh(shell, 'echo "hello from sandbox" > /tmp/test.txt');
			const fileOk = (await sh(shell, 'cat /tmp/test.txt')).stdout.trim() === 'hello from sandbox';
			const compound = await sh(shell, 'echo step1 && echo step2');
			const compoundOk = compound.stdout.includes('step1') && compound.stdout.includes('step2');
			const pipe = await sh(shell, 'echo -e "a\\nb\\nc" | wc -l');
			const pipeOk = pipe.exitCode === 0 && pipe.stdout.trim() === '3';
			await sh(shell, 'echo "redirected content" > /tmp/redirect-test.txt');
			const redirectOk =
				(await sh(shell, 'cat /tmp/redirect-test.txt')).stdout.trim() === 'redirected content';
			await sh(
				shell,
				'mkdir -p /tmp/pipe-test && touch /tmp/pipe-test/a.txt /tmp/pipe-test/b.txt /tmp/pipe-test/c.txt',
			);
			const findWc = await sh(shell, 'find /tmp/pipe-test -type f | wc -l');
			const findWcOk = findWc.exitCode === 0 && findWc.stdout.trim() === '3';
			return JSON.stringify({
				unameOk,
				fileOk,
				compoundOk,
				pipeOk,
				redirectOk,
				findWcOk,
				allPassed: unameOk && fileOk && compoundOk && pipeOk && redirectOk && findWcOk,
			});
		},
	});
	return 'When asked to run a demo, call the `sandbox-test` tool and report its result.';
}
