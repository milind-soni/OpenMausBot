// A provider's limits on one tool's parameters schema. Fitting keeps the schema the model reads under them; the server
// still validates every call against its own full schema.
import { SHORT_DESCRIPTIONS } from "./drivers/agents-media-short-descriptions.ts";

type Json = Record<string, unknown>;

export type ToolSchemaProfileId = "moonshot" | "gemini";

export interface ToolSchemaProfile {
  id: ToolSchemaProfileId;
  /** The provider as the person knows it, for log lines and the note a shortened tool carries. */
  provider: string;
  maxSchemaBytes: number;
  maxDepth: number;
  /** The engine inlines local `$ref`s before it sends, so the inlined form is what the provider measures. */
  measureInlined: boolean;
  /** A whole tool list's byte budget for a CLI that shows the model every MCP tool eagerly and silently drops the
   * largest ones once the turn's whole tool JSON passes a character budget. */
  maxListBytes?: number;
}

const PROFILES: Record<ToolSchemaProfileId, ToolSchemaProfile> = {
  // Moonshot refuses the whole request when one tool's `function.parameters`, as Go's encoding/json writes it, passes an
  // undocumented size (about 13.7 KB accepted, 15 KB refused): https://github.com/MoonshotAI/kimi-code/issues/4231,
  // https://github.com/morluto/rea/issues/3654. Depth 30 is walle's default (https://github.com/MoonshotAI/walle/blob/main/conf.go).
  // Kimi Code inlines every local $ref first (normalizeKimiToolSchema in MoonshotAI/kimi-code packages/kosong).
  moonshot: { id: "moonshot", provider: "Kimi", maxSchemaBytes: 12_000, maxDepth: 30, measureInlined: true },
  // The Antigravity and Gemini CLIs hand the model every MCP tool eagerly and drop the largest ones, largest first, once
  // the turn's whole tool JSON passes a character budget (about 64K, measured in milind-soni/OpenMausBot#7341): the
  // agents list alone is about 76K, so its largest tools go missing without any refusal. The budget leaves headroom under
  // it for the person's own MCP servers; the server still validates every call against its own full schema.
  gemini: { id: "gemini", provider: "Gemini", maxSchemaBytes: 2_000, maxDepth: 20, measureInlined: false, maxListBytes: 56_000 },
};

export const TOOL_SCHEMA_PROFILE_ENV = "OMB_TOOL_SCHEMA_PROFILE";

export function toolSchemaProfile(id: unknown): ToolSchemaProfile | undefined {
  return typeof id === "string" && Object.hasOwn(PROFILES, id) ? PROFILES[id as ToolSchemaProfileId] : undefined;
}

export function toolSchemaProfileFromEnv(env: Record<string, string | undefined> = process.env): ToolSchemaProfile | undefined {
  return toolSchemaProfile(env[TOOL_SCHEMA_PROFILE_ENV]);
}

function hostOf(url: string | undefined): string {
  try { return url ? new URL(url).hostname.toLowerCase() : ""; } catch { return ""; }
}

const MOONSHOT_HOST = /(?:^|\.)(?:moonshot\.ai|moonshot\.cn|kimi\.com|kimi\.ai)$/;
const OPENROUTER_HOST = /(?:^|\.)openrouter\.ai$/;

/** Kimi Code always reaches Moonshot. Any other engine does when its endpoint is Moonshot's own, or when OpenRouter may
 * route one of Moonshot's models to Moonshot's endpoint. */
