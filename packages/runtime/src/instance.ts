/**
 * One agent instance on Pi Durable: one storage, one Harness, one root
 * conversation. The host's job is admission (Flue's addressing and the
 * hooks that run as a message arrives), the agent registry, and reading
 * settled replies back out of the transcript.
 */

import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import {
	type CommitObservation,
	type CommitPublication,
	type Conversation,
	type EntryId,
	Harness,
	type HarnessOptions,
	type HarnessSettings,
	type InputSubmissionDraft,
	type JsonObject,
	type Observation,
	type SettledSubmissionRecord,
	type Storage,
	type SubmissionId,
	type SubmissionRecord,
	type ToolRegistration,
	type Tx,
} from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { AgentReply, FlueClient } from '@flue/sdk';
import {
	assistantText,
	deliveredMessage,
	deliveredMessageContent,
	FlueInstanceDoc,
	type FlueInstanceState,
	type FlueMessageData,
	FlueMessageEntry,
	FlueResponseEntry,
	jsonByteLength,
	newestDelivery,
	renderSignal,
	settledRunEntries,
	settledRunStart,
	storedDeliveredMessage,
	toolData,
} from './entries.ts';
import {
	AgentRenderFailedError,
	FlueError,
	formatIssues,
	InvalidRequestError,
	McpConnectionError,
	PayloadTooLargeError,
	RuntimeUnavailableError,
	SubmissionNotFoundError,
} from './errors.ts';
import { handleInstanceRequest, inProcessClient } from './instance-http.ts';
import { runAgentStart } from './lifecycle.ts';
import { createMcpConnectionCache } from './mcp.ts';
import { piModels } from './model.ts';
import { configureFromRender, FlueAgentRegistry, type RenderedAgent } from './registry.ts';
import type { RenderedView, RenderHost } from './render.ts';
import { report } from './report.ts';
import { type SandboxFactory, SandboxSlot, sandboxAccessor } from './sandbox.ts';
import type { StandardSchemaV1 } from './standard-schema.ts';
import { checkStateSize, writeEffects } from './state.ts';
import type {
	Agent,
	DeliveredMessage,
	DispatchReceipt,
	DispatchRequest,
	FlueLogger,
	McpConnectionDefinition,
} from './types.ts';
import { errorMessage, isStandardSchema, parseSchema, toJson } from './util.ts';

/** The storage reads admission dedupes against and replies find a run's inputs with. */
type RequestLookup = Pick<Storage, 'submissionByRequest' | 'scanSubmissions'>;

/** What a creating admission records once its effects commit. */
interface Creation {
	initialData?: JsonValue;
}

interface FlueInstanceOptions {
	agent: Agent;
	agentName: string;
	id: string;
	/** Pi settings, merged over Flue's. */
	settings?: HarnessSettings;
	/**
	 * Runs around each admitting commit. A host that wakes the Harness
	 * itself arms a recovery wakeup here: Pi tells `onWake` of the new work
	 * only after the commit, so a process lost in between would otherwise
	 * leave the admitted message with nothing to wake it.
	 */
	admission?: <T>(commit: () => Promise<T>) => Promise<T>;
	/** Pi's `onWake`, for a host that wakes the Harness itself when its tasks sleep. */
	onWake?: HarnessOptions['onWake'];
	/**
	 * The largest record, in UTF-8 bytes, the host's storage takes in one
	 * value; see {@link RenderHost.maxRecordBytes}. A delivery or a state
	 * write that would store a larger one is refused before it commits.
	 */
	maxRecordBytes?: number;
}

/** `FlueInstance.open` options: the instance's storage joins the host options. */
interface OpenFlueInstanceOptions extends FlueInstanceOptions {
	storage: Storage;
}

/**
 * What an instance holds before its Harness opens, because Pi's Harness
 * options read it: the agent registry and the sandbox slot. A host that owns
 * the Harness lifecycle (PiHarness opens the Harness through a factory and
 * resumes it itself) builds it with {@link FlueInstance.setup}, opens the
 * Harness with {@link FlueInstance.harnessOptions}, and attaches with
 * {@link FlueInstance.attach}; `FlueInstance.open` runs the three and resumes.
 */
