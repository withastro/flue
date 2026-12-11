/**
 * The Cloudflare host: everything the generated Worker entry builds on.
 *
 * - The Cloudflare context: which Durable Object hosts the code that is
 *   running, scoped per request/fiber.
 * - The Worker-side `FlueRuntime`: how Worker code reaches agent instances,
 *   each hosted by its own Durable Object.
 * - The Durable Object class the entry exports per agent: the agents SDK's
 *   `Agent` with a `PiHarness` on its lifecycle, hosting one `FlueInstance`
 *   over the object's SQLite database. The object's name is the instance id.
 *
 * The `agents` package itself is injected by the generated entry (the
 * `Agent` and `PiHarness` classes), keeping it out of this module graph.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@earendil-works/chord/context';
import { Harness, type HarnessOptions, type Storage, type Wake } from '@earendil-works/pi-durable';
import {
	AgentNotRegisteredError,
	InvalidRequestError,
	RouteNotFoundError,
	RuntimeUnavailableError,
} from '../errors.ts';
import type { AgentSet } from '../identity.ts';
import { FlueInstance } from '../instance.ts';
import type { FlueRuntime } from '../instance-http.ts';
import { handleInstanceRequest, INSTANCE_ORIGIN, instanceErrorResponse } from '../instance-http.ts';
import type { Agent } from '../types.ts';

// ─── Cloudflare context ────────────────────────────────────────────────

/*
 * Durable Objects are single-threaded, but async executions can still
 * interleave at await points. AsyncLocalStorage keeps the hosting Durable
 * Object's primitives scoped to the request/fiber that invoked them instead of
 * sharing a module global.
 */

/** What agent code reads about the Durable Object hosting it. */
export interface CloudflareContext {
	/** The agent's Durable Object. */
	identity: FlueDurableObjectIdentity;
	/** The Durable Object's SQLite database (`ctx.storage.sql`). */
	sql: SqlStorage;
	/** The Durable Object's container (`ctx.container`), when its class has a `containers` entry. */
	container?: Container;
}

export interface FlueDurableObjectIdentity {
	/** Durable Object class name, e.g. "FlueSupportAgent". */
	className: string;
	/** Instance name passed to idFromName/getByName. */
	name: string;
	/** Durable Object id rendered by DurableObjectState.id.toString(). */
	id: string;
}

const contextStorage = new AsyncLocalStorage<CloudflareContext>();

/**
 * The largest record Flue lets Pi store in one Durable Object SQLite value.
 * SQLite there refuses a value or row over 8 MiB (workerd's `MAX_ROW_LENGTH`,
 * 8 MiB + 34 bytes), and Pi stores each entry and each document revision as
 * one; the margin covers the record's envelope around what Flue measures.
 */
const MAX_RECORD_BYTES = 8 * 1024 * 1024 - 64 * 1024;

export function runWithCloudflareContext<T>(ctx: CloudflareContext, fn: () => T): T {
	return contextStorage.run(ctx, fn);
}

function currentContext(api: string): CloudflareContext {
	const ctx = contextStorage.getStore();
	if (!ctx) {
		throw new Error(
			`[flue] ${api}() is only available inside an agent's Durable Object (its tools, hooks, extensions, and sandbox creation).`,
		);
	}
	return ctx;
}

/** The identity of the agent's Durable Object. */
export function getDurableObjectIdentity(): FlueDurableObjectIdentity {
	return currentContext('getDurableObjectIdentity').identity;
}

/**
 * The SQLite database of the Durable Object hosting the agent instance
 * (`ctx.storage.sql`). Pi Durable keeps the instance's conversations in the
 * same database, in tables prefixed `pi_`; the agents SDK owns `cf_` and
 * Durable Objects own `_cf_`.
 */
export function getDurableObjectSql(): SqlStorage {
	return currentContext('getDurableObjectSql').sql;
}

/**
 * The container of the Durable Object hosting the agent instance
 * (`ctx.container`). Throws outside an agent's Durable Object.
 */