export function toolSchemaProfileFor(target: { engine?: string; url?: string; model?: string }): ToolSchemaProfile | undefined {
  const host = hostOf(target.url);
  if (target.engine === "kimiAgent" || MOONSHOT_HOST.test(host)) return PROFILES.moonshot;
  if (target.engine === "antigravityAgent" || target.engine === "geminiAgent") return PROFILES.gemini;
  if (OPENROUTER_HOST.test(host) && /^moonshotai\//i.test(target.model ?? "")) return PROFILES.moonshot;
  return undefined;
}

function isObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The length Go's encoding/json gives: compact, with `<`, `>` and `&` written as six-byte escapes, as are U+2028/U+2029. */
export function schemaBytes(value: unknown): number {
  const text = JSON.stringify(value) ?? "";
  return Buffer.byteLength(text) + 5 * (text.match(/[<>&]/g)?.length ?? 0) + 3 * (text.match(/[\u2028\u2029]/g)?.length ?? 0);
}

const MAP_SLOTS = ["properties", "patternProperties", "dependencies", "dependentSchemas", "$defs", "definitions"] as const;
const NESTED_SLOTS = ["additionalProperties", "items", "additionalItems", "contains", "propertyNames", "contentSchema", "unevaluatedProperties", "unevaluatedItems"] as const;
const NESTED_LISTS = ["prefixItems", "items"] as const;
/** Alternatives describe the same value, so they sit at its depth. */
const ALTERNATIVE_LISTS = ["anyOf", "oneOf", "allOf"] as const;
const ALTERNATIVES = ["not", "if", "then", "else"] as const;

/** Every subschema with its depth: a property, item or definition is one deeper than its parent. */
function walk(node: unknown, depth: number, visit: (node: Json, depth: number) => void): void {
  if (!isObject(node)) return;
  visit(node, depth);
  for (const slot of MAP_SLOTS) if (isObject(node[slot])) for (const child of Object.values(node[slot])) walk(child, depth + 1, visit);
  for (const slot of NESTED_SLOTS) walk(node[slot], depth + 1, visit);
  for (const slot of NESTED_LISTS) if (Array.isArray(node[slot])) for (const item of node[slot]) walk(item, depth + 1, visit);
  for (const slot of ALTERNATIVE_LISTS) if (Array.isArray(node[slot])) for (const item of node[slot]) walk(item, depth, visit);
  for (const slot of ALTERNATIVES) walk(node[slot], depth, visit);
}

function schemaDepth(schema: Json): number {
  let deepest = 0;
  walk(schema, 0, (_node, depth) => { deepest = Math.max(deepest, depth); });
  return deepest;
}

function pointer(root: Json, ref: string): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    const part = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current) && /^(?:0|[1-9]\d*)$/.test(part)) current = current[Number(part)];
    else if (isObject(current) && Object.hasOwn(current, part)) current = current[part];
    else return undefined;
  }
  return current;
}

function dropUnusedDefinitions(schema: Json): void {
  const rest = JSON.stringify(Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$defs" && key !== "definitions")));
  for (const bucket of ["$defs", "definitions"]) if (!rest.includes(`"#/${bucket}/`)) delete schema[bucket];
}

const INLINE_NODE_BUDGET = 200_000;

/** Local refs inlined the way Kimi Code inlines them, siblings winning; a cyclic ref stays a ref beside the definitions
 * it needs. Undefined when inlining would build more than INLINE_NODE_BUDGET nodes. */
function inlineRefs(schema: Json): Json | undefined {
  let nodes = 0;
  const resolve = (node: unknown, stack: Set<string>): unknown => {
    if (++nodes > INLINE_NODE_BUDGET) throw new RangeError("inline budget");
    if (Array.isArray(node)) return node.map((item) => resolve(item, stack));
    if (!isObject(node)) return node;
    const ref = node.$ref;
    const target = typeof ref === "string" && !stack.has(ref) ? pointer(schema, ref) : undefined;
    if (typeof ref === "string" && target !== undefined) {
      stack.add(ref);
      const resolved = resolve(target, stack);
      stack.delete(ref);
      if (!isObject(resolved)) return resolved;
      const merged: Json = { ...resolved };
      for (const [key, value] of Object.entries(node)) if (key !== "$ref") merged[key] = resolve(value, stack);
      return merged;
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, resolve(value, stack)]));
  };
  try {
    const inlined = resolve(schema, new Set()) as Json;
    dropUnusedDefinitions(inlined);
    return inlined;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function fits(schema: Json, profile: ToolSchemaProfile): boolean {
  return schemaBytes(schema) <= profile.maxSchemaBytes && schemaDepth(schema) <= profile.maxDepth;
}

/** Words for people and tooling: none of them constrains a value. */
const ANNOTATIONS = new Set(["examples", "example", "$comment", "title", "deprecated", "readOnly", "writeOnly", "$schema", "$id"]);

function stripAnnotations(schema: Json): void {
  walk(schema, 0, (node) => {
    for (const key of Object.keys(node)) if (ANNOTATIONS.has(key) || key.startsWith("x-")) delete node[key];
  });
}

function shortened(text: unknown, chars: number): string | undefined {
  if (typeof text !== "string" || !text.trim() || chars <= 0) return undefined;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= chars ? flat : `${flat.slice(0, chars - 1).replace(/\s+\S*$/, "")}…`;
}

function shortenDescriptions(schema: Json, fromDepth: number, chars: number): void {
  walk(schema, 0, (node, depth) => {
    if (depth < fromDepth) return;
    const description = shortened(node.description, chars);
    if (description) node.description = description;
    else delete node.description;
  });
}

const JSON_TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"];

function valueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value === "object" ? "object" : typeof value;
}

