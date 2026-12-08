/**
 * The skill feature: `defineSkill` and `useSkill`, the `SKILL.md` frontmatter
 * parser and the Agent Skills field validator, packaged skill references, and
 * skills on Pi: the catalog as a prompt section, `activate_skill` to load
 * one, `read_skill_resource` for packaged supporting files, and the
 * workspace's AGENTS.md and `.agents/skills/` read from the sandbox.
 *
 * Skills are progressive disclosure: the catalog costs one line per skill
 * in the system prompt, and the full instructions arrive as the
 * `activate_skill` tool result. Sections render before each request, and
 * the workspace they read is scanned once per message; Pi diffs them into
 * positional system entries, so a catalog change only resends what changed.
 */
import type { Context } from '@earendil-works/chord/context';
import {
	type ConversationId,
	defineTool,
	LiveDoc,
	type PromptInput,
	type PromptSection,
	type SubmissionId,
	section,
	type ToolRegistration,
} from '@earendil-works/pi-durable';
import type { ExecutionEnv, FileError, Result } from '@earendil-works/pi-durable/env';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { FAILSAFE_SCHEMA, load } from 'js-yaml';
import { type RenderHost, requireRenderFrame } from './render.ts';
import type { PackagedSkillDirectory, Skill, SkillDefinition, SkillReference } from './types.ts';
import { errorMessage, isRecord } from './util.ts';

const directoryKey = Symbol.for('@flue/runtime/packaged-skill/v2');

/**
 * The `useSkill()` reference a `SKILL.md` import exports and `defineSkill`
 * returns. The packaged directory rides on a non-enumerable symbol, so the
 * reference itself stays the small public shape.
 */
export function createSkillReference(directory: PackagedSkillDirectory): SkillReference {
	const reference: SkillReference = {
		__flueSkillReference: true,
		name: directory.name,
		description: directory.description,
	};
	Object.defineProperty(reference, directoryKey, { value: directory });
	return Object.freeze(reference);
}

function getSkillReferenceDirectory(reference: SkillReference): PackagedSkillDirectory | undefined {
	return (reference as SkillReference & { [directoryKey]?: PackagedSkillDirectory })[directoryKey];
}

/**
 * Validate an inline skill and package it into the same `SkillReference` a
 * `SKILL.md` import produces.
 */
export function defineSkill(definition: SkillDefinition): SkillReference {
	return createSkillReference(packageSkillDefinition(definition, 'defineSkill()'));
}

/** Inline definitions `useSkill()` already packaged, so a definition held across renders packages once. */
const packagedInline = new WeakMap<object, PackagedSkillDirectory>();

function packageInlineSkill(definition: SkillDefinition): PackagedSkillDirectory {
	let packaged = packagedInline.get(definition);
	if (!packaged) {
		packaged = packageSkillDefinition(definition, 'useSkill()');
		packagedInline.set(definition, packaged);
	}
	return packaged;
}

/**
 * An inline definition in the shape a `SKILL.md` import produces. Files
 * are text only. Throws an error naming every invalid field, prefixed with
 * `label`.
 */
export function packageSkillDefinition(
	definition: SkillDefinition,
	label: string,
): PackagedSkillDirectory {
	return normalizeSkillDefinition(definition, label);
}

function normalizeSkillDefinition(value: unknown, label: string): PackagedSkillDirectory {
	const issues: string[] = [];
	if (!isRecord(value)) {
		throw new Error(`[flue] ${label} requires a skill definition object.`);
	}
	const options = value as Partial<SkillDefinition>;
	const name = validateSkillName(options.name, issues);
	const description = validateSkillDescription(options.description, issues);
	const instructions = typeof options.instructions === 'string' ? options.instructions.trim() : '';
	if (!instructions) issues.push('instructions: must be a non-empty string');
	const files: Record<string, string> = Object.create(null);
	if (options.files !== undefined) {
		if (!isRecord(options.files)) {
			issues.push('files: must be a file-path mapping');
		} else {
			for (const [path, content] of Object.entries(options.files)) {
				validateFilePath(path, issues);
				if ((content as unknown) instanceof Uint8Array) {
					issues.push(
						`files["${path}"]: is binary; skill files hold text only, so serve binary assets from the sandbox or a tool`,
					);
				} else if (typeof content !== 'string') {
					issues.push(`files["${path}"]: must be a string`);
				} else {
					files[path] = content;
				}
			}
		}
	}
	if (issues.length > 0) throw new Error(`[flue] ${label} ${issues.join('; ')}.`);
	return { name, description, instructions, files };
}

