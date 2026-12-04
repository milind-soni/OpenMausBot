import { readFileSync } from "node:fs";

import type { z } from "zod";

import { parseJson, schemaIssue, type JsonObject, type JsonValue } from "./schema.ts";

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function countValues(value: JsonValue): number {
  if (Array.isArray(value)) return 1 + value.reduce<number>((total, item) => total + countValues(item), 0);
  if (isJsonObject(value)) return 1 + Object.values(value).reduce<number>((total, item) => total + countValues(item), 0);
  return 1;
}

function configPath(path: readonly PropertyKey[]): (string | number)[] {
  return path.filter((part): part is string | number => typeof part === "string" || typeof part === "number");
}

function valueAtPath(document: JsonValue, path: readonly (string | number)[]): JsonValue | undefined {
  let current: JsonValue | undefined = document;
  for (const key of path) {
    if (typeof key === "number") {
      if (!Array.isArray(current) || key < 0 || key >= current.length) return undefined;
      current = current[key];
    } else {
      if (!isJsonObject(current) || !Object.hasOwn(current, key)) return undefined;
      current = current[key];
    }
  }
  return current;
}

function removeValueAt(document: JsonValue, path: readonly (string | number)[]): boolean {
  const parent = valueAtPath(document, path.slice(0, -1));
  const key = path.at(-1);
  if (typeof key === "number") {
    if (!Array.isArray(parent) || key < 0 || key >= parent.length) return false;
    parent.splice(key, 1);
    return true;
  }
  if (typeof key !== "string" || !isJsonObject(parent) || !Object.hasOwn(parent, key)) return false;
  return Reflect.deleteProperty(parent, key);
}

/** A required field reported missing is dropped with its parent; a value that is present is dropped alone. */
function removalPath(document: JsonValue, path: readonly (string | number)[]): (string | number)[] | null {
  if (path.length === 0) return null;
  // Security: "chrome" without a working cdpUrl would attach the bot to the person's local Chrome, so keep neither.
  if (path[0] === "browserProfiles" && typeof path[1] === "number" && path[2] === "cdpUrl") return path.slice(0, 2);
  if (valueAtPath(document, path) !== undefined) return [...path];
  const parent = path.slice(0, -1);
  return parent.length > 0 && valueAtPath(document, parent) !== undefined ? parent : null;
}

interface StoredConfigRead<T> {
  config: T;
  ignored: string[];
}

export function parseStoredConfigWith<T>(schema: z.ZodType<T>, value: JsonValue): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(schemaIssue(parsed.error, "Invalid stored configuration"));
  return parsed.data;
}

function recoverStoredConfig<T>(schema: z.ZodType<T>, value: JsonValue): StoredConfigRead<T> | null {
  if (!isJsonObject(value)) return null;
  const document: JsonValue = structuredClone(value);
  const ignored: string[] = [];
  const seen = new Set<string>();
  const arrayDrops = new Map<string, number>();
  // Every round removes at least one value, so the file's own size bounds the work.
  const maxRounds = countValues(document);
  for (let round = 0; round < maxRounds; round += 1) {
    const parsed = schema.safeParse(document);
    if (parsed.success) {
      for (const [field, count] of arrayDrops) ignored.push(`${field} (${count} invalid ${count === 1 ? "entry" : "entries"})`);
      return { config: parsed.data, ignored };
    }
    let removed = false;
    for (const issue of parsed.error.issues) {
      const paths = issue.code === "unrecognized_keys"
        ? issue.keys.map((key) => configPath([...issue.path, key]))
        : [configPath(issue.path)];
      for (const issuePath of paths) {
        const target = removalPath(document, issuePath);
        if (!target || !removeValueAt(document, target)) continue;
        if (typeof target.at(-1) === "number") {
          const field = target.slice(0, -1).map(String).join(".");
          arrayDrops.set(field, (arrayDrops.get(field) ?? 0) + 1);
        } else {
          // No message and no unknown key name: either can quote the file's text.
          const targetPath = target.map(String).join(".");
          const issueField = issuePath.map(String).join(".");
          const field = issue.code === "unrecognized_keys" ? configPath(issue.path).map(String).join(".") : targetPath;
          const note = issue.code === "unrecognized_keys" ? `${field} (unknown key)`
            : targetPath === issueField ? field : `${field} (needed for ${issueField})`;
          if (field && !seen.has(note)) {
            seen.add(note);
            ignored.push(note);
          }
        }
        removed = true;
        break;
      }
      if (removed) break;
    }
    if (!removed) return null;
  }
  return null;
}

let lastText: string | null = null;

/** A removed or replaced file is a new state: its next invalid value gets a warning even if it matches the last one. */
export function forgetRecoveredConfigWarning(): void {
  lastText = null;
}

function warnIgnored(file: string, text: string, ignored: readonly string[]): void {
  if (text === lastText) return;
  lastText = text;
  const shown = ignored.slice(0, 8);
  const rest = ignored.length - shown.length;
  console.warn(`config: ignoring invalid values in ${file} and using their defaults: ${shown.join("; ")}${rest > 0 ? `; and ${rest} more` : ""}`);
}

export function readStoredConfig<T>(schema: z.ZodType<T>, file: string): T {
  const text = readFileSync(file, "utf8");
  const value = parseJson(text);
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    lastText = null;
    return parsed.data;
  }
  const recovered = recoverStoredConfig(schema, value);
  if (recovered) {
    warnIgnored(file, text, recovered.ignored);
    return recovered.config;
  }
  throw new Error(schemaIssue(parsed.error, "Invalid stored configuration"));
}