function hasReferencedType(node: Json, root: Json): boolean {
  const seen = new Set<Json>();
  let current = node;
  while (typeof current.$ref === "string" && !seen.has(current)) {
    seen.add(current);
    const target = pointer(root, current.$ref);
    if (!isObject(target)) return false;
    if ("type" in target) return true;
    current = target;
  }
  return false;
}

/** Kimi Code 2.7.2 tries to infer a single type from each untyped enum, even for a nullable field. */
function withTypedMixedEnums(schema: Json): Json {
  const copy = structuredClone(schema);
  let changed = false;
  walk(copy, 0, (node) => {
    if ("type" in node || !Array.isArray(node.enum) || hasReferencedType(node, copy)) return;
    const types = new Set(node.enum.map(valueType));
    if (types.has("number")) types.delete("integer");
    if (types.size < 2) return;
    node.type = [...types];
    changed = true;
  });
  return changed ? copy : schema;
}

function typesOf(node: Json, root: Json, hops = 0, visits?: TypeVisits): string[] {
  if (hops > 16) return [];
  if (visits?.spent) return [];
  if (visits) {
    if (visits.left <= 0) {
      visits.spent = true;
      return [];
    }
    visits.left -= 1;
  }
  if (typeof node.type === "string") return [node.type];
  if (Array.isArray(node.type)) return node.type.filter((type): type is string => typeof type === "string");
  const target = typeof node.$ref === "string" ? pointer(root, node.$ref) : undefined;
  if (isObject(target)) return typesOf(target, root, hops + 1, visits);
  const branches = ALTERNATIVE_LISTS.flatMap((slot) => Array.isArray(node[slot]) ? node[slot].filter(isObject) : []);
  if (branches.length) {
    const found = new Set<string>();
    for (const branch of branches) {
      if (visits?.spent) break;
      for (const type of typesOf(branch, root, hops + 1, visits)) found.add(type);
    }
    return [...found];
  }
  if (Array.isArray(node.enum) && node.enum.length) return [...new Set(node.enum.map(valueType))];
  if ("const" in node) return [valueType(node.const)];
  if (isObject(node.properties) || "additionalProperties" in node || Array.isArray(node.required)) return ["object"];
  if ("items" in node || "prefixItems" in node) return ["array"];
  return [];
}

const ITEM_HOPS = 8;
/** A hop limit is only a depth. Shared `anyOf` `$ref`s multiply visits, so past this many the item type is a string. */
const ITEM_TYPE_VISITS = 4_096;

type TypeVisits = { left: number; spent: boolean };

function includesArray(type: unknown): boolean {
  return type === "array" || (Array.isArray(type) && type.includes("array"));
}

/** The `items` Gemini's GenerateContentRequest requires on every array (Antigravity CLI 1.5.x). The item's type only,
 * and `items` again when that type is array. A tuple, a boolean, or a missing, cyclic, unresolvable, or over-visited item schema is a string. */
export function itemsOf(node: Json, root: Json): Json {
  return projectedItems(node, root, new Set(), 0, { left: ITEM_TYPE_VISITS, spent: false });
}

function projectedItems(node: Json, root: Json, seen: Set<string>, hops: number, visits: TypeVisits): Json {
  if (hops > ITEM_HOPS || visits.spent) return { type: "string" };
  const items = schemaItems(node, root, seen, hops);
  if (!isObject(items)) return { type: "string" };
  const types = [...new Set(typesOf(items, root, 0, visits).filter((type) => JSON_TYPES.includes(type)))];
  if (visits.spent || types.length !== 1) return { type: "string" };
  const type = types[0]!;
  return type === "array" ? { type, items: projectedItems(items, root, seen, hops + 1, visits) } : { type };
}

