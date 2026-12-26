// Reads the token usage Antigravity appended to one session database for the current prompt.
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { PromptTokenUsage } from "./acp/prompt-usage.ts";

const SESSION_ID = /^[\w-]+$/u;
const MAX_ROWS = 1_000;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 256 * 1024 * 1024;

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

interface Snapshot {
  root: string;
  identity?: { dev: number | bigint; ino: number | bigint };
  steps: number;
  generations: number;
}

interface Usage {
  key: string;
  uncached: number;
  cached: number;
  cacheCreation: number;
  output: number;
  hasCached: boolean;
}

function protobufFields(bytes: Uint8Array): Fields {
  const result: Fields = new Map();
  let offset = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) throw new Error("Invalid Antigravity protobuf varint");
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid Antigravity protobuf tag");
    const field = Math.floor(tag / 8), wire = tag % 8;
    if (!field) throw new Error("Invalid Antigravity protobuf field");
    let value: FieldValue;
    if (wire === 0) value = varint();
    else if (wire === 1 || wire === 5) {
      const length = wire === 1 ? 8 : 4;
      if (offset + length > bytes.length) throw new Error("Truncated Antigravity protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else if (wire === 2) {
      const length = varint();
      if (typeof length !== "number" || offset + length > bytes.length) throw new Error("Truncated Antigravity protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error("Unsupported Antigravity protobuf wire type");
    }
    const values = result.get(field) ?? [];
    values.push(value);
    result.set(field, values);
  }
  return result;
}

const bytesAt = (value: Fields, key: number): Uint8Array | undefined => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const numberAt = (value: Fields, key: number): number | undefined => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" && Number.isFinite(entry) && entry >= 0
    ? entry
    : typeof entry === "bigint" && entry <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(entry) : undefined;
};
const textAt = (value: Fields, key: number): string | undefined => {
  const bytes = bytesAt(value, key);
  if (bytes === undefined) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim() || undefined;
  } catch {
    return undefined;
  }
};

function usageFromFields(fields: Fields, key: string): Usage | null {
  const uncached = numberAt(fields, 2) ?? 0;
  const cached = numberAt(fields, 5);
  const cacheCreation = numberAt(fields, 4) ?? 0;
  const output = Math.max(numberAt(fields, 3) ?? 0, (numberAt(fields, 9) ?? 0) + (numberAt(fields, 10) ?? 0));
  if (uncached + (cached ?? 0) + cacheCreation + output === 0) return null;
  const ids = [11, 12, 7].flatMap((field) => {
    const value = textAt(fields, field);
    return value ? [value] : [];
  });
  return {
    key: ids[0] ?? key,
    uncached,
    cached: cached ?? 0,
    cacheCreation,
    output,
    hasCached: cached !== undefined,
  };
}

function usageFromMasked(masked: Uint8Array, kind: "step" | "gen", row: number): Usage[] {
  try {
    const fields = protobufFields(masked);
    const usages: Usage[] = [];
    const add = (bytes: Uint8Array | undefined, suffix: string) => {
      if (!bytes) return;
      try {
        const usage = usageFromFields(protobufFields(bytes), suffix);
        if (usage) usages.push(usage);
      } catch {
        // Ignore an undecodable usage entry; it must not block the turn.
      }
    };
    if (kind === "step") {
      // Steps carry metadata at the root: field 9 primary, field 28 retries -> field 2 usage.
      add(bytesAt(fields, 9), `step:${row}`);
      for (const [index, retry] of (fields.get(28) ?? []).entries()) {
        if (retry instanceof Uint8Array) {
          try {
            add(bytesAt(protobufFields(retry), 2), `step:${row}:retry:${index}`);
          } catch {}
        }
      }
      return usages;
    }
    const primary = bytesAt(fields, 1);
    const data = primary ? protobufFields(primary) : undefined;
    if (!data) return [];
    // gen_metadata wraps generation data at field 1: field 4 primary, field 17 retries -> field 2 usage.
    add(bytesAt(data, 4), `gen:${row}`);
    for (const [index, retry] of (data.get(17) ?? []).entries()) {
      if (retry instanceof Uint8Array) {
        try {
          add(bytesAt(protobufFields(retry), 2), `gen:${row}:retry:${index}`);
        } catch {}
      }
    }
    return usages;
  } catch {
    return [];
  }
}

async function profileRoot(profileDirectory: string): Promise<string | undefined> {
  try {
    const root = await realpath(profileDirectory);
    return (await lstat(root)).isDirectory() ? root : undefined;
  } catch {
    return undefined;
  }
}

async function managedPath(root: string, segments: readonly string[], kind: "file" | "directory"): Promise<string | undefined> {
  let current = root;
  let info;
  for (const [index, segment] of segments.entries()) {
    if (!segment || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) return undefined;
    current = join(current, segment);
    info = await lstat(current).catch(() => undefined);
    if (!info || info.isSymbolicLink() || (kind === "file" && index === segments.length - 1 ? !info.isFile() : !info.isDirectory())) return undefined;
  }
  return info && (await realpath(current).catch(() => undefined)) === current ? current : undefined;
}

