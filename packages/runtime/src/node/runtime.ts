/**
 * The Node runtime: the transport-free core of what a generated Flue server
 * entry does at boot, and every agent instance this process serves. `start()`
 * (public, `./start.ts`) and the CLI's `flue run` bootstrap are its consumers.
 *
 * Registration → instance directory → runtime seed and error rendering
 * (`assembleNodeAgentRuntime`) sits over the instance directory itself
 * (`createNodeRuntime`): each agent instance is its own Pi Harness over its
 * own storage, opened on first contact and closed again once it has sat idle.
 * One process owns the storages it opens; there is no cross-process
 * coordination.
 *
 * Kept free of `node:sqlite` and other Node-only imports (no default-storage
 * import) so it can sit in `@flue/runtime/internal`'s module graph, which
 * Workers builds also load.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
	AgentNotRegisteredError,
	configureErrorRendering,
	RuntimeUnavailableError,
} from '../errors.ts';
import type { AgentSet, FlueAgentRegistration } from '../identity.ts';
import { registerFlueAgents } from '../identity.ts';
import { FlueInstance } from '../instance.ts';
import type { FlueRuntime } from '../instance-http.ts';
import {
	clearFlueRuntime,
	configureFlueRuntime,
	getFlueRuntime,
	handleInstanceRequest,
	instanceErrorResponse,
} from '../instance-http.ts';
import type { Agent, FlueStorage, InstanceAddress } from '../types.ts';

// ─── Assembly ─────────────────────────────────────────────────────────

// Dev reloads load the new application before stopping the old one; a
// failed replacement hands the runtime back to the assembly it displaced
// instead of leaving it unconfigured.
const closedConfigurations = new WeakSet<FlueRuntime>();

export interface AssembleNodeAgentRuntimeOptions {
	/** The application's agents; the runtime serves exactly this set, keyed by name. */
	agents: readonly FlueAgentRegistration[];
	/** Where instances live. */
	storage: FlueStorage;
	/** Error envelopes carry their `dev` prose. */
	devMode?: boolean;
	/** How long an instance stays open with nothing to do; for tests. */
	idleCloseMs?: number;
}

export interface AssembledNodeAgentRuntime {
	runtime: FlueRuntime;
	/** Close every open instance and release the runtime configuration. */
	close(): Promise<void>;
}

/** Registration → instance directory → runtime seed and error rendering. */
export function assembleNodeAgentRuntime(
	options: AssembleNodeAgentRuntimeOptions,
): AssembledNodeAgentRuntime {
	assertFlueStorage(options.storage);
	const displacedConfiguration = getFlueRuntime();
	const agents = registerFlueAgents(options.agents);
	const node = createNodeRuntime({
		agents,
		storage: options.storage,
		...(options.idleCloseMs !== undefined ? { idleCloseMs: options.idleCloseMs } : {}),
	});
	configureFlueRuntime(node.runtime);
	configureErrorRendering({ devMode: options.devMode ?? false });

	let closing: Promise<void> | undefined;
	return {
		runtime: node.runtime,
		close() {
			closing ??= (async () => {
				closedConfigurations.add(node.runtime);
				// Reload-safe: only release a configuration this assembly owns.
				if (getFlueRuntime() === node.runtime) {
					if (displacedConfiguration && !closedConfigurations.has(displacedConfiguration)) {
						configureFlueRuntime(displacedConfiguration);
					} else {
						clearFlueRuntime();
					}
				}
				await node.close();
			})();
			return closing;
		},
	};
}

function assertFlueStorage(storage: FlueStorage): void {
	if (!storage || typeof storage.open !== 'function' || typeof storage.exists !== 'function') {
		throw new Error(
			'[flue] Persistence must be a FlueStorage — { open(address), exists(address) } returning Pi storages, like sqlite(dir) or memory() from @flue/runtime/node.',
		);
	}
}

// ─── Instance directory ───────────────────────────────────────────────

/** One string per instance address, for keying in-process maps. */
export function instanceKey({ agentName, id }: InstanceAddress): string {
	return `${agentName}\u0000${id}`;
}