interface FlueInstanceSetup {
	readonly options: FlueInstanceOptions;
	readonly registry: FlueAgentRegistry;
	readonly sandbox: SandboxSlot;
}

/** A submission that has not settled, with Pi's live record status. */
interface PendingSubmission {
	submissionId: SubmissionId;
	status: Extract<SubmissionRecord['status'], 'queued' | 'placed'>;
}

/** The logger tools and hooks receive as `ctx.log`: the console. */
const consoleLogger: FlueLogger = {
	info: (message, attributes) => console.info(message, ...(attributes ? [attributes] : [])),
	warn: (message, attributes) => console.warn(message, ...(attributes ? [attributes] : [])),
	error: (message, attributes) => console.error(message, ...(attributes ? [attributes] : [])),
};

/**
 * The instance document, mirrored synchronously from Pi's document observer
 * so renders read it without awaiting.
 */
class InstanceDocMirror {
	#value: Readonly<FlueInstanceState>;
	readonly #observation: Observation<Readonly<FlueInstanceState>>;

	private constructor(
		observation: Observation<Readonly<FlueInstanceState>>,
		value: Readonly<FlueInstanceState>,
	) {
		this.#observation = observation;
		this.#value = value;
	}

	static async attach(harness: Harness, context: Context): Promise<InstanceDocMirror> {
		let mirror: InstanceDocMirror | undefined;
		// Changes can arrive before the attachment resolves; they are newer than its value.
		let early: Readonly<FlueInstanceState> | undefined;
		const observation = await harness.observeDoc(
			FlueInstanceDoc,
			{
				advance: (call) => {
					if (call.kind !== 'value') return;
					if (mirror) mirror.#value = call.value;
					else early = call.value;
				},
				end: () => {},
			},
			context,
		);
		if (!observation) throw new Error('[flue] Could not attach the instance document.');
		mirror = new InstanceDocMirror(observation, early ?? observation.value);
		return mirror;
	}

	get value(): Readonly<FlueInstanceState> {
		return this.#value;
	}

	detach(): void {
		this.#observation.detach();
	}
}

/** A promise that fulfills once `promise` settles, whichever way. */
function settledOf(promise: Promise<unknown>): Promise<void> {
	return promise.then(
		() => {},
		() => {},
	);
}

