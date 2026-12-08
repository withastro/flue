/**
 * The agent function as a Pi registry. One long-lived Pi `Registry` holds
 * Flue's own extension, the newest render's extensions, and the tools of
 * running `harness.prompt()` calls. A render runs when one of its inputs
 * changes (committed state, creation data, a placed delivery, an MCP
 * connection), on the first snapshot Pi takes after the change, at open,
 * and at admission. A render is validated as a whole on a scratch registry
 * and then applied to the long-lived one, so it applies all or nothing: a
 * render that throws or fails validation leaves the last good one
 * installed. An admission render is never applied: it decides whether the
 * delivery is admitted and what the admitting commit configures.
 */
import type { Context } from '@earendil-works/chord/context';
import type { Api, Model } from '@earendil-works/pi-ai';
import {
	AgentDoc,
	type ConversationId,
	configure,
	createRegistry,
	type DocumentReader,
	defineExtension,
	type Extension,
	GenerationTask,
	hook,
	type Registry,
	type RegistryReader,
	type RegistrySnapshot,
	type ToolRegistration,
	type Tx,
} from '@earendil-works/pi-durable';
import { onAgentYield } from './lifecycle.ts';
import { modelRef, resolveModel } from './model.ts';
import type { RenderedConfig, RenderedView, RenderHost } from './render.ts';
import { instructionSections, renderAgentFunction } from './render.ts';
import { report } from './report.ts';
import { endSandboxRender, type SandboxMemo, sandboxToolsOf } from './sandbox.ts';
import { skillParts } from './skill.ts';
import { subagentParts } from './subagent.ts';
import { bridgeTool } from './tool.ts';
import type { AgentDeclarations, AgentFunction, AgentProps, DeliveredMessage } from './types.ts';

/** The extension a rendered agent function becomes. */
const AGENT_EXTENSION_NAME = 'flue:agent';

/** One render: the agent's config and declarations, and the extensions Pi runs. */
export interface RenderedAgent {
	config: RenderedConfig;
	/** The model `config.model` names, as Pi resolves it. */
	model: Model<Api>;
	declarations: AgentDeclarations;
	/** Selected by the root conversation, in order. */
	extensions: Extension[];
	/** Installed for delegated conversations, which select them explicitly. */
	delegateExtensions: Extension[];
}

/** A render's extensions: the root's, then the delegates'. */
function renderedExtensions(rendered: RenderedAgent): Extension[] {
	return [...rendered.extensions, ...rendered.delegateExtensions];
}

const MISSING_MODEL = '[flue] The agent did not declare a model: call useModel() in its body.';

const SELF_DISPATCH_DURING_ADMISSION =
	'[flue] A useAgentStart callback cannot dispatch to its own instance: the dispatched message would run the start callbacks again. Return what the callback learned as an appended signal (ctx.append) instead.';

export class FlueAgentRegistry implements RegistryReader, RenderedView {
	readonly #agent: AgentFunction<AgentProps>;
	/** Pi's registry, for the instance's lifetime. */
	readonly #registry: Registry = createRegistry();
	/** Notified with the registry's own listeners when an input change marks the registry dirty. */
	readonly #listeners = new Set<() => void>();
	#host: RenderHost | undefined;
	#lastGood: RenderedAgent | undefined;
	/** The extensions the last good render installed. */
	#applied: readonly Extension[] = [];
	/** An input changed since the last render; the next snapshot renders. */
	#dirty = true;
	/** The render of a delivery in its admitting commit; see {@link admitting}. */
	#admitted: RenderedAgent | undefined;
	readonly #sandboxMemo: SandboxMemo = {};

	constructor(agent: AgentFunction<AgentProps>) {
		this.#agent = agent;
	}

	attach(host: RenderHost): void {
		this.#host = host;
	}

	/** The newest successful render. */
	get lastRendered(): RenderedAgent | undefined {
		return this.#lastGood;
	}

	/** The root conversation's extension selection, from the newest successful render. */
	get rootExtensions(): readonly Extension[] | undefined {
		return this.#lastGood?.extensions;
	}

	currentModel(): ReturnType<RenderedView['currentModel']> {
		const { config, model } = this.#rendered();
		return { ...modelRef(model), thinkingLevel: config.model?.thinkingLevel };
	}

