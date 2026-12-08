/**
 * The sandbox feature: the adapter contract (`SandboxFactory`, `SandboxDriver`,
 * `BashLike`), the `sandboxFromDriver` and `bash()` adapters, the
 * `useSandbox` hook, an instance's sandbox slot (`SandboxSlot`), and Pi's `ExecutionEnv` over a Flue `SandboxDriver`
 * (`executionEnvFromDriver`).
 *
 * The driver is a small remote-sandbox contract (whole-file reads and
 * writes, `exec` that returns output once the command has ended, and
 * optional `stat`, `readdir`, `mkdir`, `rm`), so Pi's streaming and
 * positional primitives are served from in-memory copies: a `BinaryReader`
 * or `TextLineReader` holds the file as it was when opened, a `DirReader`
 * pages over one `readdir`, and `exec` delivers stdout, then stderr, after
 * the command settles. Operations the driver has no method for (an omitted
 * optional method, `rename`, `realpath`, temp dirs) run through `exec` with
 * shell-quoted arguments.
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import {
	type BinaryReader,
	type DirReader,
	type ExecutionEnv,
	ExecutionError,
	err,
	type FileChange,
	FileError,
	type FileInfo,
	type FileKind,
	type FileWatcher,
	type LineScan,
	LineScanner,
	ok,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	type ShellOutputInfo,
	type TextLine,
	type TextLineReader,
	toError,
	type WatchTarget,
} from '@earendil-works/pi-durable/env';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { SandboxDiedError } from './errors.ts';
import { requireAgentFrame } from './render.ts';
import type { FlueLogger } from './types.ts';
import { errorMessage, settleOrAbort } from './util.ts';

/**
 * File metadata a `SandboxDriver.stat` returns. Optional fields are omitted
 * when the provider does not expose them.
 */
export interface FileStat {
	isFile: boolean;
	isDirectory: boolean;
	isSymbolicLink?: boolean;
	size?: number;
	mtime?: Date;
}

/** Creates the agent's sandbox: Daytona, Cloudflare containers, a local directory, just-bash, … */
export interface SandboxFactory {
	/**
	 * Create the sandbox's environment. `id` is the agent instance id; the
	 * runtime may call this more than once for one instance.
	 */
	createSandbox(options: { id: string }): ExecutionEnv | Promise<ExecutionEnv>;
}

/** Result of one `SandboxDriver.exec` / `BashLike.exec` call. */
export interface ShellResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

/**
 * Structural type for the just-bash `Bash` runtime a {@link BashFactory} returns.
 * Purely structural — no just-bash import, so the runtime stays platform-agnostic.
 */
export interface BashLike {
	exec(
		command: string,
		options?: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal },
	): Promise<ShellResult>;
	getCwd(): string;
	/** The file methods of just-bash's `IFileSystem` that a {@link SandboxDriver} needs. */
	fs: {
		readFileBuffer(path: string): Promise<Uint8Array>;
		writeFile(path: string, content: string | Uint8Array): Promise<void>;
		stat(path: string): Promise<FileStat>;
		readdir(path: string): Promise<string[]>;
		mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
		rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
	};
}

/** Constructs a just-bash runtime; pass it to `bash()` to get a {@link SandboxFactory}. */
export type BashFactory = () => BashLike | Promise<BashLike>;

/**
 * The interface a remote sandbox provider implements; `sandboxFromDriver()`
 * builds the agent's environment from it. `stat`, `readdir`, `mkdir`, and
 * `rm` are optional and run through `exec` when omitted.
 */