export function getDurableObjectContainer(): Container {
	const { container, identity } = currentContext('getDurableObjectContainer');
	if (!container) {
		throw new Error(
			`[flue] The Durable Object class ${identity.className} has no container. Attach one in cloudflare.config.ts: worker.exports.${identity.className} = exports.durableObject({ storage: 'sqlite', container }), with the container listed in "containers".`,
		);
	}
	return container;
}

// ─── Worker runtime ────────────────────────────────────────────────────

/*
 * Every transport (`dispatch()`, `init()`, the agent routers) goes through the
 * instance's HTTP surface (`instance-http.ts`), served inside the object by
 * the generated agent class; the Worker only forwards, with one `fetch` to
 * the object `getByName(id)` addresses on the agent's namespace. That fetch
 * starts a cold object's Lifecycle (and any work it resumes) inside the
 * object's Cloudflare context; the agents SDK's `getAgentByName` would start
 * it first over an RPC, outside that context.
 *
 * Every contact goes through this one address, so the agent's `cloudflare`
 * static places the object the same way whichever path reaches it first.
 */

export interface CloudflareRuntimeOptions {
	/** The Worker's agent set. */
	agents: AgentSet;
	/** The Durable Object namespace hosting `agentName`'s instances. */
	namespace(agentName: string): DurableObjectNamespace;
}

export function createCloudflareRuntime(options: CloudflareRuntimeOptions): FlueRuntime {
	return {
		agents: options.agents,
		handle: async ({ agentName, id, request, tail }) => {
			const agent = options.agents.get(agentName);
			if (!agent) {
				return instanceErrorResponse(new AgentNotRegisteredError({ agent: agentName }), request);
			}
			// A longer name addresses an object that does not know it.
			if (new TextEncoder().encode(id).length > MAX_OBJECT_NAME_BYTES) {
				return instanceErrorResponse(
					new InvalidRequestError({
						reason: `Agent instance ids must be at most ${MAX_OBJECT_NAME_BYTES} bytes.`,
					}),
					request,
				);
			}
			// The object sees the request at the instance origin, its path the
			// part below the instance URL.
			const url = new URL(request.url);
			const forwarded = new Request(`${INSTANCE_ORIGIN}${tail || '/'}${url.search}`, request);
			// `x-agents-*` headers steer the agents SDK inside the object (its
			// Lifecycle reads startup props from one); a client never sets them.
			for (const name of [...forwarded.headers.keys()]) {
				if (name.startsWith('x-agents-')) forwarded.headers.delete(name);
			}
			const locationHint = agent.cloudflare?.locationHint;
			const stub = options
				.namespace(agentName)
				.getByName(
					id,
					locationHint !== undefined
						? { locationHint: locationHint as DurableObjectLocationHint }
						: undefined,
				);
			try {
				return await stub.fetch(forwarded);
			} catch (error) {
				return instanceErrorResponse(objectUnavailable(error) ?? error, request);
			}
		},
	};
}

/** The longest Durable Object name, in UTF-8 bytes, that `ctx.id.name` exposes. */
const MAX_OBJECT_NAME_BYTES = 1024;

/**
 * A Durable Object error the platform marks transient: `overloaded` (too
 * many requests queued for the object) or `retryable` (the object was reset,
 * by a deploy for one). See
 * https://developers.cloudflare.com/durable-objects/best-practices/error-handling/.
 */
function objectUnavailable(error: unknown): RuntimeUnavailableError | undefined {
	if (typeof error !== 'object' || error === null) return undefined;
	const flags = error as { overloaded?: unknown; retryable?: unknown };
	if (flags.overloaded === true) return new RuntimeUnavailableError({ state: 'failed' });
	if (flags.retryable === true) return new RuntimeUnavailableError({ state: 'draining' });
	return undefined;
}

// ─── Durable Object class ──────────────────────────────────────────────

