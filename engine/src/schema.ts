import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A small JSON Schema validator covering exactly the keywords the schemas in
 * <plugin>/schemas/ use. Loading a schema that contains any other keyword
 * throws, so a constraint can never be written down and silently not enforced.
 */

export type JsonSchema = { [key: string]: unknown };

export interface SchemaIssue {
  path: string;
  message: string;
}

const ANNOTATIONS = new Set(["$schema", "$id", "$comment", "title", "description", "default", "examples"]);
const SUBSCHEMA = new Set(["items", "contains", "not", "if", "then", "else"]);
const SUBSCHEMA_LIST = new Set(["allOf", "anyOf", "oneOf"]);
const SUBSCHEMA_MAP = new Set(["properties", "$defs"]);
const ASSERTIONS = new Set([
  "type",
  "enum",
  "const",
  "required",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "$ref",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSupported(schema: unknown, where: string): void {
  if (typeof schema === "boolean") return;
  if (!isObject(schema)) throw new Error(`Schema at ${where} must be an object or boolean`);
  for (const [key, value] of Object.entries(schema)) {
    if (ANNOTATIONS.has(key) || ASSERTIONS.has(key)) continue;
    if (SUBSCHEMA.has(key)) {
      assertSupported(value, `${where}/${key}`);
    } else if (SUBSCHEMA_LIST.has(key)) {
      if (!Array.isArray(value)) throw new Error(`${where}/${key} must be an array`);
      value.forEach((sub, i) => assertSupported(sub, `${where}/${key}/${i}`));
    } else if (SUBSCHEMA_MAP.has(key)) {
      if (!isObject(value)) throw new Error(`${where}/${key} must be an object`);
      for (const [name, sub] of Object.entries(value)) assertSupported(sub, `${where}/${key}/${name}`);
    } else if (key === "additionalProperties") {
      assertSupported(value, `${where}/${key}`);
    } else {
      throw new Error(`Unsupported JSON Schema keyword "${key}" at ${where}`);
    }
  }
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  return actual === type || (type === "number" && actual === "integer");
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

function resolveRef(root: JsonSchema, ref: string): unknown {
  if (!ref.startsWith("#/")) throw new Error(`Only local $ref is supported, got "${ref}"`);
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    if (!isObject(node) || !(part in node)) throw new Error(`Unresolvable $ref "${ref}"`);
    node = node[part];
  }
  return node;
}

function check(schema: unknown, value: unknown, path: string, root: JsonSchema, out: SchemaIssue[]): void {
  if (schema === true) return;
  if (schema === false) {
    out.push({ path, message: "is not allowed" });
    return;
  }
  const s = schema as JsonSchema;

  if (typeof s.$ref === "string") check(resolveRef(root, s.$ref), value, path, root, out);

  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    if (!types.some((t) => matchesType(value, t))) {
      out.push({ path, message: `must be ${types.join(" or ")}, got ${typeOf(value)}` });
      return; // further keyword failures would only be noise
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((option) => deepEqual(option, value))) {
    out.push({ path, message: `must be one of ${JSON.stringify(s.enum)}` });
  }
  if ("const" in s && !deepEqual(s.const, value)) {
    out.push({ path, message: `must equal ${JSON.stringify(s.const)}` });
  }

  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) {
      out.push({ path, message: `must be at least ${s.minLength} characters` });
    }
    if (typeof s.maxLength === "number" && value.length > s.maxLength) {
      out.push({ path, message: `must be at most ${s.maxLength} characters` });
    }
    if (typeof s.pattern === "string" && !new RegExp(s.pattern).test(value)) {
      out.push({ path, message: `must match pattern ${s.pattern}` });
    }
  }

  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) out.push({ path, message: `must be >= ${s.minimum}` });
    if (typeof s.maximum === "number" && value > s.maximum) out.push({ path, message: `must be <= ${s.maximum}` });
  }

  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) {
      out.push({ path, message: `must have at least ${s.minItems} item(s)` });
    }
    if (typeof s.maxItems === "number" && value.length > s.maxItems) {
      out.push({ path, message: `must have at most ${s.maxItems} item(s)` });
    }
    if (s.items !== undefined) value.forEach((item, i) => check(s.items, item, `${path}/${i}`, root, out));
    if (s.contains !== undefined && !value.some((item) => passes(s.contains, item, root))) {
      out.push({ path, message: "has no item matching the required `contains` shape" });
    }
  }

  if (isObject(value)) {
    const props = isObject(s.properties) ? s.properties : {};
    if (Array.isArray(s.required)) {
      for (const key of s.required as string[]) {
        if (!(key in value)) out.push({ path: `${path}/${key}`, message: "is required" });
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) check(sub, value[key], `${path}/${key}`, root, out);
    }
    if (s.additionalProperties !== undefined && s.additionalProperties !== true) {
      for (const key of Object.keys(value)) {
        if (key in props) continue;
        if (s.additionalProperties === false) out.push({ path: `${path}/${key}`, message: "is not an allowed property" });
        else check(s.additionalProperties, value[key], `${path}/${key}`, root, out);
      }
    }
  }

  if (Array.isArray(s.allOf)) for (const sub of s.allOf) check(sub, value, path, root, out);
  if (Array.isArray(s.anyOf) && !s.anyOf.some((sub) => passes(sub, value, root))) {
    out.push({ path, message: "matches none of the allowed alternatives" });
  }
  if (Array.isArray(s.oneOf)) {
    const hits = s.oneOf.filter((sub) => passes(sub, value, root)).length;
    if (hits !== 1) out.push({ path, message: `must match exactly one alternative, matched ${hits}` });
  }
  if (s.not !== undefined && passes(s.not, value, root)) out.push({ path, message: "matches a forbidden shape" });
  if (s.if !== undefined) {
    const branch = passes(s.if, value, root) ? s.then : s.else;
    if (branch !== undefined) check(branch, value, path, root, out);
  }
}