export class FlueInstance implements RenderHost {
	readonly agentName: string;
	readonly id: string;
	readonly harness: Harness;
	readonly root: Conversation;
	/**
	 * This instance's own HTTP surface as an SDK client, in process: a
	 * function call into `handleInstanceRequest` over this instance, never a
	 * transport or a Durable Object stub.
	 */
	readonly client: FlueClient;
	readonly log: FlueLogger = consoleLogger;
	readonly maxRecordBytes: number | undefined;
	readonly #options: FlueInstanceOptions;
	readonly #registry: FlueAgentRegistry;
	readonly #doc: InstanceDocMirror;
	/** The newest delivery the root placed, and its entry; what `useDelivery()` reads. */
	#delivery: { entry: EntryId; message: DeliveredMessage } | undefined;
	readonly #requests: RequestLookup;
	readonly #commits: CommitObservation;
	readonly #mcp = createMcpConnectionCache({
		// A connection's tools mount, and unmount, at the next render.
		onChange: () => this.#registry.invalidate(),
	});
	/** The `warnOnce` keys already logged. */
	readonly #warned = new Set<string>();
	/** Set once `close()` starts; a read it cuts short is retryable. */
	#closing = false;
	/** The newest admission; each send is admitted once the one before it settles. */
	#admissions: Promise<void> = Promise.resolve();
	/** Every send whose admission has not settled; `abort()` waits for them. */
	readonly #admitting = new Set<Promise<void>>();
	/** The creation data of the creating send in admission, which renders read until it settles. */
	#creating: Creation | undefined;
	readonly #sandbox: SandboxSlot;

	private constructor(init: {
		setup: FlueInstanceSetup;
		harness: Harness;
		root: Conversation;
		doc: InstanceDocMirror;
		delivery: { entry: EntryId; message: DeliveredMessage } | undefined;
		requests: RequestLookup;
	}) {
		const { options, registry, sandbox } = init.setup;
		this.agentName = options.agentName;
		this.id = options.id;
		this.maxRecordBytes = options.maxRecordBytes;
		this.harness = init.harness;
		this.root = init.root;
		const surface = {
			id: this.id,
			open: async () => this,
			exists: async () => this.created,
			abort: () => this.abort(),
		};
		this.client = inProcessClient(this.agentName, this.id, (request, tail) =>
			handleInstanceRequest(surface, request, tail),
		);
		this.#options = options;
		this.#sandbox = sandbox;
		this.#registry = registry;
		this.#doc = init.doc;
		this.#delivery = init.delivery;
		this.#requests = init.requests;
		this.#commits = init.harness.observeCommits({
			advance: (publication) => this.#observeCommit(publication),
			end: () => {},
		});
	}

	static async open(
		options: OpenFlueInstanceOptions,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<FlueInstance> {
		const setup = FlueInstance.setup(options);
		const harness = await Harness.open(
			options.storage,
			FlueInstance.harnessOptions(setup),
			context,
		);
		try {
			const instance = await FlueInstance.attach(harness, options.storage, setup, context);
			harness.resume();
			return instance;
		} catch (error) {
			await harness.close(context).catch(() => {});
			throw error;
		}
	}

	/** The registry and sandbox slot for one instance's Harness; see {@link FlueInstanceSetup}. */
	static setup(options: FlueInstanceOptions): FlueInstanceSetup {
		return {
			options,
			registry: new FlueAgentRegistry(options.agent),
			sandbox: new SandboxSlot(consoleLogger),
		};
	}

	/**
	 * The Pi Harness options for `setup`'s instance: the agent's models,
	 * registry, and settings, and the environment of the sandbox the last
	 * good render declares (see {@link SandboxSlot}), the same for every
	 * conversation: Flue sets no Pi agent `cwd`, so Pi's `target.cwd` is
	 * unused. Nothing renders before the instance attaches, so until then
	 * there is no environment.
	 */
	static harnessOptions({ options, registry, sandbox }: FlueInstanceSetup): HarnessOptions {
		return {
			models: piModels(),
			registry,
			settings: flueSettings(registry, options.settings),
			env: async () => {
				const rendered = registry.lastRendered;
				if (!rendered) return undefined;
				return sandbox.environment(rendered.config.sandbox, options.id);
			},
			onReport: report,
			...(options.onWake !== undefined ? { onWake: options.onWake } : {}),
		};
	}

	/**
	 * Attach to a Harness opened over `storage` with `setup`'s Harness
	 * options: the root conversation, the instance document, and the render
	 * host. When there is interrupted work, it renders the agent and starts
	 * connecting its MCP servers without waiting for them. Does not resume
	 * Pi's interrupted work; call it once per setup.
	 */
	static async attach(
		harness: Harness,
		storage: Storage,
		setup: FlueInstanceSetup,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<FlueInstance> {
		const { options, registry } = setup;
		const root = await harness.root(context);
		// Create the session document so renders can mirror it synchronously.
		await root.commit(async (tx) => {
			await tx.doc(FlueInstanceDoc);
		}, context);
		const doc = await InstanceDocMirror.attach(harness, context);
		const delivery = await newestDelivery(root, context);
		const instance = new FlueInstance({
			setup,
			harness,
			root,
			doc,
			delivery,
			requests: storage,
		});
		registry.attach(instance);
		// An instance with no admitted message has nothing to resume, and
		// no delivery or creation data to render against; one with no live
		// task or unsettled submission has nothing to resume either. Their
		// next admission renders and connects MCP.
		if (!instance.created) return instance;
		const inspection = await harness.inspect(context);
		if (inspection.tasks.length === 0 && inspection.submissions.length === 0) {
			return instance;
		}
		// Interrupted work resumes on this render: a created instance whose
		// agent cannot render does not open, so nothing it left running
		// resumes without its instructions and tools.
		let rendered: RenderedAgent;
		try {
			rendered = registry.render();
			registry.apply(rendered);
		} catch (error) {
			throw new AgentRenderFailedError({
				agent: options.agentName,
				instance: options.id,
				phase: 'open',
				cause: error,
			});
		}
		// The agent's MCP servers connect in the background, as Pi's coding agent
		// connects them at startup: the open does not wait on a server, and
		// interrupted work resumes at once. A server's tools mount at the first
		// render after its connection opens.
		void instance.#connectMcp(rendered.config.mcpConnections, false);
		return instance;
	}

	/** Whether the instance exists: a delivered message is placed. */
	get created(): boolean {
		return this.#delivery !== undefined;
	}

	/**
	 * Durably admit one delivered message, validated by the HTTP surface.
	 * Resolves at admission; the agent answers in the background. Sends are
	 * admitted one at a time, in the order they arrive, so each one's start
	 * hooks see the state the sends before it committed, and its input is
	 * placed after theirs.
	 */
	submit(
		message: DeliveredMessage,
		options: Omit<DispatchRequest, 'message'> = {},
	): Promise<DispatchReceipt> {
		const admission = this.#admissions.then(() => this.#admit(message, options));
		const settled = settledOf(admission);
		this.#admissions = settled;
		this.#admitting.add(settled);
		void settled.then(() => this.#admitting.delete(settled));
		return admission;
	}

	async #admit(
		message: DeliveredMessage,
		{ requestId, whenBusy, initialData }: Omit<DispatchRequest, 'message'>,
	): Promise<DispatchReceipt> {
		// A retry admitted after its original finds the submission the original placed. This check keeps
		// the start hooks from running again for it.
		if (requestId !== undefined) {
			const existing = await this.#requests.submissionByRequest(
				this.root.id,
				requestId,
				BACKGROUND_CONTEXT,
			);
			if (existing) return { submissionId: existing.id };
		}
		if (this.created) return this.#admitMessage(message, requestId, whenBusy, undefined);
		const creation = {
			initialData: await parseCreationData(this.#options.agent, initialData),
		};
		this.#creating = creation;
		try {
			return await this.#admitMessage(message, requestId, whenBusy, creation);
		} finally {
			this.#creating = undefined;
		}
	}

	/**
	 * Render the delivery and run its start hooks; then, in one commit, admit
	 * the delivery as one input placed as its `flue.message` entry, together
	 * with the creation (if this send creates the instance), the hooks'
	 * effects, and the rendered agent config. Every step that can reject the
	 * send runs before the commit, so a rejected send commits none of its
	 * hooks' writes and a rejected creating send leaves no instance. A request
	 * id the conversation already admitted commits nothing and returns the
	 * submission it identifies, so a send's effects apply once.
	 */
	async #admitMessage(
		message: DeliveredMessage,
		requestId: string | undefined,
		whenBusy: DispatchRequest['whenBusy'],
		creation: Creation | undefined,
	): Promise<DispatchReceipt> {
		const context = BACKGROUND_CONTEXT;
		let rendered: RenderedAgent;
		try {
			rendered = this.#registry.render({ message });
		} catch (error) {
			throw new AgentRenderFailedError({
				agent: this.#options.agentName,
				instance: this.#options.id,
				phase: 'admission',
				cause: error,
			});
		}
		await this.#connectMcp(rendered.config.mcpConnections, true);
		const batch = await runAgentStart(
			this,
			rendered.declarations,
			rendered.config.sandbox,
			context,
		);
		const content = [
			...deliveredMessageContent(message),
			...batch.signals.map((signalMessage) => ({
				type: 'text' as const,
				text: renderSignal(signalMessage),
			})),
		];
		const inputRequestId = requestId ?? crypto.randomUUID();
		// The parts and metadata of the admission's batch open the response, so they travel with the message.
		const data: FlueMessageData = {
			message: storedDeliveredMessage(message),
			requestId: inputRequestId,
			...(batch.metadata ? { startMetadata: batch.metadata as JsonObject } : {}),
			...(Object.keys(batch.data).length > 0 ? { dataParts: batch.data } : {}),
		};
		const draft: InputSubmissionDraft = {
			type: 'input',
			content,
			...(whenBusy !== undefined ? { whenBusy } : {}),
			requestId: inputRequestId,
			entry: { kind: FlueMessageEntry.kind, data },
		};
		const limit = this.maxRecordBytes;
		// The entry stores the message as the model reads it (`content`) and as delivered (`data`),
		// so its text counts twice. A queued delivery stores the same two in Pi's inbox.
		if (limit !== undefined && jsonByteLength({ content, data }) > limit) {
			throw new PayloadTooLargeError({
				limit,
				details:
					`The message is too large to store: its record must be at most ${limit} bytes, ` +
					'and its text is stored twice in it (as delivered, and as the model reads it).',
			});
		}
		if (
			limit !== undefined &&
			creation?.initialData !== undefined &&
			jsonByteLength({ initialData: creation.initialData }) > limit
		) {
			throw new PayloadTooLargeError({
				limit,
				details: `The initialData is too large to store: the instance's state record must be at most ${limit} bytes.`,
			});
		}
		const writesState = creation?.initialData !== undefined || batch.state.length > 0;
		const commit = () =>
			this.root.commit(async (tx) => {
				// Read before the admission's first table write, as Pi requires. This check keeps the batch
				// and the creation from applying twice when another harness on the same storage admitted
				// the id after the check above.
				const existing = await tx.submissionByRequest(this.root.id, inputRequestId);
				if (existing) return existing.id;
				const submissionId = await this.root.admit(tx, draft);
				if (creation) await recordCreation(tx, creation);
				await writeEffects(batch.state, tx);
				// Over the limit, the admission commits nothing: Pi rolls back a commit whose change throws.
				if (writesState) await checkStateSize(tx, limit);
				await configureFromRender(tx, this.root.id, rendered);
				return submissionId;
			}, context);
		const admission = this.#options.admission;
		const release = this.#registry.admitting(rendered);
		try {
			return { submissionId: await (admission ? admission(commit) : commit()) };
		} catch (error) {
			release();
			throw error;
		}
	}

	/** Wait for one submission to settle and read its reply. */
	async read(submissionId: SubmissionId, signal?: AbortSignal): Promise<AgentReply> {
		const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
		try {
			const submission = await this.harness.submission(submissionId, context);
			if (!submission) {
				throw new SubmissionNotFoundError({ submissionId });
			}
			return await this.#reply(submissionId, await submission.wait(context), context);
		} catch (error) {
			// A read the instance's shutdown cut short is retryable once it reopens.
			if (this.#closing && !(error instanceof FlueError) && !signal?.aborted) {
				throw new RuntimeUnavailableError({ state: 'draining' });
			}
			throw error;
		}
	}

	/** A submission's reply if it has settled, else its live Pi status (`queued` or `placed`). */
	async peek(submissionId: SubmissionId): Promise<AgentReply | PendingSubmission> {
		const submission = await this.harness.submission(submissionId, BACKGROUND_CONTEXT);
		if (!submission) throw new SubmissionNotFoundError({ submissionId });
		const record = await submission.status(BACKGROUND_CONTEXT);
		if (record.status === 'queued' || record.status === 'placed') {
			return { submissionId, status: record.status };
		}
		return this.#reply(submissionId, record as SettledSubmissionRecord, BACKGROUND_CONTEXT);
	}

	/**
	 * Pi's `abortSubmission` on the root conversation: withdraw one input
	 * that is still queued, which settles `unanswered` with reason
	 * `aborted`. An input already placed into a run is not touched
	 * (`already_placed`); `abort()` stops the run.
	 */
	async abortSubmission(
		submissionId: SubmissionId,
	): Promise<Exclude<Awaited<ReturnType<Harness['abortSubmission']>>, 'not_found'>> {
		const result = await this.harness.abortSubmission(
			submissionId,
			BACKGROUND_CONTEXT,
			this.root.id,
		);
		if (result === 'not_found') throw new SubmissionNotFoundError({ submissionId });
		return result;
	}

	/**
	 * Abort the root conversation's running work and queued deliveries.
	 * Sends already in admission when it is called are admitted first, so
	 * they are aborted like any queued delivery (Pi orders a submit and an
	 * abort by call). Resolves `true` when the root had work: a send in
	 * admission, a live task in its ordinary scope, or a queued input.
	 * Background work is not aborted, so it does not count.
	 */
	async abort(context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
		const admitting = [...this.#admitting];
		await Promise.all(admitting);
		const inspection = await this.harness.inspect(context);
		const rootId = this.root.id;
		const busy =
			admitting.length > 0 ||
			inspection.tasks.some(
				(task) => task.record.conversationId === rootId && !task.record.background,
			) ||
			inspection.submissions.some(
				(submission) => submission.conversationId === rootId && submission.type === 'input',
			);
		await this.root.abort(context);
		return busy;
	}

	/** Current `usePersistentState` values. */
	state(): JsonObject {
		return this.#doc.value.values;
	}

	/** The creation data: the creating send's while it is admitted, then the recorded value. */
	initialData(): unknown {
		return this.#creating !== undefined ? this.#creating.initialData : this.#doc.value.initialData;
	}

	/** The newest delivered message placed on the root. */
	delivery(): DeliveredMessage | undefined {
		return this.#delivery?.message;
	}

	async close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		this.#closing = true;
		this.#commits.detach();
		this.#doc.detach();
		// Cleanup runs alongside the harness close, which joins running tools: it ends
		// the commands of a tool that does not stop on its abort signal.
		await Promise.all([this.harness.close(context), this.#sandbox.close(context)]);
		await this.#mcp.close();
	}

	/**
	 * The sandbox lifecycle hooks receive: the one `factory` creates, which a
	 * start hook takes from its admission render and a finish hook from the
	 * last good render.
	 */
	async hookSandbox(factory: SandboxFactory | undefined): Promise<() => ExecutionEnv> {
		return sandboxAccessor(await this.#sandbox.environment(factory, this.id));
	}

	get rendered(): RenderedView {
		return this.#registry;
	}

	warnOnce(key: string, message: string, attributes?: Record<string, unknown>): void {
		if (this.#warned.has(key)) return;
		this.#warned.add(key);
		this.log.warn(message, attributes);
	}

	/** Tools of the declared MCP servers whose connections have resolved. */
	mcpTools(definitions: readonly McpConnectionDefinition[]): readonly ToolRegistration[] {
		return definitions.flatMap((definition) => this.#mcp.peek(definition)?.tools ?? []);
	}

	/**
	 * Connect the declared MCP servers. A required server's failure rejects
	 * when `strict`; an optional server's failure mounts no tools, and the
	 * next delivery retries.
	 */
	async #connectMcp(
		definitions: readonly McpConnectionDefinition[],
		strict: boolean,
	): Promise<void> {
		const results = await Promise.allSettled(
			definitions.map(async (definition) => this.#mcp.resolve(definition)),
		);
		for (const [index, result] of results.entries()) {
			const definition = definitions[index] as McpConnectionDefinition;
			if (result.status === 'fulfilled') {
				const { skipped } = result.value;
				if (skipped.length > 0) {
					this.warnOnce(
						`mcp-skipped:${definition.name}:${JSON.stringify(skipped)}`,
						`MCP server "${definition.name}" lists tools that require task-based execution, which is not supported; they are not mounted.`,
						{ tools: skipped },
					);
				}
				continue;
			}
			if (strict && !definition.optional) {
				throw new McpConnectionError({
					server: definition.name,
					url: String(definition.url),
					cause: result.reason,
				});
			}
			// The instance's own close ends a connect still in flight.
			if (this.#closing) continue;
			this.log.warn(`MCP server "${definition.name}" is unavailable; its tools are not mounted.`, {
				error: errorMessage(result.reason),
			});
		}
	}

	/**
	 * Advance the delivery cursor to the newest `flue.message` a commit placed
	 * on the root (Pi places a delivery when the root reaches it, at once or at
	 * a boundary), and mark the registry dirty when the commit changed what a
	 * render reads.
	 */
	#observeCommit(publication: CommitPublication): void {
		let renderInput = false;
		for (const change of publication.changes) {
			if (change.type === 'document') {
				if (change.record.kind === FlueInstanceDoc.definition.kind) renderInput = true;
				continue;
			}
			if (change.type !== 'entry' || change.value.conversationId !== this.root.id) continue;
			const entry = change.value;
			if (!FlueMessageEntry.is(entry)) continue;
			renderInput = true;
			if (this.#delivery === undefined || entry.id > this.#delivery.entry) {
				this.#delivery = { entry: entry.id, message: deliveredMessage(entry) };
			}
		}
		if (renderInput) this.#registry.invalidate();
	}

	async #reply(
		submissionId: SubmissionId,
		record: SettledSubmissionRecord,
		context: Context,
	): Promise<AgentReply> {
		const requestId = record.requestId !== undefined ? { requestId: record.requestId } : {};
		if (record.status === 'unanswered') {
			return {
				submissionId,
				...requestId,
				status: 'unanswered',
				reason: record.reason,
				...(record.detail !== undefined ? { detail: record.detail } : {}),
				text: '',
				data: {},
			};
		}
		if (record.type !== 'input') {
			return { submissionId, ...requestId, status: 'done', text: '', data: {} };
		}
		// Pi settles every input of a run with the same answer, so each one's
		// reply reads the whole run, from its first input through the answer and
		// the tool results after it.
		const entries = await settledRunEntries(
			this.root,
			{
				from: await settledRunStart(this.#requests, this.root.id, record, context),
				answer: record.answer,
			},
			context,
		);
		// A part's latest write is its value; delivered messages carry their admission
		// hooks' parts, tool results the parts their calls wrote, and each yield's
		// `flue.response` entry its finish hooks' parts and its answer's metadata.
		const data: Record<string, unknown> = {};
		let metadata: Record<string, unknown> | undefined;
		let text = '';
		for (const entry of entries) {
			if (FlueMessageEntry.is(entry)) Object.assign(data, entry.data.dataParts);
			if (FlueResponseEntry.is(entry)) {
				Object.assign(data, entry.data.data);
				// The final answer's metadata is written last.
				if (entry.data.metadata) metadata = entry.data.metadata;
			}
			Object.assign(data, toolData(entry));
			if (entry.id === record.answer) text = assistantText(entry);
		}
		return {
			submissionId,
			...requestId,
			status: 'done',
			text,
			data,
			...(metadata ? { metadata } : {}),
		};
	}
}

/** Record the creation data on the instance document. */
async function recordCreation(tx: Tx, creation: Creation): Promise<void> {
	if (creation.initialData === undefined) return;
	const doc = await tx.doc(FlueInstanceDoc);
	doc.initialData = creation.initialData;
}

/**
 * The agent's `initialData` contract static, shape-checked. Read directly
 * off the function — the schema is intrinsic contract, so it needs no
 * binding or registration to apply.
 */
function resolveAgentInitialDataSchema(agent: Agent): StandardSchemaV1 | undefined {
	if (agent.initialData === undefined) return undefined;
	if (!isStandardSchema(agent.initialData)) {
		throw new Error(
			`[flue] Agent "${agent.agentName ?? agent.name}" has an invalid initialData static: ` +
				'it must be a Standard Schema (Valibot, Zod, ArkType, ...) for the instance creation data.',
		);
	}
	return agent.initialData;
}

/** Validate creation data against the agent's schema; what it records must be strict JSON. */
async function parseCreationData(
	agent: Agent,
	initialData: unknown,
): Promise<JsonValue | undefined> {
	const schema = resolveAgentInitialDataSchema(agent);
	let data = initialData;
	if (schema !== undefined) {
		const parsed = await parseSchema(schema, initialData);
		if (!parsed.success) {
			throw new InvalidRequestError({
				reason:
					`The agent requires creation data matching its initialData schema: ${formatIssues(parsed.issues)}. ` +
					"Creation data rides the instance's first message ({ initialData, ... } beside the message).",
			});
		}
		data = parsed.output;
	}
	if (data === undefined) return undefined;
	try {
		return toJson(data, '`initialData`');
	} catch {
		throw new InvalidRequestError({
			reason:
				'`initialData` must be JSON: plain objects, arrays, strings, finite numbers, booleans, and null.',
		});
	}
}

/**
 * Flue's settings over the caller's: the root selects the agent's
 * extensions; compaction, stream, and retry follow the newest `useModel`.
 */
function flueSettings(
	registry: FlueAgentRegistry,
	overrides: HarnessSettings | undefined,
): () => HarnessSettings {
	return () => {
		const declared = registry.lastRendered?.config.model;
		const base = overrides?.compaction ?? {};
		return {
			...overrides,
			extensions: overrides?.extensions ?? registry.rootExtensions,
			compaction:
				declared?.compaction === false
					? { ...base, enabled: false }
					: { ...base, ...declared?.compaction },
			stream: { ...overrides?.stream, ...declared?.stream },
			retry: { ...overrides?.retry, ...declared?.retry },
		};
	};
}