/*
 * `PiHarness` owns the Harness lifecycle: it opens Pi through the factory
 * given here (where Flue attaches its instance), resumes interrupted work,
 * and schedules the wake job that restarts an evicted object mid-run. Flue
 * admits each delivery through the raw Harness it opened (`pi()`), in one
 * commit with the delivery's start-hook effects, and holds a keep-alive
 * alarm across that commit, since Pi tells PiHarness of the new work only
 * after it.
 *
 * Every platform entry into the object runs inside its Cloudflare context,
 * so all the agent code Pi runs from there (renders, tools, extensions,
 * lifecycle hooks, sandbox creation) reads it.
 */

/** The agents `Agent` base, as the generated class uses it. */
export interface AgentHost {
	readonly ctx: DurableObjectState;
	readonly env: Record<string, unknown>;
	readonly lifecycle: {
		use(capability: object): unknown;
		/**
		 * Start the object's capabilities (PiHarness opens Pi). Concurrent
		 * callers share one startup; a failed one rejects with its capability's
		 * error and is retried by the next call.
		 */
		start(): Promise<void>;
	};
	/** The Durable Object `fetch` handler: sub-agent routing, then Lifecycle startup and `onRequest`. */
	fetch(request: Request): Promise<Response>;
	/** The Durable Object `alarm` handler: Lifecycle startup, then due jobs. */
	alarm(): Promise<void>;
	/**
	 * Hold an alarm heartbeat (a Lifecycle keep-alive job) while `fn` runs.
	 * The job is stored before `fn` starts, so an object lost meanwhile is
	 * restarted by its alarm.
	 */
	keepAliveWhile<T>(fn: () => Promise<T>): Promise<T>;
	onRequest(request: Request): Response | Promise<Response>;
	/**
	 * Decide a request whose path names a sub-agent (`/sub/<class>/<name>`)
	 * before the agents SDK routes it to one; a returned `Response` answers it.
	 */
	onBeforeSubAgent(
		request: Request,
		child: { className: string; name: string },
	): Promise<unknown>;
}

export type AgentHostClass = new (
	ctx: DurableObjectState,
	env: Record<string, unknown>,
) => AgentHost;

/** The `agents` release the generated class is built against. */
const AGENTS_VERSION = '0.33';

/** The `Agent` methods the generated class overrides or calls. */
const AGENT_METHODS = ['fetch', 'alarm', 'onBeforeSubAgent', 'keepAliveWhile'] as const;

/** The agents `Agent` method RPC callers (the agents SDK's `getAgentByName`) start its Lifecycle through. */
const RPC_START = '__unsafe_ensureInitialized';

/**
 * `agents/harness/pi`'s `PiHarness`, as Flue drives it: Flue admits through
 * the raw Pi Harness it opens, and PiHarness wakes the object for it.
 */
export interface PiHarnessLike {
	/** The opened Pi Harness; opens it (through the factory) when needed. */
	pi(): Promise<Harness>;
	/** Close the opened Pi Harness; durable state is untouched. */
	dispose(): Promise<void>;
}

export type PiHarnessClass<Tracing = unknown> = new (options: {
	harness: (context: {
		storage: Storage;
		context: Context;
		onWake: (wake: Wake) => void;
		/**
		 * `Harness.open`'s options with what PiHarness adds: `onWake`, and its
		 * `tracing`. From agents 0.35; older releases pass none.
		 */
		instrument?: (options: HarnessOptions) => HarnessOptions;
	}) => Promise<Harness>;
	/**
	 * The agent's name in PiHarness's traces (`gen_ai.agent.name`). Its
	 * default is the class name, which is `FlueAgent` for every agent.
	 */
	agentName?: string;
	/** PiHarness's own `tracing` option (experimental in the agents SDK). */
	tracing?: Tracing;
}) => PiHarnessLike;

export interface FlueAgentClassOptions<Tracing = unknown> {
	Agent: AgentHostClass;
	PiHarness: PiHarnessClass<Tracing>;
	agent: Agent;
	agentName: string;
	className: string;
	/**
	 * The app's `tracing` for PiHarness (from `cloudflare.ts`'s `piHarness`
	 * export), passed through unchanged. Omitted, PiHarness gets none.
	 */
	tracing?: Tracing;
}