function passes(schema: unknown, value: unknown, root: JsonSchema): boolean {
  const issues: SchemaIssue[] = [];
  check(schema, value, "", root, issues);
  return issues.length === 0;
}

export function validateAgainst(schema: JsonSchema, value: unknown): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  check(schema, value, "", schema, issues);
  return issues;
}

export function formatIssues(issues: SchemaIssue[], limit = 12): string {
  const lines = issues.slice(0, limit).map((i) => `${i.path || "(root)"} ${i.message}`);
  if (issues.length > limit) lines.push(`…and ${issues.length - limit} more`);
  return lines.join("; ");
}

export class SchemaValidationError extends Error {
  constructor(
    public readonly schemaName: string,
    public readonly issues: SchemaIssue[]
  ) {
    super(`${schemaName} failed validation: ${formatIssues(issues)}`);
    this.name = "SchemaValidationError";
  }
}

/**
 * Structured-output endpoints (`codex exec --output-schema`, `claude
 * --json-schema`) accept a stricter dialect than the canonical schemas use:
 * every property required, no additional properties, no conditionals or
 * length/pattern limits. This derives that dialect; the canonical schema is
 * still enforced by the engine on whatever the model returns.
 */
const PROVIDER_DROPPED = new Set([
  "$schema",
  "$id",
  "$comment",
  "title",
  "default",
  "examples",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "const",
]);

function withNull(schema: JsonSchema): JsonSchema {
  if (Array.isArray(schema.enum)) {
    return schema.enum.includes(null) ? schema : { ...schema, enum: [...schema.enum, null] };
  }
  if (schema.type === undefined) return { anyOf: [schema, { type: "null" }] };
  const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
  return types.includes("null") ? schema : { ...schema, type: [...types, "null"] };
}

