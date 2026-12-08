/**
 * `local()` — Sandbox factory binding directly to the host on the Node target.
 *
 * Pi's `NodeExecutionEnv` over the host filesystem, with the shell's
 * environment narrowed to an allowlist instead of inheriting the host's
 * (which would hand its secrets to the model's `bash` tool). Its working
 * directory is `local({ cwd })`.
 */
import * as path from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type {
	ExecutionEnv,
	ExecutionError,
	Result,
	ShellExecOptions,
	ShellExecResult,
} from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import type { SandboxFactory } from '../sandbox.ts';

/**
 * Shell-essential env vars inherited from `process.env` by default. Pulled
 * once at sandbox construction.
 *
 * Invariant: nothing on this list should be sensitive on a typical host.
 * Adding entries here is a security-relevant decision — secrets, tokens,
 * cloud-provider creds, and agent sockets MUST NOT appear. To expose
 * anything else, callers opt in explicitly via `options.env`.
 */
const DEFAULT_LOCAL_ENV_ALLOWLIST = [
	'PATH',
	'HOME',
	'USER',
	'LOGNAME',
	'HOSTNAME',
	'SHELL',
	'LANG',
	'LC_ALL',
	'LC_CTYPE',
	'TZ',
	'TERM',
	'TMPDIR',
	'TMP',
	'TEMP',
] as const;

/**
 * Windows additions to {@link DEFAULT_LOCAL_ENV_ALLOWLIST}: every Win32
 * process needs `SystemRoot` to load its system DLLs, and fails to start
 * (STATUS_DLL_INIT_FAILED) without it. `HOME` is usually unset on Windows,
 * so the profile variables stand in for it. Same invariant: OS paths only.
 */
const WINDOWS_LOCAL_ENV_ALLOWLIST = [
	'SystemRoot',
	'windir',
	'SystemDrive',
	'ComSpec',
	'PATHEXT',
	'USERPROFILE',
	'HOMEDRIVE',
	'HOMEPATH',
] as const;

export interface LocalSandboxOptions {
	/** Working directory. Defaults to `process.cwd()`. */
	cwd?: string;
	/**
	 * Variables layered over the allowlisted host variables; a key set to
	 * `undefined` removes one. The shell does not inherit the rest of the host
	 * environment.
	 */
	env?: Record<string, string | undefined>;
}

/**
 * Snapshot `process.env` through the allowlist, then layer user overrides.
 * Called once per sandbox; the result is captured in a closure and reused
 * across every `exec()` so per-call cost stays minimal and the env shape
 * is stable for the sandbox's lifetime (host mutations to `process.env`
 * after construction are NOT picked up).
 */
function resolveBaseEnv(userEnv: LocalSandboxOptions['env']): NodeJS.ProcessEnv {
	// Reject non-record shapes (JS callers, stray `any`s).
	if (userEnv !== undefined && (typeof userEnv !== 'object' || Array.isArray(userEnv))) {
		throw new TypeError(
			'[flue] local() `env` must be a Record<string, string | undefined>. ' +
				'To inherit the full host env, pass `env: { ...process.env }`.',
		);
	}

	const base: NodeJS.ProcessEnv = {};
	const allowlist =
		process.platform === 'win32'
			? [...DEFAULT_LOCAL_ENV_ALLOWLIST, ...WINDOWS_LOCAL_ENV_ALLOWLIST]
			: DEFAULT_LOCAL_ENV_ALLOWLIST;
	for (const key of allowlist) {
		const value = process.env[key];
		if (value !== undefined) base[key] = value;
	}
	if (!userEnv) return base;
	for (const [key, value] of Object.entries(userEnv)) {
		if (value === undefined) {
			delete base[key];
		} else {
			base[key] = value;
		}
	}
	return base;
}

class LocalExecutionEnv extends NodeExecutionEnv {
	readonly #baseEnv: Record<string, string>;

	constructor(cwd: string, baseEnv: Record<string, string>) {
		super({ cwd });
		this.#baseEnv = baseEnv;
	}

	override exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		return super.exec(
			command,
			{ ...options, inheritEnv: false, env: { ...this.#baseEnv, ...options?.env } },
			context,
		);
	}
}

/** The local sandbox's environment at `options.cwd`, with the allowlisted shell env. */
function createLocalSandbox(options: LocalSandboxOptions = {}): ExecutionEnv {
	const cwd = path.resolve(options.cwd ?? process.cwd());
	return new LocalExecutionEnv(cwd, resolveBaseEnv(options.env) as Record<string, string>);
}

export function local(options: LocalSandboxOptions = {}): SandboxFactory {
	return {
		createSandbox: () => createLocalSandbox(options),
	};
}