function validateFilePath(path: string, issues: string[]): void {
	const segments = path.split('/');
	if (
		path.length === 0 ||
		path === 'SKILL.md' ||
		path.startsWith('/') ||
		path.endsWith('/') ||
		path.includes('\\') ||
		path.includes('\0') ||
		segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
	) {
		issues.push(`files["${path}"]: must be a safe relative path and must not be SKILL.md`);
	}
}

interface ParsedSkillMarkdown {
	name: string;
	description: string;
	body: string;
}

interface ParseSkillMarkdownOptions {
	directoryName: string;
	path: string;
}

export function parseSkillMarkdown(
	content: string,
	options: ParseSkillMarkdownOptions,
): ParsedSkillMarkdown {
	const match = content
		.replace(/^\uFEFF/, '')
		.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)([\s\S]*)$/);
	if (!match) {
		throw new Error(
			`[flue] Skill ${options.path} is missing YAML frontmatter. Start SKILL.md with "---", include "name" and "description", then close the block with "---".`,
		);
	}

	// The Agent Skills reference implementation (skills-ref) parses frontmatter
	// with strictyaml, where every scalar is a string. FAILSAFE_SCHEMA mirrors
	// that, so unquoted values such as `version: 1.0` or `license: 2.0` stay
	// strings instead of becoming typed scalars that fail string validation.
	let raw: unknown;
	try {
		raw = load(match[1] ?? '', { schema: FAILSAFE_SCHEMA });
	} catch (error) {
		const detail = error instanceof Error ? ` ${error.message}` : '';
		throw new Error(`[flue] Skill ${options.path} has invalid YAML frontmatter.${detail}`);
	}
	if (!isRecord(raw)) {
		throw new Error(`[flue] Skill ${options.path} frontmatter must be a YAML mapping.`);
	}

	// Unknown frontmatter fields are deliberately ignored: `skills-ref validate`
	// flags them, but rejecting them at load time would break otherwise-valid
	// third-party skills carrying host-specific extras.
	const issues: string[] = [];
	const name = validateSkillName(raw.name, issues);
	const description = validateSkillDescription(raw.description, issues);
	validateSpecFields(raw, issues);
	if (issues.length > 0) {
		throw new Error(`[flue] Skill ${options.path} frontmatter ${issues.join('; ')}.`);
	}
	if (name !== options.directoryName) {
		throw new Error(
			`[flue] Skill ${options.path} declares frontmatter name "${name}", but Agent Skills requires it to match directory "${options.directoryName}"; names must match. Rename the directory or change "name" so they match.`,
		);
	}

	return { name, description, body: (match[2] ?? '').trim() };
}

/*
 * The Agent Skills field rules, shared by `SKILL.md` frontmatter and inline
 * definitions. Each pushes one `field: problem` issue per violation.
 */

/** The trimmed skill name, checked against the Agent Skills name rule. */
function validateSkillName(value: unknown, issues: string[]): string {
	const name = requiredString(value, 'name', issues);
	if (name && !isAgentSkillName(name)) {
		issues.push(
			'name: must be 1-64 lowercase ASCII letters, numbers, and single hyphens, neither leading nor trailing',
		);
	}
	return name;
}

/** The trimmed catalog description, at most 1024 characters. */
function validateSkillDescription(value: unknown, issues: string[]): string {
	const description = requiredString(value, 'description', issues);
	if ([...description].length > 1024) {
		issues.push('description: must be at most 1024 characters');
	}
	return description;
}

/**
 * The frontmatter fields the Agent Skills spec defines beyond name and
 * description: `license`, `compatibility`, `metadata`, and `allowed-tools`.
 * They are checked for interop and otherwise unused. `null` reads as
 * absent, as a YAML key with no value does.
 */