async function databaseFile(root: string, sessionId: string): Promise<{ path: string; size: number; dev: number | bigint; ino: number | bigint } | undefined> {
  const path = await managedPath(root, ["antigravity-acp", "conversations", `${sessionId}.db`], "file");
  if (!path) return undefined;
  const info = await lstat(path).catch(() => undefined);
  return info?.isFile() ? { path, size: info.size, dev: info.dev, ino: info.ino } : undefined;
}

function tableHighWater(database: DatabaseSync, table: string): number {
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!exists) return 0;
  const row = database.prepare(`SELECT coalesce(max(rowid), 0) AS high FROM ${table}`).get() as { high?: unknown } | undefined;
  return typeof row?.high === "number" && row.high >= 0 ? row.high : 0;
}

async function snapshot(root: string, sessionId: string): Promise<Snapshot | undefined> {
  const file = await databaseFile(root, sessionId);
  if (!file) return { root, steps: 0, generations: 0 };
  if (file.size > MAX_LOG_BYTES) return undefined;
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(file.path, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    return { root, identity: { dev: file.dev, ino: file.ino }, steps: tableHighWater(database, "steps"), generations: tableHighWater(database, "gen_metadata") };
  } catch {
    return undefined;
  } finally {
    database?.close();
  }
}

function newRows(path: string, table: "steps" | "gen_metadata", column: "metadata" | "data", after: number): Uint8Array[] {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
    if (!columns.some((entry) => entry.name === column)) return [];
    const rows = database.prepare(
      `SELECT length(${column}) AS bytes, CASE WHEN length(${column}) <= ? THEN ${column} END AS payload FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
    ).all(MAX_METADATA_BYTES, after, MAX_ROWS) as Array<{ bytes?: unknown; payload?: unknown }>;
    return rows.flatMap((row) => row.payload instanceof Uint8Array && (typeof row.bytes !== "number" || row.bytes <= MAX_METADATA_BYTES) ? [row.payload] : []);
  } catch {
    return [];
  } finally {
    database?.close();
  }
}

export type AntigravityPromptTokensCheck = (result: unknown) => Promise<(PromptTokenUsage & { contextTokens?: number }) | null>;

/**
 * Called before session/prompt. Only rows committed after this snapshot are summed; malformed,
 * linked, oversized or missing session databases produce null rather than failing the turn.
 */
export async function watchAntigravityPromptTokens(profileDirectory: string, sessionId: string): Promise<AntigravityPromptTokensCheck> {
  const none: AntigravityPromptTokensCheck = async () => null;
  if (!SESSION_ID.test(sessionId)) return none;
  const root = await profileRoot(profileDirectory);
  if (!root) return none;
  const before = await snapshot(root, sessionId);
  if (!before) return none;
  return async () => {
    try {
      const file = await databaseFile(root, sessionId);
      if (!file || file.size > MAX_LOG_BYTES) return null;
      if (before.identity && (before.identity.dev !== file.dev || before.identity.ino !== file.ino)) return null;
      const stepRows = newRows(file.path, "steps", "metadata", before.steps);
      const generationRows = newRows(file.path, "gen_metadata", "data", before.generations);
      const usages: Usage[] = [];
      const owners = new Map<string, number>();
      const append = (usage: Usage) => {
        const index = owners.get(usage.key);
        if (index === undefined) {
          owners.set(usage.key, usages.length);
          usages.push(usage);
          return;
        }
        const previous = usages[index]!;
        usages[index] = {
          ...previous,
          uncached: Math.max(previous.uncached, usage.uncached),
          cached: Math.max(previous.cached, usage.cached),
          cacheCreation: Math.max(previous.cacheCreation, usage.cacheCreation),
          output: Math.max(previous.output, usage.output),
          hasCached: previous.hasCached || usage.hasCached,
        };
      };
      for (const [row, payload] of stepRows.entries()) {
        try {
          for (const usage of usageFromMasked(payload, "step", row)) append(usage);
        } catch {}
      }
      for (const [row, payload] of generationRows.entries()) {
        try {
          for (const usage of usageFromMasked(payload, "gen", row)) append(usage);
        } catch {}
      }
      if (!usages.length) return null;
      let input = 0, output = 0, cachedInput = 0, hasCached = false;
      for (const usage of usages) {
        input += usage.uncached + usage.cached + usage.cacheCreation;
        output += usage.output;
        if (usage.hasCached) {
          hasCached = true;
          cachedInput += usage.cached;
        }
      }
      if (input + output <= 0) return null;
      const last = usages.at(-1)!;
      const context = last.uncached + last.cached + last.cacheCreation + last.output;
      return {
        input,
        output,
        ...(hasCached ? { cachedInput } : {}),
        ...(context > 0 ? { contextTokens: context } : {}),
      };
    } catch {
      return null;
    }
  };
}