export interface SandboxDriver {
	readFile(path: string): Promise<Uint8Array>;
	writeFile(path: string, content: string | Uint8Array): Promise<void>;
	stat?(path: string): Promise<FileStat>;
	readdir?(path: string): Promise<string[]>;
	mkdir?(path: string, options?: { recursive?: boolean }): Promise<void>;
	rm?(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
	exec(
		command: string,
		options?: {
			cwd?: string;
			env?: Record<string, string>;
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<ShellResult>;
	dispose?(): void | Promise<void>;
}

/** A driver with every file method, the omitted ones run through `exec`. */
type CompleteDriver = SandboxDriver &
	Required<Pick<SandboxDriver, 'stat' | 'readdir' | 'mkdir' | 'rm'>>;

/**
 * Wrap a {@link SandboxDriver} into a {@link SandboxFactory}. `cwd` is the
 * sandbox's working directory.
 */
export function sandboxFromDriver(driver: SandboxDriver, cwd: string): SandboxFactory {
	return {
		createSandbox: () => executionEnvFromDriver(driver, cwd),
	};
}

/**
 * Wrap a just-bash factory into a {@link SandboxFactory}, returned from
 * `useSandbox()`'s function: `useSandbox(() => bash(() => new Bash({ fs })), [])`.
 */
export function bash(factory: BashFactory): SandboxFactory {
	return {
		createSandbox: () => bashFactoryToSandbox(factory),
	};
}

/** The environment of one just-bash runtime, at the runtime's working directory. */
async function bashFactoryToSandbox(factory: BashFactory): Promise<ExecutionEnv> {
	const bash = await factory();
	assertBashLike(bash);
	return executionEnvFromDriver(bashDriver(bash), bash.getCwd());
}

function bashDriver(bash: BashLike): SandboxDriver {
	const fs = bash.fs;
	return {
		readFile: (path) => fs.readFileBuffer(path),
		writeFile: (path, content) => fs.writeFile(path, content),
		stat: (path) => fs.stat(path),
		readdir: (path) => fs.readdir(path),
		mkdir: (path, options) => fs.mkdir(path, options),
		rm: (path, options) => fs.rm(path, options),
		// just-bash has no native timeout option; the environment turns
		// `timeoutMs` into the signal it passes here.
		exec: (command, options) =>
			bash.exec(command, {
				...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
				...(options?.env !== undefined ? { env: options.env } : {}),
				...(options?.signal !== undefined ? { signal: options.signal } : {}),
			}),
	};
}

/** Duck-type detection for just-bash Bash instances. */
function isBashLike(value: unknown): value is BashLike {
	if (typeof value !== 'object' || value === null) return false;
	const candidate = value as Partial<BashLike>;
	return (
		typeof candidate.exec === 'function' &&
		typeof candidate.getCwd === 'function' &&
		typeof candidate.fs === 'object' &&
		candidate.fs !== null
	);
}

function assertBashLike(value: unknown): asserts value is BashLike {
	if (!isBashLike(value)) {
		throw new Error('[flue] BashFactory must return a Bash-like object.');
	}
}

/**
 * `useSandbox`'s per-instance render state: the function form's last deps
 * and the factory they produced, or the static value currently attached.
 */
export interface SandboxMemo {
	current?: { deps: readonly unknown[]; factory: SandboxFactory };
	/** The attached static value; a render that passes another one throws. */
	pinned?: SandboxFactory;
}

/** Pi's coding tools; `undefined` when the agent declares no sandbox. */
export function sandboxToolsOf(declared: boolean): readonly ToolRegistration[] | undefined {
	return declared ? CodingTools.tools : undefined;
}

/**
 * Close a root render's `useSandbox` bookkeeping: a render without a sandbox
 * detaches it, so the next attach, in either form, starts fresh.
 */
export function endSandboxRender(memo: SandboxMemo, config: { sandbox?: SandboxFactory }): void {
	if (config.sandbox !== undefined) return;
	memo.current = undefined;
	memo.pinned = undefined;
}

/**
 * Attach the sandbox this agent instance runs in, as a module-scope factory
 * or a `create` function with a deps array. The agent gains Pi's coding tools
 * acting on it. Throws outside a root agent render.
 *
 * ```ts
 * useSandbox(sandbox);                                            // module-scope factory
 * useSandbox(() => local({ env: { REGION: region } }), [region]); // replaced when region changes
 * ```
 */
export function useSandbox(sandbox: SandboxFactory): void;
export function useSandbox(create: () => SandboxFactory, deps: readonly unknown[]): void;
export function useSandbox(
	sandboxOrCreate: SandboxFactory | (() => SandboxFactory),
	...rest: [deps?: readonly unknown[]]
): void {
	const frame = requireAgentFrame('useSandbox', "Delegates share the parent agent's sandbox.");
	if (frame.sandbox !== undefined) {
		throw new Error(
			'[flue] useSandbox() was called twice in one render. An agent has one sandbox: attach it once, in the agent body or a single custom hook.',
		);
	}
	const memo = frame.state.sandboxMemo;
	if (typeof sandboxOrCreate === 'function') {
		const deps = rest[0];
		if (!Array.isArray(deps)) {
			throw new Error(
				'[flue] useSandbox(() => factory, deps) requires a deps array: the function runs again only when a dep changes. Pass [] to create the sandbox once per instance.',
			);
		}
		const previous = memo.current;
		if (previous && sameDeps(previous.deps, deps)) {
			frame.sandbox = previous.factory;
			return;
		}
		const factory = assertSandboxFactory(sandboxOrCreate());
		memo.current = { deps: [...deps], factory };
		memo.pinned = undefined;
		frame.sandbox = factory;
		return;
	}
	if (!isSandboxFactory(sandboxOrCreate)) {
		throw new Error(
			'[flue] useSandbox() takes a sandbox factory, useSandbox(sandbox), or a function returning one plus a deps array, useSandbox(() => local(), []).',
		);
	}
	if (rest.length > 0) {
		throw new Error(
			'[flue] useSandbox(sandbox) takes no second argument. To replace the sandbox when values change, use useSandbox(() => local(), deps).',
		);
	}
	if (memo.pinned !== undefined && !Object.is(memo.pinned, sandboxOrCreate)) {
		throw new Error(
			'[flue] useSandbox(sandbox) received a different sandbox than an earlier render. A static sandbox can never change: create it at module scope, or use useSandbox(() => local(), deps) to replace it when deps change.',
		);
	}
	memo.pinned = sandboxOrCreate;
	memo.current = undefined;
	frame.sandbox = sandboxOrCreate;
}

function isSandboxFactory(sandbox: unknown): sandbox is SandboxFactory {
	return (
		!!sandbox &&
		typeof sandbox === 'object' &&
		typeof (sandbox as Partial<SandboxFactory>).createSandbox === 'function'
	);
}

function assertSandboxFactory(sandbox: unknown): SandboxFactory {
	if (!isSandboxFactory(sandbox)) {
		throw new Error(
			'[flue] useSandbox() requires its function to return a sandbox factory (an object with createSandbox()), like the value local() returns.',
		);
	}
	return sandbox;
}

function sameDeps(previous: readonly unknown[], next: readonly unknown[]): boolean {
	return (
		previous.length === next.length && previous.every((dep, index) => Object.is(dep, next[index]))
	);
}

/**
 * The `sandbox` a tool or hook context reads: the agent's environment, or a
 * throw when the agent declares none. Read at access time, so a context that
 * never touches it works in a sandbox-less agent.
 */
export function sandboxAccessor(env: ExecutionEnv | undefined): () => ExecutionEnv {
	return () => {
		if (!env) {
			throw new Error(
				'[flue] sandbox is unavailable: the agent declared no sandbox. Call useSandbox() in the agent body.',
			);
		}
		return env;
	};
}

/**
 * An instance's sandbox slot: the environment of the sandbox the current
 * render declares. The sandbox is created on first use and kept while
 * renders pass the same factory; a different factory replaces it, and a
 * render without one drops it. A failed creation is retried by the next
 * use. A dropped sandbox's environment is cleaned up in the background, and
 * `close()` cleans up the current one's.
 */
export class SandboxSlot {
	readonly #log: FlueLogger;
	/** The current sandbox, the factory it was created from, and its environment once a use has resolved it. */
	#current:
		{ factory: SandboxFactory; sandbox: Promise<ExecutionEnv>; env?: ExecutionEnv } | undefined;

	constructor(log: FlueLogger) {
		this.#log = log;
	}

	/** The environment of the sandbox `factory` creates for instance `id`; `undefined` without a factory. */
	async environment(
		factory: SandboxFactory | undefined,
		id: string,
	): Promise<ExecutionEnv | undefined> {
		let current = this.#current;
		if (current && current.factory !== factory) {
			this.#current = undefined;
			void this.#cleanUp(current, BACKGROUND_CONTEXT);
			current = undefined;
		}
		if (!factory) return undefined;
		if (!current) {
			const sandbox = Promise.resolve(factory.createSandbox({ id }));
			const entry: { factory: SandboxFactory; sandbox: Promise<ExecutionEnv>; env?: ExecutionEnv } =
				{ factory, sandbox };
			this.#current = entry;
			sandbox.catch(() => {
				if (this.#current === entry) this.#current = undefined;
			});
			current = entry;
		}
		const env = await current.sandbox;
		current.env = env;
		return env;
	}

	/** Clean up the current sandbox's environment and empty the slot. */
	async close(context: Context): Promise<void> {
		const current = this.#current;
		this.#current = undefined;
		if (current) await this.#cleanUp(current, context);
	}

	/**
	 * Run Pi's `ExecutionEnv.cleanup` on `entry`'s environment, which ends the
	 * processes it still runs. A failure is logged.
	 */
	async #cleanUp(entry: { env?: ExecutionEnv }, context: Context): Promise<void> {
		const env = entry.env;
		entry.env = undefined;
		if (!env) return;
		try {
			await env.cleanup(context);
		} catch (error) {
			this.#log.error('A sandbox environment failed to clean up.', {
				error: errorMessage(error),
			});
		}
	}
}

const MAX_TIMEOUT_MS = 2_147_483_647;
/** How long a timed-out `exec` waits for the driver, which got the same deadline, to return the command's output. */
const TIMEOUT_OUTPUT_GRACE_MS = 2_000;
const encoder = new TextEncoder();
/** Whole-file text keeps a leading byte-order mark, as Pi's Node environment's `readTextFile` does. */
const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

/** Collapse `.`/`..`/empty segments into a normalized absolute POSIX path. */
function normalizePath(path: string): string {
	const segments: string[] = [];
	for (const segment of path.split('/')) {
		if (segment === '' || segment === '.') continue;
		if (segment === '..') segments.pop();
		else segments.push(segment);
	}
	return `/${segments.join('/')}`;
}

/** `path` as an absolute, normalized path, relative paths taken from `cwd`. */
function resolvePath(cwd: string, path: string): string {
	return normalizePath(path.startsWith('/') ? path : `${cwd}/${path}`);
}

function joinPosix(parts: readonly string[]): string {
	const joined = parts.filter((part) => part !== '').join('/');
	if (joined === '') return '.';
	const normalized = normalizePath(joined);
	return joined.startsWith('/') ? normalized : normalized.slice(1) || '.';
}

function basename(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1);
}