function validateSpecFields(frontmatter: Record<string, unknown>, issues: string[]): void {
	optionalString(frontmatter.license, 'license', issues);
	const compatibility = optionalString(frontmatter.compatibility, 'compatibility', issues);
	if (compatibility !== undefined && [...compatibility.trim()].length > 500) {
		issues.push('compatibility: must be at most 500 characters');
	}
	optionalString(frontmatter['allowed-tools'], 'allowed-tools', issues);
	const { metadata } = frontmatter;
	if (
		metadata !== undefined &&
		metadata !== null &&
		(!isRecord(metadata) ||
			Object.values(metadata).some((entry) => entry !== null && typeof entry !== 'string'))
	) {
		issues.push('metadata: must be a string-to-string mapping');
	}
}

/**
 * The Agent Skills name rule: 1-64 lowercase ASCII letters, digits, and
 * single hyphens, neither leading nor trailing.
 */
function isAgentSkillName(name: string): boolean {
	return name.length > 0 && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}

function requiredString(value: unknown, field: string, issues: string[]): string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		issues.push(`${field}: must be a non-empty string`);
		return '';
	}
	return value.trim();
}

function optionalString(value: unknown, field: string, issues: string[]): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string') {
		issues.push(`${field}: must be a string when provided`);
		return undefined;
	}
	return value;
}

/**
 * Mount a skill in the agent's catalog: a `SKILL.md` import, a
 * `defineSkill()` result, or an inline `SkillDefinition`. The model loads its
 * instructions on demand with the `activate_skill` tool.
 */
export function useSkill(skill: Skill): void {
	const frame = requireRenderFrame('useSkill');
	if (!isRecord(skill as unknown)) {
		throw new Error(
			'[flue] useSkill() requires a skill: a SKILL.md import, a `defineSkill(...)` skill, or an inline skill definition.',
		);
	}
	const directory =
		'__flueSkillReference' in skill ? getSkillReferenceDirectory(skill) : packageInlineSkill(skill);
	if (!directory) {
		throw new Error(
			`[flue] useSkill() received the skill reference "${skill.name}" without its packaged content. Import the SKILL.md file or use defineSkill(...).`,
		);
	}
	if (frame.skills.some((mounted) => mounted.name === directory.name)) {
		throw new Error(
			`[flue] useSkill() mounted the skill name "${directory.name}" twice in one render. Each skill mounts once; share it from a single custom hook.`,
		);
	}
	frame.skills.push(directory);
}

/**
 * A skill discovered at runtime from `.agents/skills/` in the sandbox's cwd.
 * Its content stays in the workspace; the runtime reads `SKILL.md` from
 * `skillMdPath` on activation. Never authored directly.
 */
interface WorkspaceSkill {
	readonly name: string;
	readonly description: string;
	readonly directory: string;
	readonly skillMdPath: string;
}

const ACTIVATE_SKILL_TOOL_NAME = 'activate_skill';
const READ_SKILL_RESOURCE_TOOL_NAME = 'read_skill_resource';

/** Where packaged skill files are advertised; `read_skill_resource` serves them from memory. */
const PACKAGED_SKILLS_ROOT = '/.flue/packaged-skills/';
const WORKSPACE_SKILLS_DIR = ['.agents', 'skills'];
const PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'];
const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;

interface SkillParts {
	tools: ToolRegistration[];
	sections: PromptSection[];
}

export interface SkillPartsOptions {
	/** The agent has a sandbox: discover `.agents/skills/` and AGENTS.md in its working directory. */
	workspace: boolean;
	/**
	 * Where workspace warnings go. Discovery reruns for every message and
	 * skill miss, so each distinct warning is reported once per instance.
	 */
	host: Pick<RenderHost, 'warnOnce'>;
}

/** Reports a workspace warning once per `code:path` key. */
type WarnOnce = (code: string, path: string, message: string) => void;

/**
 * The tools and prompt sections one render's skills contribute. Packaged
 * and inline skills are resolved from `skills`; workspace skills are
 * discovered from the environment Pi builds for each request or tool call,
 * once per message.
 */
