/**
 * The `"use agent"` module transform.
 *
 * For every agent of a scanned module (each exported capitalized function),
 * appends `agentFn.agentName ??= '<literal>'`: the scanned name, stamped on
 * the public `agentName` static that `@flue/runtime` resolves names from
 * (see packages/runtime/src/identity.ts). An authored `agentName` is left
 * as it is. The stamp runs at module-evaluation time, so `app.ts` can call
 * `createAgentRouter(agent)` during its own evaluation, and the name rides
 * as a build-time string literal, so minified builds keep the durable name
 * intact.
 *
 * The appended code references the module's own namespace via a self-import,
 * which works for every export form (declaration, const initializer, named
 * default) without rewriting authored code.
 */
import MagicString from 'magic-string';
import { parseAstAsync } from 'vite';
import { findAgentDirectiveStatement, parserLangForFile } from './agent-scan.ts';

export interface UseAgentTransformResult {
	code: string;
	map: ReturnType<MagicString['generateMap']>;
}

export interface UseAgentTransformAgent {
	/** The export the agent function rides (`'default'` for default exports). */
	readonly exportName: string;
	/** The agent's scanned durable identity. */
	readonly agentName: string;
}

/**
 * Transform an agent module (already known to be part of the scanned agent
 * set) by appending one `agentName` stamp per agent. Returns `null` when
 * the module's directive prologue does not actually declare `'use agent'`
 * (e.g. the marker text only appears in a string or comment).
 */
export async function transformUseAgentModule(options: {
	code: string;
	/** The Vite module id, used verbatim as the self-import specifier. */
	id: string;
	/** Filesystem path (id without query), for parser dialect detection. */
	filePath: string;
	/** The module's scanned agents. */
	agents: readonly UseAgentTransformAgent[];
}): Promise<UseAgentTransformResult | null> {
	const { code, id, filePath, agents } = options;
	const program = await parseAstAsync(code, { lang: parserLangForFile(filePath) }, filePath);
	const body = program.body as readonly unknown[];
	const directive = findAgentDirectiveStatement(body);
	if (!directive) return null;

	const stamps = agents.map(
		(agent) =>
			`__flue_agent_module__[${JSON.stringify(agent.exportName)}].agentName ??= ${JSON.stringify(agent.agentName)};`,
	);

	const ms = new MagicString(code);
	ms.append(
		[
			'',
			'',
			'// Injected by @flue/vite ("use agent" agent names).',
			`import * as __flue_agent_module__ from ${JSON.stringify(id)};`,
			...stamps,
			'',
		].join('\n'),
	);
	// `source` + `includeContent` keep the original module text in the emitted
	// map; without them Vite's sourcemap composition can drop the original
	// source and downstream consumers fall back to transformed code.
	return {
		code: ms.toString(),
		map: ms.generateMap({ hires: 'boundary', source: id, includeContent: true }),
	};
}