function schemaItems(node: Json, root: Json, seen: Set<string>, hops: number): unknown {
  if ("items" in node) return node.items;
  const ref = node.$ref;
  if (typeof ref !== "string" || seen.has(ref) || hops > ITEM_HOPS) return undefined;
  const target = pointer(root, ref);
  if (!isObject(target)) return undefined;
  seen.add(ref);
  return schemaItems(target, root, seen, hops + 1);
}

/** Gemini rejects any array schema without `items`, which many connected tools leave out. */
function withArrayItems(schema: Json): Json {
  const copy = structuredClone(schema);
  let changed = false;
  walk(copy, 0, (node) => {
    if ("items" in node || !includesArray(node.type)) return;
    node.items = itemsOf(node, copy);
    changed = true;
  });
  return changed ? copy : schema;
}

/** A subschema's type and nothing inside it, valid where Moonshot wants every subschema typed; a free-form object names
 * additionalProperties because a bare `{"type":"object"}` reads there as recursion without end. An array names `items`
 * because Gemini rejects an array without one. */
function placeholder(node: Json, root: Json): Json {
  const types = typesOf(node, root).filter((type) => JSON_TYPES.includes(type));
  const unique = [...new Set(types.map((type) => (type === "integer" && types.includes("number") ? "number" : type)))];
  const declared = unique.length === 1 ? unique[0]! : unique.length ? unique : JSON_TYPES;
  const withItems = (result: Json): Json => includesArray(declared) ? { ...result, items: itemsOf(node, root) } : result;
  if (declared === "object") return { type: declared, additionalProperties: true };
  if (typeof declared === "string") {
    const choices = Array.isArray(node.enum) ? node.enum : "const" in node ? [node.const] : undefined;
    const sameType = (value: unknown) => valueType(value) === declared || (declared === "number" && valueType(value) === "integer");
    const keep = declared !== "array" && choices && choices.length <= 64 && choices.every(sameType) && schemaBytes(choices) <= 1_024;
    return withItems(keep ? { type: declared, enum: choices } : { type: declared });
  }
  return withItems({ type: declared });
}

/** Each subschema at `depth` becomes its placeholder; its parent keeps every field name and `required`. */
function collapseAt(schema: Json, depth: number): void {
  walk(schema, 0, (node, at) => {
    if (at !== depth - 1) return;
    for (const slot of MAP_SLOTS) {
      const map = node[slot];
      if (isObject(map)) for (const [key, child] of Object.entries(map)) if (isObject(child)) map[key] = placeholder(child, schema);
    }
    for (const slot of NESTED_SLOTS) if (isObject(node[slot])) node[slot] = placeholder(node[slot], schema);
    for (const slot of NESTED_LISTS) {
      const list = node[slot];
      if (Array.isArray(list)) list.forEach((item, index) => { if (isObject(item)) list[index] = placeholder(item, schema); });
    }
  });
  dropUnusedDefinitions(schema);
}

function topLevelOnly(schema: Json, descriptionChars: number): Json {
  const declared = isObject(schema.properties) ? schema.properties : {};
  const properties: Json = {};
  for (const [key, child] of Object.entries(declared)) {
    const flat = placeholder(isObject(child) ? child : {}, schema);
    const description = isObject(child) ? shortened(child.description, descriptionChars) : undefined;
    properties[key] = description ? { ...flat, description } : flat;
  }
  const required = Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === "string" && Object.hasOwn(properties, key)) : [];
  return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: true };
}

/** kept: every field, constraint and annotation kept. trimmed: every field and constraint kept, fewer words. loosened: fields deeper in are
 * left to the tool's description. minimal: only the top-level fields. dropped: not even those fit. */
export type SchemaFit =
  | { outcome: "kept"; schema: Json; bytes: number }
  | { outcome: "trimmed" | "loosened" | "minimal"; schema: Json; bytes: number; from: number }
  | { outcome: "dropped"; bytes: number; from: number };