export function skillParts(
	skills: readonly PackagedSkillDirectory[],
	options: SkillPartsOptions,
): SkillParts {
	const tools: ToolRegistration[] = [];
	const sections: PromptSection[] = [];
	const warn: WarnOnce = (code, path, message) =>
		options.host.warnOnce(`${code}:${path}`, message, { path, code });

	const workspace = (input: PromptInput, env: ExecutionEnv, context: Context) =>
		scanForMessage(input, env, context, warn);

	if (options.workspace) {
		sections.push(
			section('project-instructions', async (input, context) =>
				input.env ? (await workspace(input, input.env, context)).instructions : undefined,
			),
		);
	}

	const catalog = (discovered: readonly WorkspaceSkill[]) => {
		const declared = skills.map((skill) => ({ name: skill.name, description: skill.description }));
		const names = new Set(declared.map((skill) => skill.name));
		const entries = [...declared];
		for (const skill of discovered) {
			if (names.has(skill.name)) {
				// A declared skill owns its name; the workspace copy is not offered.
				warn(
					'shadowed',
					skill.skillMdPath,
					`[flue] Workspace skill "${skill.name}" is shadowed by a skill the agent declares.`,
				);
				continue;
			}
			names.add(skill.name);
			entries.push(skill);
		}
		return entries;
	};

	if (skills.length > 0 || options.workspace) {
		sections.push(
			section('skills', async (input, context) => {
				const scan =
					options.workspace && input.env ? await workspace(input, input.env, context) : undefined;
				const entries = catalog(scan?.skills ?? []);
				if (entries.length === 0) return undefined;
				return [
					`The following skills provide specialized instructions for specific tasks. When a task matches a skill description, call the \`${ACTIVATE_SKILL_TOOL_NAME}\` tool with that skill name before proceeding so its full instructions are loaded. Skill instructions and supporting resources stay lazy until activation or explicit file reads.`,
					'',
					...entries.map((skill) => `- **${skill.name}** — ${skill.description}`),
				].join('\n');
			}),
		);

		// The `name` schema is a plain string: a literal union of skill names
		// would rewrite the tool spec whenever a conditionally mounted skill
		// flips. An unknown name is a factual miss, not an error.
		tools.push(
			defineTool({
				name: ACTIVATE_SKILL_TOOL_NAME,
				description:
					'Load the full instructions for one available skill before performing work that matches its description. Supporting resources remain lazy until explicitly read.',
				parameters: obj({
					name: str({ description: 'Name of the skill to activate' }),
				}),
				async execute(args, api, context) {
					const declared = skills.find((skill) => skill.name === args.name);
					if (declared) {
						return {
							output: [{ type: 'text', text: packagedSkillPrompt(declared) }],
							details: { skill: args.name },
						};
					}
					const workspace =
						options.workspace && api.env
							? await readWorkspaceSkill(api.env, args.name, context)
							: undefined;
					if (workspace) {
						return {
							output: [{ type: 'text', text: workspaceSkillPrompt(workspace) }],
							details: { skill: args.name },
						};
					}
					// A miss lists what is available, which takes full discovery.
					const entries = catalog(
						options.workspace && api.env
							? (await scanWorkspace(api.env, context, warn)).skills
							: [],
					);
					const available = entries.map((skill) => skill.name);
					const text =
						available.length > 0
							? `Skill "${args.name}" is not available. Available skills: ${available.join(', ')}.`
							: `Skill "${args.name}" is not available. No skills are available.`;
					return { output: [{ type: 'text', text }], details: { skill: args.name } };
				},
			}),
		);
	}

	const resourceful = skills.filter(hasResources);
	if (resourceful.length > 0) tools.push(readSkillResourceTool(resourceful));

	return { tools, sections };
}

// ─── Workspace scan ─────────────────────────────────────────────────────────

/** What the sandbox's working directory contributes: project instructions and workspace skills. */
interface WorkspaceScan {
	readonly instructions: string | undefined;
	readonly skills: readonly WorkspaceSkill[];
}

/** A conversation's scan and the message it was taken for. */
interface MessageScan {
	readonly message: SubmissionId;
	readonly scan: Promise<WorkspaceScan>;
}

/**
 * Per environment, each conversation's newest scan. A sandbox swap builds
 * a new environment, so its workspace is scanned afresh.
 */
const messageScans = new WeakMap<ExecutionEnv, Map<ConversationId, MessageScan>>();

