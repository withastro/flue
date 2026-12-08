import { copyJson, type JsonValue } from '@earendil-works/chord/json';
import { toJsonSchema } from '@valibot/to-json-schema';
import type * as v from 'valibot';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from './standard-schema.ts';
import type { ValidationIssue } from './types.ts';

// ─── Guards ──────────────────────────────────────────────────────────────────

// Protocol-independent value guards shared across the runtime.

/** A non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An object whose prototype is `Object.prototype` or `null`. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** Throw `[flue] <label> received unknown field "<key>"` for the first key of `value` outside `allowed`. */
export function assertKnownKeys(value: object, allowed: ReadonlySet<string>, label: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) {
			throw new Error(
				`[flue] ${label} received unknown field "${key}". Accepted fields: ${[...allowed].join(', ')}.`,
			);
		}
	}
}

/** Throw `[flue] <label> must be a non-empty string.` unless `value` is a string with non-whitespace content. */
export function assertNonEmptyString(value: unknown, label: string): asserts value is string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new Error(`[flue] ${label} must be a non-empty string.`);
	}
}

/** An object with a callable `then`. */
export function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		'then' in value &&
		typeof (value as { then: unknown }).then === 'function'
	);
}

/** A thrown value's message: `error.message` for an `Error`, else its string form. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// ─── Abort ───────────────────────────────────────────────────────────────────

// Cancellation primitives shared across the runtime: abort errors and abortable waits.

/** Build a standard `AbortError` (`DOMException`) carrying the signal's reason as `cause`. */
export function abortErrorFor(signal: AbortSignal): Error {
	const reason = signal.reason;
	const message =
		reason instanceof Error && reason.message
			? reason.message
			: typeof reason === 'string' && reason
				? reason
				: 'The operation was aborted.';
	const error = new DOMException(message, 'AbortError');
	// `cause` is read-only on DOMException in some runtimes.
	try {
		Object.defineProperty(error, 'cause', { value: reason, configurable: true });
	} catch {
		/* leave cause unset */
	}
	return error;
}

/**
 * Settle with `pending`, or reject with the signal's reason as soon as
 * `signal` aborts (immediately when it already has). Work that cannot cancel
 * mid-flight keeps running; its late settlement is consumed so nothing
 * surfaces as an unhandled rejection.
 */
export function settleOrAbort<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return pending;
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			pending.catch(() => undefined);
			reject(signal.reason);
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener('abort', onAbort, { once: true });
		pending.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			},
		);
	});
}

// ─── Base64 ──────────────────────────────────────────────────────────────────

// Base64 decoding on the platform `atob` primitive — runtime-agnostic
// (Node, Workers) and protocol-independent.

export function decodeBase64(value: string): Uint8Array {
	const binary = atob(value);
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

// ─── JSON ────────────────────────────────────────────────────────────────────

/**
 * Copy `value` into a strict-JSON tree, the form Pi stores: plain objects,
 * dense arrays, strings, finite numbers, booleans, and null. Object
 * properties set to `undefined` are dropped; anything else that is not JSON
 * (a `Date`, a class instance, `NaN`, a cycle) throws a `[flue]` error
 * naming `label`.
 */
export function toJson(value: unknown, label: string): JsonValue {
	try {
		return copyJson(value, { omitUndefinedProperties: true });
	} catch (error) {
		const reason = errorMessage(error);
		throw new Error(
			`[flue] ${label} is not JSON: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}.`,
			{
				cause: error,
			},
		);
	}
}

/**
 * {@link toJson} for a value that must be present: `undefined` throws
 * `[flue] <label> <undefinedReason>` instead of copying.
 */
export function toDefinedJson(value: unknown, label: string, undefinedReason: string): JsonValue {
	if (value === undefined) throw new Error(`[flue] ${label} ${undefinedReason}`);
	return toJson(value, label);
}

// ─── Schemas ─────────────────────────────────────────────────────────────────

type ReadonlyJsonValue =
	| null
	| boolean
	| number
	| string
	| readonly ReadonlyJsonValue[]
	| { readonly [key: string]: ReadonlyJsonValue };
type ReadonlyJsonSchema = Readonly<Record<string, ReadonlyJsonValue>>;

/** Converted schemas, per direction: `input` for what a caller sends, `output` for what validation produces. */
const jsonSchemas = {
	input: new WeakMap<object, ReadonlyJsonSchema>(),
	output: new WeakMap<object, ReadonlyJsonSchema>(),
};

/** A Standard Schema (https://standardschema.dev): Valibot, Zod, ArkType, and others. */
export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
	if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
	const props = (value as { '~standard'?: unknown })['~standard'];
	return isRecord(props) && props.version === 1 && typeof props.validate === 'function';
}