/** Gemini rejects a function declaration whose `enum` holds anything but strings (pingdotgg/t3code@167c6ee632,
 * apps/server/src/mcp/advertisedJsonSchema.ts:24-26, MIT License, Copyright (c) 2026 T3 Tools Inc.; full text in
 * third_party/t3-code/LICENSE). Such an enum is left out: the field keeps its type, and the handler still checks the value. */
function dropNonStringEnums(schema: Json): void {
  walk(schema, 0, (node) => {
    if (Array.isArray(node.enum) && node.enum.some((value) => typeof value !== "string")) delete node.enum;
  });
}

/** The Gemini Schema subset the Antigravity and Gemini CLIs convert: an `x-*` extension such as
 * `x-google-enum-descriptions`, or a local `$ref` it cannot resolve, makes the engine drop the whole tool from its call
 * registry with no refusal, the way an oversized schema does: the model still reads the tool's definition, but every
 * call fails as an unknown tool. Cleaning the schema before it is fitted keeps those tools registered; keywords the
 * engine accepts pass through untouched. A schema whose refs do not all inline (a cycle, a ref that resolves to
 * nothing) keeps its refs as they were rather than half-inline them. */
function geminiSafeSchema(schema: Json): Json {
  const clean = structuredClone(schema);
  stripAnnotations(clean);
  dropNonStringEnums(clean);
  const inlined = inlineRefs(clean);
  return inlined && !JSON.stringify(inlined).includes('"$ref"') ? inlined : clean;
}

/** Least loss first, stopping at the first form that fits. `keep`: the tool is still listed when no form fits, at its
 * top-level fields, because a list without it cannot do its job (an entry tool, or a bot's only way to a secret). */
export function fitToolSchema(schema: Json, profile: ToolSchemaProfile, options: { keep?: boolean } = {}): SchemaFit {
  const typed = profile.id === "moonshot" ? withTypedMixedEnums(schema) : profile.id === "gemini" ? withArrayItems(geminiSafeSchema(schema)) : schema;
  const measured = profile.measureInlined ? inlineRefs(typed) : typed;
  const from = schemaBytes(measured ?? typed);
  if (measured && fits(measured, profile)) return { outcome: "kept", schema: typed, bytes: from };
  const fitted = (outcome: "trimmed" | "loosened" | "minimal", form: Json): SchemaFit => ({ outcome, schema: form, bytes: schemaBytes(form), from });

  const working = structuredClone(measured ?? typed);
  if (measured) {
    stripAnnotations(working);
    if (fits(working, profile)) return fitted("trimmed", working);
    for (let depth = schemaDepth(working); depth >= 2; depth -= 1) {
      shortenDescriptions(working, depth, 0);
      if (fits(working, profile)) return fitted("trimmed", working);
    }
    shortenDescriptions(working, 0, 300);
    if (fits(working, profile)) return fitted("trimmed", working);
    for (let depth = schemaDepth(working); depth >= 2; depth -= 1) {
      collapseAt(working, depth);
      if (fits(working, profile)) return fitted("loosened", working);
    }
  }
  for (const chars of [120, 0]) {
    const top = topLevelOnly(working, chars);
    if (fits(top, profile)) return fitted("minimal", top);
  }
  const top = topLevelOnly(working, 0);
  // A profile with a hard per-tool limit refuses the whole request over it, so a kept tool still has to fit; a soft
  // list budget can carry it and decide per list.
  const kept = options.keep === true && (profile.maxListBytes !== undefined || fits(top, profile));
  return kept ? { outcome: "minimal", schema: top, bytes: schemaBytes(top), from } : { outcome: "dropped", bytes: schemaBytes(top), from };
}

/** A whole tool list fitted under `profile.maxListBytes`, undefined when the profile sets no budget. Least loss first,
 * applied to every tool's schema until the list fits: fewer words deep in, then fewer words, then deep fields collapsed
 * into typed placeholders, then only the top-level fields. Every tool keeps its name and its `required` fields, and its
 * own description unless the list is still over with every schema at its smallest: then a tool that declares a short
 * form (SHORT_DESCRIPTIONS, only the app's own media tools) uses it, one at a time, until the list fits; still over,
 * the top-level `additionalProperties: true` each minimal schema spells out is left out, one tool at a time. The server
 * still validates every call against the tool's own full schema. */