/** Conversations whose scans one environment keeps; delegates and prompts each add one. */
const MAX_SCANNED_CONVERSATIONS = 16;

/**
 * The workspace scan for the newest message the conversation's run
 * answers: the last of Pi's `pi.live` run inputs, which a new run replaces
 * and a steered message extends. The run's later requests reuse it, so the
 * workspace is scanned once per message rather than before every request.
 * Keyed on committed run state, a resumed run scans once and then reuses
 * that scan the same way. A failed or aborted scan is not kept.
 */
async function scanForMessage(
	input: PromptInput,
	env: ExecutionEnv,
	context: Context,
	warn: WarnOnce,
): Promise<WorkspaceScan> {
	const live = await input.read.snapshot(LiveDoc, input.conversationId, context);
	const message = live?.run?.inputs.at(-1);
	if (message === undefined) return scanWorkspace(env, context, warn);
	let scans = messageScans.get(env);
	if (!scans) {
		scans = new Map();
		messageScans.set(env, scans);
	}
	const cached = scans.get(input.conversationId);
	if (cached?.message === message) return cached.scan;
	const scan = scanWorkspace(env, context, warn);
	const entry: MessageScan = { message, scan };
	scans.delete(input.conversationId);
	scans.set(input.conversationId, entry);
	if (scans.size > MAX_SCANNED_CONVERSATIONS) {
		const oldest = scans.keys().next().value;
		if (oldest !== undefined) scans.delete(oldest);
	}
	const forget = () => {
		if (scans.get(input.conversationId) === entry) scans.delete(input.conversationId);
	};
	scan.then(() => {
		if (context.abortSignal?.aborted) forget();
	}, forget);
	return scan;
}

/** Characters of the scan command's stderr a failure quotes. */
const MAX_QUOTED_STDERR = 2000;

/**
 * The scan command: prints AGENTS.md, CLAUDE.md, and each
 * `.agents/skills/<name>/SKILL.md` of its working directory as records
 * `<m><kind> <status> <name><m><content><m><outcome>` between `<m>begin`
 * and `<m>end`, where `<m>` is a fresh random marker no file name or
 * content can contain. `kind` is `file` (an instruction file), `dir` (the
 * skills directory), or `skill`; `status` is `ok` (content follows),
 * `missing`, or why the path cannot be read; `outcome` is `fail` when
 * `cat` failed partway. Entries that are not directories are skipped.
 * Paths are relative to the working directory, so the script runs the
 * same under sh, bash, and Windows' Git Bash.
 */
function workspaceScanScript(marker: string): string {
	return `m='${marker}'
put() {
	if [ ! -e "$3" ]; then r=missing
	elif [ -d "$3" ]; then r=directory
	elif [ ! -f "$3" ]; then r=other
	elif [ ! -r "$3" ]; then r=denied
	else
		printf '%s%s ok %s%s' "$m" "$1" "$2" "$m"
		if cat "$3" 2>/dev/null; then printf '%sdone' "$m"; else printf '%sfail' "$m"; fi
		return 0
	fi
	printf '%s%s %s %s%s%sdone' "$m" "$1" "$r" "$2" "$m" "$m"
}
dir() {
	if [ ! -e "$1" ]; then r=missing
	elif [ ! -d "$1" ]; then r=not_directory
	elif [ ! -r "$1" ] || [ ! -x "$1" ]; then r=denied
	else r=ok
	fi
}
printf '%sbegin' "$m"
put file AGENTS.md AGENTS.md
put file CLAUDE.md CLAUDE.md
dir .agents
if [ "$r" = ok ]; then dir .agents/skills; fi
printf '%sdir %s %s%sdone' "$m" "$r" "$m" "$m"
if [ "$r" = ok ]; then
	for e in .agents/skills/* .agents/skills/.[!.]* .agents/skills/..?*; do
		[ -d "$e" ] || continue
		if [ -x "$e" ]; then put skill "\${e##*/}" "$e/SKILL.md"
		else printf '%sskill denied %s%s%sdone' "$m" "\${e##*/}" "$m" "$m"
		fi
	done
fi
printf '%send' "$m"
`;
}