interface NodeRuntimeOptions {
	agents: AgentSet;
	storage: FlueStorage;
	/** How long an instance stays open with nothing to do. Defaults to {@link IDLE_CLOSE_MS}. */
	idleCloseMs?: number;
}

interface NodeRuntime {
	runtime: FlueRuntime;
	/** Close every open instance (running work resumes when its storage is next opened). */
	close(): Promise<void>;
}

/**
 * How long an open instance waits with no request in flight, no event
 * stream open, and no live task or unsettled submission before it closes;
 * the next contact reopens it. Pi's own default retention for an idle
 * conversation's context.
 */
const IDLE_CLOSE_MS = 600_000;

/** One instance address's state in the directory. */
interface InstanceSlot {
	/** The instance, open or opening; absent while it is closed. */
	instance: Promise<FlueInstance> | undefined;
	/** Requests in flight, an event stream counting until its body ends. */
	requests: number;
	idleTimer: ReturnType<typeof setTimeout> | undefined;
	/** A close in progress; the instance reopens once it finishes. */
	closing: Promise<void> | undefined;
}

function createNodeRuntime(options: NodeRuntimeOptions): NodeRuntime {
	const idleCloseMs = options.idleCloseMs ?? IDLE_CLOSE_MS;
	const slots = new Map<string, InstanceSlot>();
	let closing = false;

	const key = (agentName: string, id: string) => instanceKey({ agentName, id });
	const slotAt = (slotKey: string): InstanceSlot => {
		let slot = slots.get(slotKey);
		if (!slot) {
			slot = { instance: undefined, requests: 0, idleTimer: undefined, closing: undefined };
			slots.set(slotKey, slot);
		}
		return slot;
	};
	/** Forget a slot that holds nothing. */
	const prune = (slotKey: string, slot: InstanceSlot): void => {
		if (slot.instance || slot.requests > 0 || slot.idleTimer || slot.closing) return;
		if (slots.get(slotKey) === slot) slots.delete(slotKey);
	};
	/** Empty `slot`'s instance if it is still `opening`. */
	const forget = (slotKey: string, slot: InstanceSlot, opening: Promise<FlueInstance>): void => {
		if (slot.instance !== opening) return;
		slot.instance = undefined;
		prune(slotKey, slot);
	};
	const instance = (agent: Agent, agentName: string, id: string): Promise<FlueInstance> => {
		if (closing) throw new RuntimeUnavailableError({ state: 'draining' });
		const slotKey = key(agentName, id);
		const slot = slotAt(slotKey);
		if (slot.instance) return slot.instance;
		const previousClose = slot.closing;
		const opening = (async () => {
			await previousClose;
			const storage = await options.storage.open({ agentName, id });
			const opened = await FlueInstance.open({
				agent,
				agentName,
				id,
				storage,
			});
			// A storage failure closes the Harness, and the instance closes with it; the
			// next contact reopens it. An idle or runtime close took the instance already.
			void opened.harness.closed.then(() => {
				if (slot.instance === opening) closeInstance(slotKey, slot, opened);
			});
			return opened;
		})();
		slot.instance = opening;
		opening.catch(() => forget(slotKey, slot, opening));
		return opening;
	};
	const exists = async (agent: Agent, agentName: string, id: string): Promise<boolean> => {
		const opened = slots.get(key(agentName, id))?.instance;
		if (opened) return (await opened).created;
		if (!(await options.storage.exists({ agentName, id }))) return false;
		return (await instance(agent, agentName, id)).created;
	};

	// An open instance may be admitting the send that creates it.
	const abort = async (agent: Agent, agentName: string, id: string): Promise<boolean> =>
		slots.get(key(agentName, id))?.instance !== undefined ||
		(await options.storage.exists({ agentName, id }))
			? (await instance(agent, agentName, id)).abort()
			: false;

	const holdOpen = (slotKey: string): void => {
		const slot = slotAt(slotKey);
		slot.requests++;
		clearTimeout(slot.idleTimer);
		slot.idleTimer = undefined;
	};
	const release = (slotKey: string): void => {
		const slot = slotAt(slotKey);
		slot.requests = Math.max(slot.requests - 1, 0);
		if (slot.requests > 0) return;
		scheduleIdleClose(slotKey, slot);
		prune(slotKey, slot);
	};
	const scheduleIdleClose = (slotKey: string, slot: InstanceSlot): void => {
		if (closing || !slot.instance) return;
		clearTimeout(slot.idleTimer);
		const timer = setTimeout(() => void closeIfIdle(slotKey, slot), idleCloseMs);
		// An idle instance never keeps the process alive.
		timer.unref?.();
		slot.idleTimer = timer;
	};
	// An instance with a live task or an unsettled submission keeps its Harness
	// running that work, and is checked again after another idle period.
	const closeIfIdle = async (slotKey: string, slot: InstanceSlot): Promise<void> => {
		slot.idleTimer = undefined;
		const opening = slot.instance;
		if (!opening || slot.requests > 0) {
			prune(slotKey, slot);
			return;
		}
		let opened: FlueInstance;
		let busy: boolean;
		try {
			opened = await opening;
			const inspection = await opened.harness.inspect(BACKGROUND_CONTEXT);
			busy = inspection.tasks.length > 0 || inspection.submissions.length > 0;
		} catch {
			// A failed open or a closed Harness already leaves the directory.
			return;
		}
		// A request that arrived during the inspection holds the instance open.
		if (closing || slot.instance !== opening || slot.requests > 0) return;
		if (busy) {
			scheduleIdleClose(slotKey, slot);
			return;
		}
		closeInstance(slotKey, slot, opened);
	};
	/** Take `opened` out of `slot` and close it; a reopen waits for the close. */
	const closeInstance = (slotKey: string, slot: InstanceSlot, opened: FlueInstance): void => {
		slot.instance = undefined;
		const closed: Promise<void> = opened
			.close()
			// Pi reports a Harness close that fails as `storage_failed`.
			.catch(() => {})
			.finally(() => {
				if (slot.closing === closed) slot.closing = undefined;
				prune(slotKey, slot);
			});
		slot.closing = closed;
	};

	return {
		runtime: {
			agents: options.agents,
			handle: async ({ agentName, id, request, tail }) => {
				const agent = options.agents.get(agentName);
				if (!agent) {
					return instanceErrorResponse(new AgentNotRegisteredError({ agent: agentName }), request);
				}
				const slotKey = key(agentName, id);
				holdOpen(slotKey);
				let response: Response;
				try {
					response = await handleInstanceRequest(
						{
							id,
							open: () => instance(agent, agentName, id),
							exists: () => exists(agent, agentName, id),
							abort: () => abort(agent, agentName, id),
						},
						request,
						tail,
					);
				} catch (error) {
					release(slotKey);
					throw error;
				}
				if (!response.body || !isEventStream(response)) {
					release(slotKey);
					return response;
				}
				return releasedAtEnd(response, response.body, () => release(slotKey));
			},
		},
		async close() {
			closing = true;
			const opened: Promise<FlueInstance>[] = [];
			for (const slot of slots.values()) {
				clearTimeout(slot.idleTimer);
				slot.idleTimer = undefined;
				if (slot.instance) opened.push(slot.instance);
			}
			const instances = await Promise.allSettled(opened);
			for (const slot of slots.values()) slot.instance = undefined;
			await Promise.all([
				...[...slots.values()].map((slot) => slot.closing),
				...instances.map((result) =>
					result.status === 'fulfilled' ? result.value.close() : undefined,
				),
			]);
		},
	};
}

function isEventStream(response: Response): boolean {
	return response.headers.get('content-type')?.startsWith('text/event-stream') ?? false;
}

/** `response` with a body that calls `onEnd` once it finishes, fails, or its reader cancels. */
function releasedAtEnd(
	response: Response,
	body: ReadableStream<Uint8Array>,
	onEnd: () => void,
): Response {
	const reader = body.getReader();
	let ended = false;
	const end = () => {
		if (ended) return;
		ended = true;
		onEnd();
	};
	const released = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const chunk = await reader.read();
				if (chunk.done) {
					end();
					controller.close();
				} else {
					controller.enqueue(chunk.value);
				}
			} catch (error) {
				end();
				controller.error(error);
			}
		},
		cancel(reason) {
			end();
			return reader.cancel(reason);
		},
	});
	return new Response(released, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}