/**
 * How to close the Flue object live on each Durable Object `ctx`, shared by
 * every evaluation of this module. In `vite dev`, the Cloudflare plugin's
 * Durable Object wrapper builds a new object on the same `ctx` when a reload
 * re-evaluates the Worker's modules, and leaves the old one running; two Pi
 * Harnesses on one SQLite database collide on its ids. A deployed `ctx` gets
 * one object, which the registry only holds.
 */
const LIVE_OBJECTS = Symbol.for('flue.cloudflare.liveAgentObjects');

function liveObjects(): WeakMap<DurableObjectState, () => Promise<void>> {
	const global = globalThis as {
		[LIVE_OBJECTS]?: WeakMap<DurableObjectState, () => Promise<void>>;
	};
	global[LIVE_OBJECTS] ??= new WeakMap();
	return global[LIVE_OBJECTS];
}

function unsupportedAgents(api: string): Error {
	return new Error(
		`[flue] The agents SDK has no ${api}, which Flue's Cloudflare agent class requires. Flue is built against agents ${AGENTS_VERSION}; check which agents version the project resolves.`,
	);
}

export function createFlueAgentClass<Tracing>(
	options: FlueAgentClassOptions<Tracing>,
): AgentHostClass {
	const { Agent: Base, PiHarness, agent, agentName, className, tracing } = options;
	for (const name of AGENT_METHODS) {
		if (typeof Base.prototype[name] !== 'function') throw unsupportedAgents(`Agent.${name}()`);
	}

	return class FlueAgent extends Base {
		readonly #pi: PiHarnessLike;
		#instance: FlueInstance | undefined;
		/** The close of the last Harness the object dropped. */
		#harnessClosing: Promise<void> | undefined;
		/** The close of the object this one replaces on the same `ctx`. */
		readonly #replacing: Promise<void> | undefined;

		constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
			super(ctx, env);
			if (typeof this.lifecycle?.start !== 'function') throw unsupportedAgents('lifecycle.start()');
			// The object this one replaces closes before anything reaches this one,
			// which opens Pi on the same database. It closes outside an input gate:
			// its running work settles on I/O a closed gate holds back.
			const replaced = liveObjects().get(ctx);
			liveObjects().set(ctx, () => this.#close());
			const replacing = replaced?.();
			this.#replacing = replacing;
			this.#pi = new PiHarness({
				// Traces name runs by the agent's identity (its function name or
				// `agentName` static), not by this class, whose name is the same
				// for every agent.
				agentName,
				...(tracing === undefined ? {} : { tracing }),
				harness: async ({ storage, context, onWake, instrument }) => {
					const setup = FlueInstance.setup({
						agent,
						agentName,
						id: this.#id,
						// One instance per object: eviction is the memory policy, and
						// retention timers would keep an idle object from being evicted.
						settings: { contextRetentionMs: 0, documentRetentionMs: 0 },
						// PiHarness sets the object's alarm for Pi's next wake, so the
						// object hibernates while Pi's tasks sleep.
						onWake,
						// Pi delivers `onWake` in a microtask after the admitting
						// commit, so an object lost in between would leave the admitted
						// message with no alarm. A keep-alive job, stored before the
						// commit and held until it returns, restarts such an object; its
						// Lifecycle startup opens Pi through PiHarness, which resumes Pi
						// and schedules its wake from `pi.wake()`.
						admission: (commit) => this.keepAliveWhile(commit),
						maxRecordBytes: MAX_RECORD_BYTES,
					});
					// A closing Harness finishes before its storage opens again.
					await this.#harnessClosing;
					let harness: Harness | undefined;
					try {
						// `instrument` adds PiHarness's tracing, when the app set one.
						// agents before 0.35 have neither, and get the options as they are.
						const harnessOptions = FlueInstance.harnessOptions(setup);
						harness = await Harness.open(
							storage,
							typeof instrument === 'function' ? instrument(harnessOptions) : harnessOptions,
							context,
						);
						const opened = harness;
						const instance = await FlueInstance.attach(opened, storage, setup, context);
						this.#instance = instance;
						// A storage error fails Pi's Session and closes the Harness, which
						// recovers by reopening from storage: PiHarness opens a new one at
						// the next contact. The Flue instance on the closing Harness goes
						// with it.
						opened.subscribeClose(() => {
							if (this.#instance !== instance) return;
							this.#instance = undefined;
							this.#harnessClosing = opened.closed
								.then(() => this.#enter(() => instance.close()))
								.catch(() => {});
						});
					} catch (error) {
						await harness?.close(context).catch(() => {});
						throw error;
					}
					return harness;
				},
			});
			this.lifecycle.use(this.#pi);
			const start: unknown = Reflect.get(this, RPC_START);
			if (replacing && typeof start === 'function') {
				Object.defineProperty(this, RPC_START, {
					value: (...args: unknown[]) => replacing.then(() => start.apply(this, args)),
					configurable: true,
					writable: true,
				});
			}
		}

		override onRequest(request: Request): Promise<Response> {
			return handleInstanceRequest(
				{
					id: this.#id,
					open: () => this.#open(),
					// The object always exists; the instance does once a delivery created it.
					exists: async () => (await this.#open()).created,
					abort: async () => (await this.#open()).abort(),
				},
				request,
				new URL(request.url).pathname,
			);
		}

		/**
		 * The instance surface has no sub-agents: a path the agents SDK would
		 * route to one answers as any other path the surface does not serve.
		 */
		override async onBeforeSubAgent(request: Request): Promise<Response> {
			return instanceErrorResponse(
				new RouteNotFoundError({ method: request.method, path: new URL(request.url).pathname }),
				request,
			);
		}

		/**
		 * Lifecycle startup opens Pi, and the Flue instance on it, before the
		 * agents `Agent` routes the request. A failed open answers with the
		 * error it failed with, rendered (and logged) as the instance surface
		 * renders any error.
		 */
		override async fetch(request: Request): Promise<Response> {
			await this.#replacing;
			return this.#enter(async () => {
				// The instance surface is HTTP only; the agents SDK would accept a
				// socket speaking its own protocol.
				if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
					return instanceErrorResponse(
						new InvalidRequestError({ reason: 'Agent instances do not accept WebSocket upgrades.' }),
						request,
					);
				}
				try {
					await this.lifecycle.start();
				} catch (error) {
					return instanceErrorResponse(error, request);
				}
				return super.fetch(request);
			});
		}

		override async alarm(): Promise<void> {
			await this.#replacing;
			return this.#enter(() => super.alarm());
		}

		async #open(): Promise<FlueInstance> {
			await this.#pi.pi();
			if (!this.#instance) {
				throw new Error('[flue] invariant: PiHarness opened without attaching the Flue instance.');
			}
			return this.#instance;
		}

		/** Close the Flue instance (its sandbox and MCP connections included) and Pi. */
		async #close(): Promise<void> {
			await this.#enter(async () => {
				const instance = this.#instance;
				this.#instance = undefined;
				try {
					await instance?.close();
				} finally {
					await this.#pi.dispose();
				}
			}).catch(() => {});
		}

		/**
		 * The instance id: the name the object was addressed by (`getByName`),
		 * read from the Durable Object itself, so no agents SDK naming scheme
		 * reinterprets it.
		 */
		get #id(): string {
			const name = this.ctx.id.name;
			if (name === undefined) {
				throw new Error(
					`[flue] The Durable Object hosting agent "${agentName}" has no name. Flue addresses each instance with getByName(id).`,
				);
			}
			return name;
		}

		#enter<T>(fn: () => T): T {
			const context: CloudflareContext = {
				identity: {
					className,
					name: this.#id,
					id: this.ctx.id.toString(),
				},
				sql: this.ctx.storage.sql,
				container: this.ctx.container,
			};
			return runWithCloudflareContext(context, fn);
		}
	};
}