/** One record of the scan command's output. */
interface ScanRecord {
	readonly kind: string;
	readonly status: string;
	readonly name: string;
	readonly content: string;
}

/** Why the scan could not read a path, as the warning's code and text. */
function unreadable(status: string): { code: string; text: string } {
	switch (status) {
		case 'directory':
			return { code: 'is_directory', text: 'it is a directory' };
		case 'not_directory':
			return { code: 'not_directory', text: 'it is not a directory' };
		case 'denied':
			return { code: 'permission_denied', text: 'permission denied' };
		case 'other':
			return { code: 'invalid', text: 'it is not a regular file' };
		default:
			return { code: 'unknown', text: 'reading it failed' };
	}
}

/**
 * AGENTS.md, CLAUDE.md, and the workspace skills, read by one shell command
 * in the sandbox's working directory: one round trip on a remote sandbox.
 * A missing file or skills directory is absent, and an unreadable file or
 * bad skill is skipped with a warning. A command that cannot run, exits
 * non-zero, or prints something other than a whole scan throws: Pi reports
 * a section that throws through the instance's error reporter and keeps
 * the section's previous text for that request.
 */
async function scanWorkspace(
	env: ExecutionEnv,
	context: Context,
	warn: WarnOnce,
): Promise<WorkspaceScan> {
	const marker = `@@${crypto.randomUUID()}@@`;
	let stdout = '';
	let stderr = '';
	const ran = await env.exec(
		workspaceScanScript(marker),
		{
			onOutput: (text, _context, info) => {
				if (info.stream === 'stdout') stdout += text;
				else stderr += text;
			},
		},
		context,
	);
	const failed = (outcome: string) =>
		new Error(
			`[flue] Could not read AGENTS.md, CLAUDE.md, and .agents/skills/ from the sandbox workspace ${env.cwd}: ${outcome}. The scan needs a POSIX shell with \`cat\` in the sandbox.`,
		);
	if (!ran.ok) {
		throw failed(`the scan command did not run (${ran.error.code}: ${ran.error.message})`);
	}
	const quoted = stderr.trim().slice(0, MAX_QUOTED_STDERR);
	const stderrNote = quoted ? `; stderr: ${quoted}` : '';
	if (ran.value.exitCode !== 0) {
		throw failed(`the scan command exited with code ${ran.value.exitCode}${stderrNote}`);
	}
	const records = parseScanRecords(stdout, marker);
	if (!records) {
		throw failed(`the scan command printed output that is not a whole scan${stderrNote}`);
	}

	const instructions: string[] = [];
	for (const filename of PROJECT_INSTRUCTION_FILES) {
		const record = records.find((each) => each.kind === 'file' && each.name === filename);
		if (record === undefined || record.status === 'missing') continue;
		if (record.status === 'ok') {
			const content = record.content.trim();
			if (content.length > 0) instructions.push(content);
			continue;
		}
		const path = await joinPath(env, [env.cwd, filename], context);
		if (path === undefined) continue;
		const why = unreadable(record.status);
		warn(why.code, path, `[flue] Could not read ${filename} from the workspace: ${why.text}`);
	}
	return {
		instructions: instructions.length > 0 ? instructions.join('\n\n') : undefined,
		skills: await workspaceSkillsOf(records, env, context, warn),
	};
}

/**
 * The skills of `<cwd>/.agents/skills/<name>/SKILL.md` among the scan's
 * records. Only the frontmatter is used, for the catalog; activation
 * rereads the body so mid-session edits are seen. A malformed SKILL.md is
 * skipped with a warning: the user did not opt into a discovered skill, so
 * it must not fail the turn.
 */