function toProvider(schema: unknown, root: JsonSchema, omit: Set<string>): JsonSchema {
  if (!isObject(schema)) return {};
  if (typeof schema.$ref === "string") {
    // Inline refs: some structured-output dialects reject $ref next to siblings.
    return toProvider(resolveRef(root, schema.$ref), root, omit);
  }
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(schema)) {
    if (PROVIDER_DROPPED.has(key) || key === "$defs") continue;
    if (key === "properties" || key === "required" || key === "additionalProperties") continue;
    if (key === "items") out.items = toProvider(value, root, omit);
    else out[key] = value;
  }
  if ("const" in schema) out.enum = [schema.const];

  const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
  if (types.includes("object")) {
    const props = isObject(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
    const outProps: Record<string, JsonSchema> = {};
    for (const [key, sub] of Object.entries(props)) {
      if (omit.has(key)) continue;
      const converted = toProvider(sub, root, omit);
      outProps[key] = required.has(key) ? converted : withNull(converted);
    }
    out.properties = outProps;
    out.required = Object.keys(outProps);
    out.additionalProperties = false;
  }
  return out;
}

/** Remove nulls a provider emitted for properties the canonical schema treats as optional. */
export function stripNulls<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripNulls(item)) as unknown as T;
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, sub] of Object.entries(value)) {
      if (sub === null) continue;
      out[key] = stripNulls(sub);
    }
    return out as T;
  }
  return value;
}

function allowsNull(schema: unknown, root: JsonSchema): boolean {
  if (!isObject(schema)) return schema === true;
  if (typeof schema.$ref === "string") return allowsNull(resolveRef(root, schema.$ref), root);
  if (Array.isArray(schema.enum)) return schema.enum.includes(null);
  if ("const" in schema) return schema.const === null;
  if (schema.type === undefined) return true;
  const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
  return types.includes("null");
}

/**
 * Schema-aware variant of `stripNulls`. The provider dialect makes every
 * optional property nullable, so a model writes `null` for "absent"; those are
 * removed. A `null` the canonical schema itself allows (a gate command that
 * does not exist, `browser_qa: null`) carries meaning and is kept.
 */
export function pruneNulls(schema: unknown, value: unknown, root: JsonSchema): unknown {
  let node = schema;
  while (isObject(node) && typeof node.$ref === "string") node = resolveRef(root, node.$ref);
  const s = isObject(node) ? node : {};
  if (Array.isArray(value)) return value.map((item) => pruneNulls(s.items, item, root));
  if (isObject(value)) {
    const props = isObject(s.properties) ? s.properties : {};
    const out: Record<string, unknown> = {};
    for (const [key, sub] of Object.entries(value)) {
      if (sub === null) {
        if (key in props && allowsNull(props[key], root)) out[key] = null;
        continue;
      }
      out[key] = pruneNulls(props[key], sub, root);
    }
    return out;
  }
  return value;
}

export class SchemaRegistry {
  private readonly cache = new Map<string, JsonSchema>();

  constructor(private readonly dir: string) {}

  names(): string[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".schema.json"))
      .map((f) => f.slice(0, -".schema.json".length))
      .sort();
  }

  get(name: string): JsonSchema {
    let schema = this.cache.get(name);
    if (!schema) {
      const file = join(this.dir, `${name}.schema.json`);
      schema = JSON.parse(readFileSync(file, "utf8")) as JsonSchema;
      assertSupported(schema, name);
      this.cache.set(name, schema);
    }
    return schema;
  }

  issues(name: string, value: unknown): SchemaIssue[] {
    return validateAgainst(this.get(name), value);
  }

  /** Throws SchemaValidationError; returns the value typed for convenience. */
  assert<T>(name: string, value: unknown): T {
    const issues = this.issues(name, value);
    if (issues.length > 0) throw new SchemaValidationError(name, issues);
    return value as T;
  }

  /** Drops the `null`s a structured-output reply uses for "absent"; see `pruneNulls`. */
  prune(name: string, value: unknown): unknown {
    const schema = this.get(name);
    return pruneNulls(schema, value, schema);
  }

  /** @param omit property names the model must not be asked for (engine-filled metadata). */
  providerSchema(name: string, omit: string[] = []): JsonSchema {
    const schema = this.get(name);
    return toProvider(schema, schema, new Set(omit));
  }
}