	sandboxTools(): readonly ToolRegistration[] | undefined {
		return sandboxToolsOf(this.#rendered().config.sandbox !== undefined);
	}

	userExtensions(): readonly Extension[] {
		return this.#rendered().config.extensions;
	}

	#rendered(): RenderedAgent {
		if (!this.#lastGood) throw new Error('[flue] invariant: the agent has not rendered yet.');
		return this.#lastGood;
	}

	/**
	 * Install an extension next to the rendered ones until the returned
	 * function runs. Conversations select it by name. It is not a render
	 * input: the long-lived registry tells its subscribers, so Pi takes a
	 * new snapshot without a render.
	 */
	install(extension: Extension): () => void {
		this.#registry.install(extension);
		return () => {
			if (this.#registry.snapshot().extension(extension.name) !== extension) return;
			this.#registry.uninstall(extension);
		};
	}

	snapshot(): RegistrySnapshot {
		// Before the instance attaches (inside Harness.open) nothing renders yet.
		if (this.#host && this.#dirty) {
			// A render that fails stays failed until an input changes.
			this.#dirty = false;
			const admitted = this.#admitted;
			this.#admitted = undefined;
			try {
				this.apply(this.render());
			} catch (error) {
				// A throwing render keeps the last good one rather than failing the
				// Harness; Pi reports a throwing registry snapshot the same way.
				report({ kind: 'host_error', callback: 'registry', error });
				if (!this.#lastGood && admitted) this.apply(admitted);
			}
		}
		return this.#registry.snapshot();
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		const unsubscribe = this.#registry.subscribe(listener);
		return () => {
			this.#listeners.delete(listener);
			unsubscribe();
		};
	}

	/**
	 * A render input changed: the next snapshot renders. Pi hears of it so
	 * its scheduler takes that snapshot and reconsiders tasks blocked on a
	 * missing definition.
	 */
	invalidate(): void {
		this.#dirty = true;
		for (const listener of [...this.#listeners]) listener();
	}

	/**
	 * Render the agent, without applying the render. An admission render sees
	 * the message being admitted as its delivery, and its dispatcher rejects:
	 * start hooks run before the message is admitted, so a self-dispatch from
	 * one would run them again for every message it sends. A render fails
	 * when the agent function throws, when it declares no model or one Pi
	 * cannot resolve, and when Pi rejects its extensions.
	 */
	render(admitting?: { message: DeliveredMessage }): RenderedAgent {
		const host = this.#host;
		if (!host) throw new Error('[flue] invariant: the agent registry rendered before attaching.');
		const current = admitting?.message ?? host.delivery();
		const { config, declarations } = renderAgentFunction(this.#agent, {
			snapshot: host.state(),
			instanceId: host.id,
			initialData: host.initialData(),
			dispatch: admitting
				? () => Promise.reject(new Error(SELF_DISPATCH_DURING_ADMISSION))
				: (request) => host.client.dispatch(request),
			sandboxMemo: this.#sandboxMemo,
			...(current ? { delivery: current } : {}),
		});
		endSandboxRender(this.#sandboxMemo, config);
		if (config.model === undefined) throw new Error(MISSING_MODEL);
		const model = resolveModel(config.model.specifier);

		const tools: ToolRegistration[] = [
			...config.tools.map((tool) => bridgeTool(tool, host)),
			...host.mcpTools(config.mcpConnections),
		];
		// Delegates and sandbox-holding harness prompts share them.
		const sandboxTools = sandboxToolsOf(config.sandbox !== undefined);
		if (sandboxTools) tools.push(...sandboxTools);
		const sections = instructionSections(config.instructions);
		const skills = skillParts(config.skills, {
			workspace: config.sandbox !== undefined,
			host,
		});
		tools.push(...skills.tools);
		sections.push(...skills.sections);
		// Delegates' agent functions render here, with the root's.
		const delegates = subagentParts(config.subagents, {
			host,
			sandbox: config.sandbox !== undefined,
			inherited: config.extensions,
		});
		tools.push(...delegates.tools);
		sections.push(...delegates.sections);

		const agentExtension = defineExtension({
			name: AGENT_EXTENSION_NAME,
			tools,
			sections,
			hooks: [
				hook(GenerationTask, {
					onYield: async (answer, api, context) => {
						// The response lifecycle is the root's: a conversation an
						// extension creates copies this extension, not its hooks' meaning.
						if (api.conversationId !== host.root.id) return undefined;
						const sandbox = this.#rendered().config.sandbox;
						const next = await onAgentYield(host, declarations, sandbox, answer, context);
						// A continued run's next generation uses the render's current model.
						if (next) await this.#reconfigure(host, api, context);
						return next;
					},
					afterTools: async (_assistant, _results, api, context) => {
						if (api.conversationId === host.root.id) {
							await this.#reconfigure(host, api, context);
						}
					},
				}),
			],
		});
		const rendered = {
			config,
			model,
			declarations,
			extensions: [agentExtension, ...config.extensions],
			delegateExtensions: delegates.extensions,
		};
		this.#scratchInstall(renderedExtensions(rendered));
		return rendered;
	}

	/**
	 * Hold `rendered`, an admission render, while its delivery's admitting
	 * commit runs, until the returned function runs after a failed commit or
	 * the next snapshot renders. An instance with no last good render takes it
	 * as its last good render when that snapshot's own render fails, so the
	 * run the delivery starts has the agent the admission rendered.
	 */
	admitting(rendered: RenderedAgent): () => void {
		this.#admitted = rendered;
		return () => {
			if (this.#admitted === rendered) this.#admitted = undefined;
		};
	}

	/**
	 * Apply a render to the long-lived registry as the last good render. Call
	 * it in the same synchronous step as the {@link render} that produced it,
	 * which validated its extensions against the registry as it is now.
	 */
	apply(rendered: RenderedAgent): void {
		const next = renderedExtensions(rendered);
		const names = new Set(next.map((extension) => extension.name));
		for (const extension of this.#applied) {
			if (!names.has(extension.name)) this.#registry.uninstall(extension);
		}
		for (const extension of next) this.#registry.install(extension);
		this.#applied = next;
		this.#lastGood = rendered;
		this.#dirty = false;
	}

	/**
	 * Install a render's extensions on a scratch registry beside everything
	 * else the long-lived registry holds. Pi's `install()` validates (section
	 * keys, duplicate names, task collisions), so an extension it rejects
	 * fails the render before anything reaches the long-lived registry;
	 * {@link apply} then uninstalls the dropped extensions and installs the
	 * rest, each replacing its namesake.
	 */
	#scratchInstall(next: readonly Extension[]): void {
		const names = new Set(next.map((extension) => extension.name));
		const previous = new Set(this.#applied.map((extension) => extension.name));
		const scratch = createRegistry();
		for (const extension of this.#registry.snapshot().installed()) {
			if (!previous.has(extension.name) && !names.has(extension.name)) scratch.install(extension);
		}
		for (const extension of next) scratch.install(extension);
	}

	/**
	 * Write the current render's model, thinking level, and turn limit to
	 * Pi's agent config when they differ from it; Pi applies the change from the root
	 * conversation's next generation. A render whose model is missing or
	 * unresolvable fails, so the last good render's model stays.
	 */
	async #reconfigure(host: RenderHost, read: DocumentReader, context: Context): Promise<void> {
		const rendered = this.#rendered();
		const { config, model } = rendered;
		const current = await read.snapshot(AgentDoc, host.root.id, context);
		if (
			current?.model?.provider === model.provider &&
			current.model.modelId === model.id &&
			current.thinkingLevel === config.model?.thinkingLevel &&
			current.maxTurns === config.model?.maxTurns
		) {
			return;
		}
		await host.root.commit((tx) => configureFromRender(tx, host.root.id, rendered), context);
	}
}

/** Write a render's model, thinking level, and turn limit to Pi's agent config for the root conversation. */
export async function configureFromRender(
	tx: Tx,
	rootId: ConversationId,
	rendered: RenderedAgent,
): Promise<void> {
	await configure(tx, rootId, {
		model: modelRef(rendered.model),
		thinkingLevel: rendered.config.model?.thinkingLevel ?? null,
		maxTurns: rendered.config.model?.maxTurns ?? null,
	});
}