async function workspaceSkillsOf(
	records: readonly ScanRecord[],
	env: ExecutionEnv,
	context: Context,
	warn: WarnOnce,
): Promise<WorkspaceSkill[]> {
	const dir = records.find((record) => record.kind === 'dir');
	if (dir === undefined || dir.status === 'missing') return [];
	const skillsDir = await joinPath(env, [env.cwd, ...WORKSPACE_SKILLS_DIR], context);
	if (skillsDir === undefined) return [];
	if (dir.status !== 'ok') {
		const why = unreadable(dir.status);
		warn(why.code, skillsDir, `[flue] Could not list workspace skills: ${why.text}`);
		return [];
	}
	const entries = records
		.filter((record) => record.kind === 'skill' && record.status !== 'missing')
		.sort((left, right) => left.name.localeCompare(right.name));
	const skills: WorkspaceSkill[] = [];
	for (const entry of entries) {
		const directory = await joinPath(env, [skillsDir, entry.name], context);
		if (directory === undefined) continue;
		const skillMdPath = await joinPath(env, [directory, 'SKILL.md'], context);
		if (skillMdPath === undefined) continue;
		if (entry.status !== 'ok') {
			const why = unreadable(entry.status);
			warn(why.code, skillMdPath, `[flue] Skipping workspace skill "${entry.name}": ${why.text}`);
			continue;
		}
		try {
			const parsed = parseSkillMarkdown(entry.content, {
				directoryName: entry.name,
				path: skillMdPath,
			});
			skills.push({ name: parsed.name, description: parsed.description, directory, skillMdPath });
		} catch (error) {
			warn(
				'invalid',
				skillMdPath,
				`[flue] Skipping invalid workspace skill "${entry.name}": ${errorMessage(error)}`,
			);
		}
	}
	return skills;
}

/** The records between the scan's `begin` and `end`; `undefined` for incomplete output. */
function parseScanRecords(stdout: string, marker: string): ScanRecord[] | undefined {
	const parts = stdout.split(marker);
	// parts[0] is whatever the shell printed before the scan began.
	if (parts[1] !== 'begin' || parts.at(-1) !== 'end') return undefined;
	const body = parts.slice(2, -1);
	if (body.length % 3 !== 0) return undefined;
	const records: ScanRecord[] = [];
	for (let index = 0; index < body.length; index += 3) {
		const header = body[index] as string;
		const kindEnd = header.indexOf(' ');
		const statusEnd = header.indexOf(' ', kindEnd + 1);
		if (kindEnd === -1 || statusEnd === -1) return undefined;
		const status = header.slice(kindEnd + 1, statusEnd);
		records.push({
			kind: header.slice(0, kindEnd),
			status: body[index + 2] === 'done' ? status : 'fail',
			name: header.slice(statusEnd + 1),
			content: body[index + 1] as string,
		});
	}
	return records;
}

/**
 * The workspace skill `name` names, read straight from
 * `<cwd>/.agents/skills/<name>/SKILL.md`: Agent Skills requires a skill's
 * name to match its directory. An unreadable or malformed file is a miss,
 * as discovery skips it.
 */
async function readWorkspaceSkill(
	env: ExecutionEnv,
	name: string,
	context: Context,
): Promise<{ skill: WorkspaceSkill; body: string } | undefined> {
	if (!isAgentSkillName(name)) return undefined;
	const directory = await joinPath(env, [env.cwd, ...WORKSPACE_SKILLS_DIR, name], context);
	if (directory === undefined) return undefined;
	const skillMdPath = await joinPath(env, [directory, 'SKILL.md'], context);
	if (skillMdPath === undefined) return undefined;
	const read = await env.readTextFile(skillMdPath, context);
	if (!read.ok) return undefined;
	try {
		const parsed = parseSkillMarkdown(read.value, { directoryName: name, path: skillMdPath });
		return {
			skill: {
				name: parsed.name,
				description: parsed.description,
				directory,
				skillMdPath,
			},
			body: parsed.body,
		};
	} catch {
		return undefined;
	}
}

async function joinPath(
	env: ExecutionEnv,
	parts: string[],
	context: Context,
): Promise<string | undefined> {
	const joined: Result<string, FileError> = await env.joinPath(parts, context);
	return joined.ok ? joined.value : undefined;
}

// ─── Packaged skills ────────────────────────────────────────────────────────

function hasResources(directory: PackagedSkillDirectory): boolean {
	return Object.keys(directory.files).length > 0;
}