function parentDir(path: string): string {
	return path.replace(/\/[^/]*$/, '') || '/';
}

/**
 * Single-quote an argument for a POSIX shell; embedded quotes become `'\''`.
 */
function shellQuote(arg: string): string {
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `writeFile` parent-creation guarantee, implemented once for every
 * driver-built environment: `writeFile('out/nested/report.md', ...)` never
 * requires a prior `mkdir`, so drivers need not create parents themselves.
 *
 * Lazy by design: try the write first so the happy path costs a single call
 * (no extra remote round-trip per write). When the write fails — most often a
 * missing parent directory — `mkdir -p` the parent and retry once. Mkdir
 * errors are ignored so that when the original failure was something else
 * entirely, the retry reproduces it and its error propagates unchanged. An
 * abort stops the chain at the next step.
 */
async function writeFileCreatingParents(
	write: () => Promise<void>,
	mkdirParent: () => Promise<unknown>,
	signal: AbortSignal | undefined,
): Promise<void> {
	try {
		await write();
		return;
	} catch {
		// Fall through to parent creation + retry.
	}
	signal?.throwIfAborted();
	try {
		await mkdirParent();
	} catch {
		// Ignore: the retried write's error is the authoritative failure.
	}
	signal?.throwIfAborted();
	await write();
}

function isAbortLike(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const { name, code } = error as { name?: unknown; code?: unknown };
	return name === 'AbortError' || code === 'ABORT_ERR';
}

/** `FileError` codes of the errno codes Pi's Node environment maps. */
const ERRNO_CODES: Readonly<Record<string, FileError['code']>> = {
	ENOENT: 'not_found',
	EISDIR: 'is_directory',
	ENOTDIR: 'not_directory',
	EACCES: 'permission_denied',
	EPERM: 'permission_denied',
	EINVAL: 'invalid',
};

/**
 * Errno names and `strerror` wording, for failures that carry no `code`;
 * `no such file` also matches SFTP's `No such file` status.
 */
const ERRNO_TEXT: ReadonlyArray<[RegExp, FileError['code']]> = [
	[/\bENOENT\b|no such file/i, 'not_found'],
	[/\bEISDIR\b|is a directory/i, 'is_directory'],
	[/\bENOTDIR\b|not a directory/i, 'not_directory'],
	[/\bEACCES\b|\bEPERM\b|permission denied|operation not permitted/i, 'permission_denied'],
];

/**
 * Classify a driver failure by its string `code` when it has one, as Pi's
 * Node environment does, else by errno wording in its message: remote
 * sandbox SDKs rarely preserve codes but do relay the sandbox's
 * `No such file or directory` text.
 */
function toFileError(error: unknown, path?: string): FileError {
	if (error instanceof FileError) return error;
	const cause = toError(error);
	if (isAbortLike(error)) return new FileError('aborted', cause.message, path, cause);
	const code = (error as { code?: unknown } | null | undefined)?.code;
	if (typeof code === 'string') {
		return new FileError(ERRNO_CODES[code] ?? 'unknown', cause.message, path, cause);
	}
	const match = ERRNO_TEXT.find(([pattern]) => pattern.test(cause.message));
	return new FileError(match?.[1] ?? 'unknown', cause.message, path, cause);
}

/** The driver's `stat` of `path`; a result that is not an object is an `unknown` failure. */
async function statOf(driver: CompleteDriver, path: string): Promise<FileStat> {
	const stat: unknown = await driver.stat(path);
	if (typeof stat !== 'object' || stat === null) {
		throw new FileError('unknown', 'The sandbox driver returned no file metadata', path);
	}
	return stat as FileStat;
}

/** A driver failure as a `FileError`; any failure once the signal fired is `aborted`, whatever its reason. */
function driverFailure(error: unknown, signal: AbortSignal | undefined, path?: string): FileError {
	return signal?.aborted ? new FileError('aborted', 'aborted', path) : toFileError(error, path);
}

function abortResult<TValue>(
	signal: AbortSignal | undefined,
	path?: string,
): Result<TValue, FileError> | undefined {
	return signal?.aborted ? err(new FileError('aborted', 'aborted', path)) : undefined;
}

function closedResult<TValue>(what: string, path: string): Result<TValue, FileError> {
	return err(new FileError('invalid', `${what} is closed`, path));
}

/** A symlink reports as such even though the driver's `isFile`/`isDirectory` describe its target. */
function fileKindFromStat(stat: FileStat): FileKind | undefined {
	if (stat.isSymbolicLink) return 'symlink';
	if (stat.isFile) return 'file';
	if (stat.isDirectory) return 'directory';
	return undefined;
}

function fileInfoFromStat(path: string, stat: FileStat): Result<FileInfo, FileError> {
	const kind = fileKindFromStat(stat);
	if (!kind) return err(new FileError('invalid', 'Unsupported file type', path));
	return ok({
		name: basename(path),
		path,
		kind,
		size: stat.size ?? 0,
		mtimeMs: stat.mtime?.getTime() ?? 0,
	});
}

function toBytes(content: string | Uint8Array): Uint8Array {
	return typeof content === 'string' ? encoder.encode(content) : content;
}

function concatBytes(head: Uint8Array, tail: Uint8Array): Uint8Array {
	const bytes = new Uint8Array(head.length + tail.length);
	bytes.set(head, 0);
	bytes.set(tail, head.length);
	return bytes;
}

/** `pending`'s value, or `undefined` when it rejects or `ms` pass first. */
function settleWithin<T>(pending: Promise<T>, ms: number): Promise<T | undefined> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(undefined), ms);
		const done = (value: T | undefined): void => {
			clearTimeout(timer);
			resolve(value);
		};
		pending.then(done, () => done(undefined));
	});
}