export function isValibotSchema(value: unknown): value is v.GenericSchema {
	if (!isStandardSchema(value)) return false;
	const schema = value as {
		kind?: unknown;
		type?: unknown;
		async?: unknown;
		'~run'?: unknown;
		'~standard': { vendor?: unknown };
	};
	return (
		schema.kind === 'schema' &&
		typeof schema.type === 'string' &&
		typeof schema.async === 'boolean' &&
		typeof schema['~run'] === 'function' &&
		schema['~standard'].vendor === 'valibot'
	);
}

/** The `~standard.jsonSchema` converter of a Standard JSON Schema, when the schema has one. */
function jsonSchemaConverter(schema: StandardSchemaV1): StandardJSONSchemaV1.Converter | undefined {
	const converter = (schema['~standard'] as Partial<StandardJSONSchemaV1.Props>).jsonSchema;
	return isRecord(converter) &&
		typeof converter.input === 'function' &&
		typeof converter.output === 'function'
		? converter
		: undefined;
}

/**
 * The JSON schema of a schema, cached per schema and direction. `input`
 * describes the values the schema accepts (a tool's arguments, which the
 * schema validates after the model sends them); `output` describes the values
 * validation produces. They differ for a schema with a transform. A Standard
 * JSON Schema converts itself (draft 2020-12); a Valibot schema converts
 * through `@valibot/to-json-schema`; any other schema throws, naming `label`.
 */
export function schemaToJsonSchema(
	schema: StandardSchemaV1,
	typeMode: 'input' | 'output',
	label: string,
): ReadonlyJsonSchema {
	const cache = jsonSchemas[typeMode];
	const cached = cache.get(schema);
	if (cached) return cached;
	const converter = jsonSchemaConverter(schema);
	let converted: Record<string, unknown>;
	if (converter) {
		try {
			// A JSON copy: the library's object stays its own, and only JSON reaches the model.
			converted = JSON.parse(
				JSON.stringify(converter[typeMode]({ target: 'draft-2020-12' })),
			) as Record<string, unknown>;
		} catch (cause) {
			throw new Error(
				`[flue] ${label} cannot be converted to JSON Schema: ${errorMessage(cause)}`,
				{
					cause,
				},
			);
		}
	} else if (isValibotSchema(schema)) {
		converted = toJsonSchema(schema, { typeMode, errorMode: 'ignore' }) as Record<string, unknown>;
	} else {
		throw new Error(
			`[flue] ${label} must be a schema the model can read as JSON Schema: a Standard JSON Schema ` +
				'(Zod, ArkType, ...) or a Valibot schema.',
		);
	}
	const { $schema: _schema, ...jsonSchema } = converted as { $schema?: unknown } & Record<
		string,
		ReadonlyJsonValue
	>;
	const frozen = deepFreeze(jsonSchema);
	cache.set(schema, frozen);
	return frozen;
}

/** Whether a converted JSON schema describes an object at the top level, as tool parameters must. */
export function isObjectJsonSchema(jsonSchema: ReadonlyJsonSchema): boolean {
	return jsonSchema.type === 'object';
}

function deepFreeze<T extends ReadonlyJsonValue>(value: T): T {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

/** A schema's verdict on a value: the validated output, or the issues. */
export type SchemaResult<T> =
	{ success: true; output: T } | { success: false; issues: ValidationIssue[] };

/** Validate `value` with a schema its owner checked when it was declared; the schema may validate asynchronously. */
export async function parseSchema<S extends StandardSchemaV1>(
	schema: S,
	value: unknown,
): Promise<SchemaResult<StandardSchemaV1.InferOutput<S>>> {
	return toSchemaResult(await schema['~standard'].validate(value));
}

/**
 * {@link parseSchema} for a synchronous caller: a schema that validates
 * asynchronously throws `[flue] <label> ...` instead.
 */
export function parseSchemaSync<S extends StandardSchemaV1>(
	schema: S,
	value: unknown,
	label: string,
): SchemaResult<StandardSchemaV1.InferOutput<S>> {
	const result = schema['~standard'].validate(value);
	if (isThenable(result)) {
		// The validation still settles; its rejection has nowhere to go.
		Promise.resolve(result).catch(() => {});
		throw new Error(
			`[flue] ${label} validated asynchronously. This write is synchronous: use a schema that validates synchronously.`,
		);
	}
	return toSchemaResult(result);
}

function toSchemaResult<T>(result: StandardSchemaV1.Result<T>): SchemaResult<T> {
	if (result.issues) return { success: false, issues: result.issues.map(normalizeIssue) };
	return { success: true, output: result.value };
}

/** An issue in {@link ValidationIssue}'s shape: path segments become their keys. */
export function normalizeIssue(issue: {
	readonly message: string;
	readonly path?: readonly unknown[] | undefined;
}): ValidationIssue {
	const path = issue.path
		?.map((segment) => (isRecord(segment) ? segment.key : segment))
		.filter(
			(key): key is PropertyKey =>
				typeof key === 'string' || typeof key === 'number' || typeof key === 'symbol',
		);
	return path && path.length > 0 ? { message: issue.message, path } : { message: issue.message };
}