export function fitToolListForBudget<Tool extends { name: string; inputSchema?: unknown }>(
  tools: readonly Tool[],
  profile: ToolSchemaProfile | undefined,
  log?: (line: string) => void,
): Tool[] {
  if (!profile?.maxListBytes) return [...tools];
  const list = [...tools];
  const schemaOf = (tool: Tool) => isObject(tool.inputSchema) ? (structuredClone(tool.inputSchema) as Json) : undefined;
  const schemas = new Map(list.map((tool) => [tool, schemaOf(tool)]));
  const words = new Map<Tool, string>();
  const bytesOf = (item: { name: string; inputSchema?: unknown }) =>
    Buffer.byteLength(JSON.stringify({ ...item, ...(words.has(item as Tool) && { description: words.get(item as Tool) }), inputSchema: schemas.get(item as Tool) ?? item.inputSchema }) ?? "");
  // Each tool's size is measured again only when its own schema changes, so a long list is not re-measured per step.
  const sizes = new Map(list.map((tool) => [tool, bytesOf(tool)]));
  const arrayFramingBytes = 2 + Math.max(0, list.length - 1);
  let total = arrayFramingBytes + [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
  const from = total;
  if (from <= profile.maxListBytes) return list;
  const budget: number = profile.maxListBytes;
  const shrink = (tool: Tool, schema: Json, step: (schema: Json) => void) => {
    step(schema);
    const bytes = bytesOf(tool);
    total += bytes - sizes.get(tool)!;
    sizes.set(tool, bytes);
    return total <= budget;
  };
  const steps: ReadonlyArray<(schema: Json) => void> = [
    (schema) => { for (let depth = schemaDepth(schema); depth >= 3; depth -= 1) shortenDescriptions(schema, depth, 0); },
    (schema) => shortenDescriptions(schema, 0, 300),
    (schema) => { for (let depth = schemaDepth(schema); depth >= 2; depth -= 1) collapseAt(schema, depth); },
    (schema) => shortenDescriptions(schema, 0, 120),
    (schema) => replace(schema, topLevelOnly(schema, 120)),
    (schema) => replace(schema, topLevelOnly(schema, 0)),
  ];
  outer: for (const step of steps) {
    for (const tool of list) {
      const schema = schemas.get(tool);
      if (schema && shrink(tool, schema, step)) break outer;
    }
  }
  for (const tool of total > budget ? list : []) {
    const short = SHORT_DESCRIPTIONS.get(tool.name);
    if (!short || (tool as { description?: unknown }).description !== short.full) continue;
    words.set(tool, short.short);
    const bytes = bytesOf(tool);
    total += bytes - sizes.get(tool)!;
    sizes.set(tool, bytes);
    if (total <= budget) break;
  }
  // Last: every schema is at its smallest, so each lists all its top-level fields, and a top-level
  // `additionalProperties: true` says only what JSON Schema assumes anyway. Never `false`, never a nested one.
  for (const tool of total > budget ? list : []) {
    const schema = schemas.get(tool);
    if (!schema || schema.additionalProperties !== true) continue;
    delete schema.additionalProperties;
    const bytes = bytesOf(tool);
    total += bytes - sizes.get(tool)!;
    sizes.set(tool, bytes);
    if (total <= budget) break;
  }
  const fitted = list.map((tool) => {
    const schema = schemas.get(tool);
    return { ...tool, ...(words.has(tool) && { description: words.get(tool) }), ...(schema && { inputSchema: schema }) };
  });
  const trimmed = list.filter((tool) => JSON.stringify(schemas.get(tool)) !== JSON.stringify(schemaOf(tool))).map((tool) => tool.name);
  log?.(
    `fitted the tool list to ${profile.provider}'s list budget (${from} → ${total} bytes)` +
      (trimmed.length > 0 ? `; trimmed schemas: ${trimmed.join(", ")}` : ""),
  );
  return fitted;

  function replace(schema: Json, top: Json): void {
    for (const key of Object.keys(schema)) delete schema[key];
    Object.assign(schema, top);
  }
}