/** Hand a settled command's output to `onOutput`, stdout first; a throwing callback is the returned error. */
function deliverOutput(
	result: ShellResult,
	options: ShellExecOptions | undefined,
	context: Context,
): ExecutionError | undefined {
	if (!options?.onOutput) return undefined;
	for (const stream of ['stdout', 'stderr'] as const) {
		const text = result[stream];
		if (text === '') continue;
		try {
			options.onOutput(text, context, { stream } satisfies ShellOutputInfo);
		} catch (error) {
			const cause = toError(error);
			return new ExecutionError('callback_error', cause.message, cause);
		}
	}
	return undefined;
}

/** Lines of a file as `TextLineReader` yields them, from one whole-file read. */
class BufferedTextLineReader implements TextLineReader {
	readonly #path: string;
	#rest: string | undefined;
	#closed = false;

	constructor(text: string, path: string) {
		this.#rest = text;
		this.#path = path;
	}

	async readLine(context: Context): Promise<Result<TextLine | undefined, FileError>> {
		const aborted = abortResult<TextLine | undefined>(context.abortSignal, this.#path);
		if (aborted) return aborted;
		if (this.#closed) return closedResult('Text line reader', this.#path);
		if (this.#rest === undefined) return ok(undefined);
		const newline = this.#rest.indexOf('\n');
		if (newline !== -1) {
			const text = this.#rest.slice(0, newline);
			this.#rest = this.#rest.slice(newline + 1);
			return ok({ text, terminated: true });
		}
		const text = this.#rest;
		this.#rest = undefined;
		return text === '' ? ok(undefined) : ok({ text, terminated: false });
	}

	async close(_context: Context): Promise<void> {
		this.#closed = true;
		this.#rest = undefined;
	}
}

/** Positional reads over the bytes a regular file held when it was opened. */
class BufferedBinaryReader implements BinaryReader {
	readonly #bytes: Uint8Array;
	readonly #fileInfo: FileInfo;
	readonly #path: string;
	#closed = false;

	constructor(bytes: Uint8Array, info: FileInfo) {
		this.#bytes = bytes;
		this.#fileInfo = info;
		this.#path = info.path;
	}

	async info(context: Context): Promise<Result<FileInfo, FileError>> {
		const aborted = abortResult<FileInfo>(context.abortSignal, this.#path);
		if (aborted) return aborted;
		if (this.#closed) return closedResult('Binary reader', this.#path);
		return ok(this.#fileInfo);
	}

	async read(
		offset: number,
		length: number,
		context: Context,
	): Promise<Result<Uint8Array, FileError>> {
		const aborted = abortResult<Uint8Array>(context.abortSignal, this.#path);
		if (aborted) return aborted;
		if (this.#closed) return closedResult('Binary reader', this.#path);
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isSafeInteger(length) ||
			length < 0
		) {
			return err(
				new FileError(
					'invalid',
					'Offset and length must be non-negative safe integers',
					this.#path,
				),
			);
		}
		if (offset >= this.#bytes.length) return ok(new Uint8Array(0));
		return ok(this.#bytes.slice(offset, offset + length));
	}

	async scanLines(
		options: { startLine: number; endLine?: number },
		context: Context,
	): Promise<Result<LineScan, FileError>> {
		const aborted = abortResult<LineScan>(context.abortSignal, this.#path);
		if (aborted) return aborted;
		if (this.#closed) return closedResult('Binary reader', this.#path);
		let scanner: LineScanner;
		try {
			scanner = new LineScanner(options.startLine, options.endLine);
		} catch {
			return err(new FileError('invalid', 'Invalid line range', this.#path));
		}
		scanner.push(this.#bytes);
		return ok(scanner.finish());
	}

	async close(_context: Context): Promise<void> {
		this.#closed = true;
	}
}

/** Pages over one `readdir` listing, stating each entry as it is paged. */
class BufferedDirReader implements DirReader {
	readonly #driver: CompleteDriver;
	readonly #path: string;
	readonly #names: string[];
	#position = 0;
	#closed = false;

	constructor(driver: CompleteDriver, path: string, names: string[]) {
		this.#driver = driver;
		this.#path = path;
		this.#names = names;
	}

	async next(
		maxEntries: number,
		context: Context,
	): Promise<Result<{ entries: FileInfo[]; done: boolean }, FileError>> {
		const aborted = abortResult<{ entries: FileInfo[]; done: boolean }>(
			context.abortSignal,
			this.#path,
		);
		if (aborted) return aborted;
		if (this.#closed) return closedResult('Directory reader', this.#path);
		if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
			return err(
				new FileError('invalid', 'maxEntries must be a positive safe integer', this.#path),
			);
		}
		const entries: FileInfo[] = [];
		while (this.#position < this.#names.length && entries.length < maxEntries) {
			const loopAbort = abortResult<{ entries: FileInfo[]; done: boolean }>(
				context.abortSignal,
				this.#path,
			);
			if (loopAbort) return loopAbort;
			const entryPath = `${this.#path === '/' ? '' : this.#path}/${this.#names[this.#position]}`;
			this.#position++;
			const info = await statEntry(this.#driver, entryPath);
			if (!info.ok) return info;
			if (info.value) entries.push(info.value);
		}
		return ok({ entries, done: this.#position >= this.#names.length });
	}

	async close(_context: Context): Promise<void> {
		this.#closed = true;
	}
}

/** A directory entry's info; `undefined` when it vanished since the listing or is of an unsupported kind. */
async function statEntry(
	driver: CompleteDriver,
	entryPath: string,
): Promise<Result<FileInfo | undefined, FileError>> {
	let stat: FileStat;
	try {
		stat = await statOf(driver, entryPath);
	} catch (error) {
		const fileError = toFileError(error, entryPath);
		if (fileError.code === 'not_found') return ok(undefined);
		return err(fileError);
	}
	const info = fileInfoFromStat(entryPath, stat);
	return ok(info.ok ? info.value : undefined);
}

/** File type bits of a `stat` mode. */
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

/**
 * Run one file command through the driver's `exec` and return its stdout.
 * A failing exit rejects with its stderr, as a driver's own method would;
 * exit 127 (no such command) is `not_supported`.
 */
async function runFileCommand(driver: SandboxDriver, command: string): Promise<string> {
	const result = await driver.exec(command);
	if (result.exitCode === 0) return result.stdout;
	const stderr = result.stderr.trim();
	if (result.exitCode === 127) throw new FileError('not_supported', stderr || 'command not found');
	throw new Error(stderr || `${command.split(' ', 1)[0]} exited with code ${result.exitCode}`);
}

/** One line of `stat -c '%f %s %Y'`: the type bits, size, and mtime. */
function parseStatLine(
	line: string | undefined,
): { type: number; size: number; mtime: Date } | undefined {
	const [mode, size, mtime, extra] = (line ?? '').split(' ');
	const fields = [Number.parseInt(mode ?? '', 16), Number(size), Number(mtime)];
	if (extra !== undefined || !fields.every((field) => Number.isSafeInteger(field)))
		return undefined;
	const [type = 0, bytes = 0, seconds = 0] = fields;
	return { type: type & S_IFMT, size: bytes, mtime: new Date(seconds * 1000) };
}

/** `driver` with each omitted file method run through its `exec`. */
function completeDriver(driver: SandboxDriver): CompleteDriver {
	return {
		readFile: (path) => driver.readFile(path),
		writeFile: (path, content) => driver.writeFile(path, content),
		exec: (command, options) => driver.exec(command, options),
		dispose: driver.dispose?.bind(driver),
		stat:
			driver.stat?.bind(driver) ??
			(async (path) => {
				// The first line describes the path itself, the second what a symlink
				// resolves to; a dangling symlink has no second line.
				const quoted = shellQuote(path);
				const output = await runFileCommand(
					driver,
					`stat -c '%f %s %Y' -- ${quoted} && { stat -L -c '%f %s %Y' -- ${quoted} 2>/dev/null || true; }`,
				);
				const [selfLine, targetLine] = output.trim().split('\n');
				const self = parseStatLine(selfLine);
				const target = targetLine === undefined ? undefined : parseStatLine(targetLine);
				if (!self || (targetLine !== undefined && !target)) {
					throw new Error(`Malformed stat output for ${path}: ${output}`);
				}
				const described = target ?? self;
				return {
					isFile: target?.type === S_IFREG,
					isDirectory: target?.type === S_IFDIR,
					isSymbolicLink: self.type === S_IFLNK,
					size: described.size,
					mtime: described.mtime,
				};
			}),
		readdir:
			driver.readdir?.bind(driver) ??
			(async (path) => {
				const output = await runFileCommand(
					driver,
					`cd -- ${shellQuote(path)} && for name in * .[!.]* ..?*; do if [ -e "$name" ] || [ -L "$name" ]; then printf '%s\\0' "$name"; fi; done`,
				);
				return output.split('\0').filter((name) => name !== '');
			}),
		mkdir:
			driver.mkdir?.bind(driver) ??
			(async (path, options) => {
				await runFileCommand(
					driver,
					`mkdir ${options?.recursive ? '-p ' : ''}-- ${shellQuote(path)}`,
				);
			}),
		rm:
			driver.rm?.bind(driver) ??
			(async (path, options) => {
				const flags = `${options?.recursive ? '-r ' : ''}${options?.force ? '-f ' : ''}`;
				await runFileCommand(driver, `rm ${flags}-- ${shellQuote(path)}`);
			}),
	};
}

/**
 * Adapt a Flue `SandboxDriver` to Pi's `ExecutionEnv`, with its own file
 * namespace id. `cwd` is the sandbox's working directory, which relative
 * paths resolve against.
 */
export function executionEnvFromDriver(driver: SandboxDriver, cwd: string): ExecutionEnv {
	return new DriverExecutionEnv(driver, cwd);
}

class DriverExecutionEnv implements ExecutionEnv {
	readonly id: string;
	cwd: string;
	readonly #driver: CompleteDriver;

	constructor(driver: SandboxDriver, cwd: string) {
		this.#driver = completeDriver(driver);
		this.cwd = normalizePath(cwd);
		this.id = crypto.randomUUID();
	}

	#resolve(path: string): string {
		return resolvePath(this.cwd, path);
	}

	/**
	 * Run one driver operation on `path`: a context that is already aborted
	 * or a driver failure becomes a `FileError` result. A read stops waiting
	 * when the context aborts. A mutation runs to completion, so it never
	 * lands after a later operation on the same path, and reports `aborted`
	 * when the context aborted meanwhile.
	 */
	async #file<T>(
		path: string,
		context: Context,
		operation: (resolved: string) => Promise<T>,
		mutates = false,
	): Promise<Result<T, FileError>> {
		const resolved = this.#resolve(path);
		const signal = context.abortSignal;
		const aborted = abortResult<T>(signal, resolved);
		if (aborted) return aborted;
		try {
			if (!mutates) return ok(await settleOrAbort(operation(resolved), signal));
			const value = await operation(resolved);
			return abortResult<T>(signal, resolved) ?? ok(value);
		} catch (error) {
			return err(driverFailure(error, signal, resolved));
		}
	}

	async absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
		return ok(this.#resolve(path));
	}

	async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
		return ok(joinPosix(parts));
	}

	async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
		return this.#file(path, context, async (resolved) =>
			decoder.decode(await this.#driver.readFile(resolved)),
		);
	}

	async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
		return this.#file(path, context, (resolved) => this.#driver.readFile(resolved));
	}

	async openTextLineReader(
		path: string,
		context: Context,
	): Promise<Result<TextLineReader, FileError>> {
		const resolved = this.#resolve(path);
		const bytes = await this.readBinaryFile(resolved, context);
		if (!bytes.ok) return bytes;
		// Decoding the whole file drops a leading byte-order mark, as Pi's streaming reader does.
		return ok(new BufferedTextLineReader(new TextDecoder().decode(bytes.value), resolved));
	}

	async readTextLines(
		path: string,
		options: { maxLines?: number } | undefined,
		context: Context,
	): Promise<Result<string[], FileError>> {
		if (options?.maxLines !== undefined && options.maxLines <= 0) return ok([]);
		const opened = await this.openTextLineReader(path, context);
		if (!opened.ok) return opened;
		const lines: string[] = [];
		try {
			while (options?.maxLines === undefined || lines.length < options.maxLines) {
				const line = await opened.value.readLine(context);
				if (!line.ok) return line;
				if (line.value === undefined) break;
				lines.push(line.value.text);
			}
			return ok(lines);
		} finally {
			await opened.value.close(context);
		}
	}

	async openBinaryReader(
		path: string,
		options: { noFollow?: boolean } | undefined,
		context: Context,
	): Promise<Result<BinaryReader, FileError>> {
		const resolved = this.#resolve(path);
		const statted = await this.#file(resolved, context, (target) => statOf(this.#driver, target));
		if (!statted.ok) return statted;
		const stat = statted.value;
		if (options?.noFollow && stat.isSymbolicLink) {
			return err(new FileError('invalid', 'Refusing to follow a symbolic link', resolved));
		}
		if (stat.isDirectory) {
			return err(
				new FileError('is_directory', 'EISDIR: illegal operation on a directory, read', resolved),
			);
		}
		if (!stat.isFile && !stat.isSymbolicLink) {
			return err(new FileError('invalid', 'Not a regular file', resolved));
		}
		const bytes = await this.readBinaryFile(resolved, context);
		if (!bytes.ok) return bytes;
		const info: FileInfo = {
			name: basename(resolved),
			path: resolved,
			kind: 'file',
			size: bytes.value.length,
			mtimeMs: stat.mtime?.getTime() ?? 0,
		};
		return ok(new BufferedBinaryReader(bytes.value, info));
	}

	async writeFile(
		path: string,
		content: string | Uint8Array,
		context: Context,
	): Promise<Result<void, FileError>> {
		return this.#file(
			path,
			context,
			(resolved) =>
				writeFileCreatingParents(
					() => this.#driver.writeFile(resolved, content),
					() => this.#driver.mkdir(parentDir(resolved), { recursive: true }),
					context.abortSignal,
				),
			true,
		);
	}

	async appendFile(
		path: string,
		content: string | Uint8Array,
		context: Context,
	): Promise<Result<void, FileError>> {
		const resolved = this.#resolve(path);
		const existing = await this.readBinaryFile(resolved, context);
		if (!existing.ok && existing.error.code !== 'not_found') return existing;
		const head = existing.ok ? existing.value : new Uint8Array(0);
		return this.writeFile(resolved, concatBytes(head, toBytes(content)), context);
	}

	async truncateFile(
		path: string,
		size: number,
		context: Context,
	): Promise<Result<void, FileError>> {
		const resolved = this.#resolve(path);
		const aborted = abortResult<void>(context.abortSignal, resolved);
		if (aborted) return aborted;
		if (!Number.isSafeInteger(size) || size < 0) {
			return err(
				new FileError('invalid', 'File size must be a non-negative safe integer', resolved),
			);
		}
		const existing = await this.readBinaryFile(resolved, context);
		if (!existing.ok) return existing;
		const bytes = existing.value;
		const resized =
			size <= bytes.length
				? bytes.slice(0, size)
				: concatBytes(bytes, new Uint8Array(size - bytes.length));
		return this.writeFile(resolved, resized, context);
	}

	/** Driver writes are complete when they settle; only the existence checks remain. */
	async flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
		const info = await this.fileInfo(path, context);
		if (!info.ok) return info;
		if (info.value.kind === 'directory') {
			return err(new FileError('is_directory', 'Is a directory', info.value.path));
		}
		return ok(undefined);
	}

	/** Driver renames and writes are complete when they settle; only the existence checks remain. */
	async flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
		const info = await this.fileInfo(path, context);
		if (!info.ok) return info;
		if (info.value.kind !== 'directory') {
			return err(new FileError('not_directory', 'Not a directory', info.value.path));
		}
		return ok(undefined);
	}

	async renameFile(
		sourcePath: string,
		destinationPath: string,
		context: Context,
	): Promise<Result<void, FileError>> {
		const source = this.#resolve(sourcePath);
		const destination = this.#resolve(destinationPath);
		const result = await this.#shellFileOperation(
			`mv -- ${shellQuote(source)} ${shellQuote(destination)}`,
			source,
			context,
			true,
		);
		return result.ok ? ok(undefined) : result;
	}

	async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
		const resolved = this.#resolve(path);
		const stat = await this.#file(resolved, context, (target) => statOf(this.#driver, target));
		return stat.ok ? fileInfoFromStat(resolved, stat.value) : stat;
	}

	async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
		const opened = await this.openDirReader(path, context);
		if (!opened.ok) return opened;
		const infos: FileInfo[] = [];
		try {
			for (;;) {
				const page = await opened.value.next(1000, context);
				if (!page.ok) return page;
				infos.push(...page.value.entries);
				if (page.value.done) return ok(infos);
			}
		} finally {
			await opened.value.close(context);
		}
	}

	async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
		const resolved = this.#resolve(path);
		const stat = await this.#file(resolved, context, (target) => statOf(this.#driver, target));
		if (!stat.ok) return stat;
		if (!stat.value.isDirectory) {
			return err(new FileError('not_directory', 'ENOTDIR: not a directory', resolved));
		}
		const names = await this.#file(resolved, context, (target) => this.#driver.readdir(target));
		if (!names.ok) return names;
		return ok(new BufferedDirReader(this.#driver, resolved, [...names.value]));
	}

	async watch(
		_targets: readonly WatchTarget[],
		_onChange: (change: FileChange) => void,
		_context: Context,
	): Promise<Result<FileWatcher, FileError>> {
		return err(new FileError('not_supported', 'The sandbox driver cannot watch files'));
	}

	async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
		const resolved = this.#resolve(path);
		const result = await this.#shellFileOperation(
			`realpath -- ${shellQuote(resolved)}`,
			resolved,
			context,
		);
		if (!result.ok) return result;
		const canonical = result.value.stdout.replace(/\n$/, '');
		return canonical === ''
			? err(new FileError('unknown', 'realpath printed nothing', resolved))
			: ok(canonical);
	}

	/** A `stat` that finds nothing answers `false`; any other failure is the result's error. */
	async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
		const info = await this.#file(path, context, (resolved) => statOf(this.#driver, resolved));
		if (info.ok) return ok(true);
		return info.error.code === 'not_found' ? ok(false) : info;
	}

	async createDir(
		path: string,
		options: { recursive?: boolean } | undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		return this.#file(
			path,
			context,
			(resolved) => this.#driver.mkdir(resolved, { recursive: options?.recursive ?? true }),
			true,
		);
	}

	async remove(
		path: string,
		options: { recursive?: boolean; force?: boolean } | undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		return this.#file(
			path,
			context,
			(resolved) =>
				this.#driver.rm(resolved, {
					recursive: options?.recursive ?? false,
					force: options?.force ?? false,
				}),
			true,
		);
	}

	async createTempDir(
		prefix: string | undefined,
		context: Context,
	): Promise<Result<string, FileError>> {
		// Both GNU and BSD mktemp accept an explicit template ending in X's.
		const template = `"\${TMPDIR:-/tmp}/"${shellQuote(prefix ?? 'tmp-')}XXXXXXXXXX`;
		const result = await this.#shellFileOperation(`mktemp -d ${template}`, undefined, context);
		if (!result.ok) return result;
		const dir = result.value.stdout.replace(/\n$/, '');
		return dir === '' ? err(new FileError('unknown', 'mktemp printed nothing')) : ok(dir);
	}

	async createTempFile(
		options: { prefix?: string; suffix?: string } | undefined,
		context: Context,
	): Promise<Result<string, FileError>> {
		const dir = await this.createTempDir('tmp-', context);
		if (!dir.ok) return dir;
		const filePath = `${dir.value}/${options?.prefix ?? ''}${crypto.randomUUID()}${options?.suffix ?? ''}`;
		const written = await this.writeFile(filePath, '', context);
		return written.ok ? ok(filePath) : written;
	}

	async exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		const signal = context.abortSignal;
		if (signal?.aborted) return err(new ExecutionError('aborted', 'aborted'));

		let timeoutMs: number | undefined;
		if (options?.timeout !== undefined) {
			if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
				return err(
					new ExecutionError('timeout', 'Invalid timeout: must be a finite number of seconds'),
				);
			}
			timeoutMs = Math.ceil(options.timeout * 1000);
			if (timeoutMs > MAX_TIMEOUT_MS) {
				return err(
					new ExecutionError(
						'timeout',
						`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`,
					),
				);
			}
		}