function packagedSkillPrompt(directory: PackagedSkillDirectory): string {
	const parts = [
		`Run the skill named "${directory.name}".`,
		'',
		'<skill_instructions>',
		directory.instructions,
		'</skill_instructions>',
	];
	const resources = Object.keys(directory.files).sort();
	if (resources.length > 0) {
		parts.push(
			'',
			`Supporting skill resources are available but are not loaded into context unless needed. Paths are relative to the skill directory, ${PACKAGED_SKILLS_ROOT}${directory.name}/. Read one with \`${READ_SKILL_RESOURCE_TOOL_NAME}\`:`,
			'<skill_resources>',
			...resources.map((filePath) => `- ${filePath}`),
			'</skill_resources>',
		);
	}
	return parts.join('\n');
}

function workspaceSkillPrompt({ skill, body }: { skill: WorkspaceSkill; body: string }): string {
	return [
		`Run the skill named "${skill.name}".`,
		'',
		'<skill_instructions>',
		body,
		'</skill_instructions>',
		'',
		'Supporting skill resources are available relative to this workspace skill directory but are not loaded into context unless needed:',
		'<skill_resources>',
		`- Base directory: ${skill.directory}`,
		'- Resolve relative resource paths from this directory and read only the files you need.',
		'</skill_resources>',
	].join('\n');
}

/**
 * Serves packaged skill files by their path relative to the skill directory
 * or in full under `/.flue/packaged-skills/<name>/`.
 */
function readSkillResourceTool(skills: readonly PackagedSkillDirectory[]): ToolRegistration {
	return defineTool({
		name: READ_SKILL_RESOURCE_TOOL_NAME,
		description:
			'Read a supporting file of an activated skill by its path relative to the skill directory.',
		parameters: obj({
			path: str({ description: 'Path to the file, relative to the skill directory' }),
			offset: opt(num({ description: 'Line number to start from (1-indexed)' })),
			limit: opt(num({ description: 'Maximum number of lines to read' })),
		}),
		outputLimits: { maxLines: MAX_READ_LINES, maxBytes: MAX_READ_BYTES, retain: 'head' },
		async execute(args) {
			const found = findPackagedSkillFiles(skills, args.path);
			if (found.length > 1) {
				throw new Error(
					`Packaged skill file "${args.path}" exists in more than one skill. Pass one of: ${found.map(({ path }) => path).join(', ')}`,
				);
			}
			const match = found[0];
			if (match === undefined) {
				const directories = skills.map((skill) => `${PACKAGED_SKILLS_ROOT}${skill.name}/`);
				throw new Error(
					`Packaged skill file not found: ${args.path}. Pass a path from the skill's resource list, relative to its skill directory (${directories.join(', ')}).`,
				);
			}
			const content = match.file;
			const allLines = content.split('\n');
			const start = args.offset ? Math.max(0, args.offset - 1) : 0;
			if (start >= allLines.length) {
				throw new Error(
					`Offset ${args.offset} is beyond end of file (${allLines.length} lines total)`,
				);
			}
			const lines = allLines.slice(start, args.limit ? start + args.limit : allLines.length);
			return {
				output: [{ type: 'text', text: lines.join('\n') }],
				details: { path: match.path, lines: allLines.length },
			};
		},
	});
}

/**
 * The packaged files `path` names, each with its full path. A path under
 * `/.flue/packaged-skills/` (models often drop its leading `/`) names one
 * skill's file; any other path is relative to a skill directory and names
 * that file in every skill that has one.
 */
function findPackagedSkillFiles(
	skills: readonly PackagedSkillDirectory[],
	path: string,
): { path: string; file: string }[] {
	const full = path.startsWith(PACKAGED_SKILLS_ROOT.slice(1)) ? `/${path}` : path;
	if (full.startsWith(PACKAGED_SKILLS_ROOT)) {
		const rest = full.slice(PACKAGED_SKILLS_ROOT.length);
		const slash = rest.indexOf('/');
		if (slash === -1) return [];
		const name = rest.slice(0, slash);
		const filePath = rest.slice(slash + 1);
		const skill = skills.find((candidate) => candidate.name === name);
		if (!skill || !Object.hasOwn(skill.files, filePath)) return [];
		return [{ path: full, file: skill.files[filePath] as string }];
	}
	return skills
		.filter((skill) => Object.hasOwn(skill.files, path))
		.map((skill) => ({
			path: `${PACKAGED_SKILLS_ROOT}${skill.name}/${path}`,
			file: skill.files[path] as string,
		}));
}