		// The driver only runs shell strings, so argv reaches the program
		// through the shell with every argument quoted.
		const argv = typeof command === 'string' ? undefined : command;
		if (argv !== undefined && argv.length === 0) {
			return err(new ExecutionError('spawn_error', 'Empty argv: no program to run'));
		}
		const shellCommand = typeof command === 'string' ? command : command.map(shellQuote).join(' ');
		const cwd = options?.cwd ? this.#resolve(options.cwd) : this.cwd;

		// The deadline is owned here so a driver that honors neither
		// `timeoutMs` nor `signal` still settles on time; its command is then
		// an orphan.
		const timeoutSignal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
		const mergedSignal =
			signal && timeoutSignal
				? AbortSignal.any([signal, timeoutSignal])
				: (signal ?? timeoutSignal);
		const interrupted = (): ExecutionError | undefined => {
			if (timeoutSignal?.aborted)
				return new ExecutionError('timeout', `timeout:${options?.timeout}`);
			if (signal?.aborted) return new ExecutionError('aborted', 'aborted');
			return undefined;
		};

		const pending = this.#driver.exec(shellCommand, {
			cwd,
			env: options?.env,
			timeoutMs,
			signal: mergedSignal,
		});
		let result: ShellResult | undefined;
		let failure: unknown;
		try {
			result = await settleOrAbort(pending, mergedSignal);
		} catch (error) {
			failure = error;
		}
		const interruption = interrupted();
		if (interruption?.code === 'timeout') {
			// The driver got the deadline as `timeoutMs`, so it may still return the output.
			result ??= await settleWithin(pending, TIMEOUT_OUTPUT_GRACE_MS);
			return err((result && deliverOutput(result, options, context)) || interruption);
		}
		if (interruption) return err(interruption);
		if (result === undefined) {
			const cause = toError(failure);
			// A dead sandbox has no shell left to run the command.
			const code = failure instanceof SandboxDiedError ? 'shell_unavailable' : 'unknown';
			return err(new ExecutionError(code, cause.message, cause));
		}
		// POSIX shells exit 127 when the program named by argv cannot be found.
		if (argv !== undefined && result.exitCode === 127) {
			return err(new ExecutionError('spawn_error', `Command not found: ${argv[0]}`));
		}

		const callbackError = deliverOutput(result, options, context);
		if (callbackError) return err(callbackError);

		const spillPath = await this.#spillOutput(result, options?.spill, context);
		if (!spillPath.ok) return spillPath;
		return ok({
			exitCode: result.exitCode,
			...(spillPath.value === undefined ? {} : { spillPath: spillPath.value }),
		});
	}

	/** Preserve the complete output in a temp file when it crosses the spill thresholds. */
	async #spillOutput(
		result: ShellResult,
		spill: ShellExecOptions['spill'],
		context: Context,
	): Promise<Result<string | undefined, ExecutionError>> {
		if (spill === undefined) return ok(undefined);
		const output = result.stdout + result.stderr;
		if (output === '') return ok(undefined);
		const bytes = encoder.encode(output).length;
		const newlines = output.split('\n').length - 1;
		const lines = newlines + (output.endsWith('\n') ? 0 : 1);
		if (bytes <= spill.afterBytes && lines <= spill.afterLines) return ok(undefined);
		const failure = (cause: FileError): Result<string | undefined, ExecutionError> =>
			err(
				new ExecutionError(
					'unknown',
					`Failed to preserve complete shell output: ${cause.message}`,
					cause,
				),
			);
		const created = await this.createTempFile({ prefix: 'pi-output-', suffix: '.log' }, context);
		if (!created.ok) return failure(created.error);
		const written = await this.writeFile(created.value, output, context);
		if (!written.ok) return failure(written.error);
		return ok(created.value);
	}

	/**
	 * Run a file operation through the shell, mapping a failing exit to a
	 * `FileError` by its stderr. A mutation is awaited to completion, as in `#file`.
	 */
	async #shellFileOperation(
		command: string,
		path: string | undefined,
		context: Context,
		mutates = false,
	): Promise<Result<ShellResult, FileError>> {
		const signal = context.abortSignal;
		const aborted = abortResult<ShellResult>(signal, path);
		if (aborted) return aborted;
		let result: ShellResult;
		try {
			const pending = this.#driver.exec(command, { cwd: this.cwd, signal });
			result = mutates ? await pending : await settleOrAbort(pending, signal);
		} catch (error) {
			return err(driverFailure(error, context.abortSignal, path));
		}
		if (context.abortSignal?.aborted) return err(new FileError('aborted', 'aborted', path));
		// POSIX shells exit 127 when the sandbox has no such command (`realpath` on just-bash).
		if (result.exitCode === 127) {
			return err(new FileError('not_supported', result.stderr.trim() || 'command not found', path));
		}
		if (result.exitCode !== 0) {
			return err(toFileError(new Error(result.stderr.trim() || `exit ${result.exitCode}`), path));
		}
		return ok(result);
	}

	/** Release what the driver holds. */
	async cleanup(_context: Context): Promise<void> {
		await this.#driver.dispose?.();
	}
}
