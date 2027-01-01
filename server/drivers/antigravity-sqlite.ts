// Shared SQLite path proof, read-only database opener, and minimal protobuf decoder for Antigravity conversation stores.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/acp/AntigravityProfilePaths.ts (symlink-free
//     path proof below the canonical profile root);
//   - apps/server/src/provider/Drivers/antigravityUsageReader.ts:14-101,
//     316-339 (minimal protobuf wire decoder, timestamp helper, and read-only
//     SQLite snapshot opener).
import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ANTIGRAVITY_APP_DATA_DIR } from "./antigravity-profile-paths.ts";

export const ANTIGRAVITY_NATIVE_SESSION_ID = /^[\w-]+$/;
export const ANTIGRAVITY_CONVERSATION_SEGMENTS = [ANTIGRAVITY_APP_DATA_DIR, "conversations"] as const;
// A conversation log or single step/metadata blob past these sizes is skipped so turns stay bounded.
export const ANTIGRAVITY_MAX_LOG_BYTES = 256 * 1024 * 1024;
export const ANTIGRAVITY_MAX_STEP_BYTES = 1024 * 1024;

export interface AntigravityManagedEntry {
  readonly path: string;
  readonly info: BigIntStats;
}

export type AntigravityManagedProbe =
  | { readonly kind: "file"; readonly entry: AntigravityManagedEntry }
  | { readonly kind: "missing" }
  | { readonly kind: "unsafe" };

export interface AntigravityConversationDb {
  readonly root: string;
  readonly segments: readonly string[];
  readonly file: AntigravityManagedEntry | undefined;
}

export type AntigravityTableName = "steps" | "gen_metadata";
export type ProtoFieldValue = number | bigint | Uint8Array;
export type ProtoFields = Map<number, ProtoFieldValue[]>;

const ALLOWED_TABLES: ReadonlySet<AntigravityTableName> = new Set(["steps", "gen_metadata"]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function antigravityProfileRoot(profileDirectory: string): Promise<string | undefined> {
  return realpath(profileDirectory).catch(() => undefined);
}

/**
 * Proves a native runtime entry is at its literal path below the canonical profile: every component exists with the
 * expected type and none is a link. A link could point at another session's database under the same profile.
 */
export async function antigravityManagedPath(
  profileRoot: string,
  segments: readonly string[],
  kind: "file" | "directory",
): Promise<AntigravityManagedEntry | undefined> {
  let current = profileRoot;
  let info: BigIntStats | undefined;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    // Windows NTFS 64-bit file IDs exceed Number.MAX_SAFE_INTEGER; bigint preserves exact dev/ino equality.
    info = await lstat(current, { bigint: true }).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (info === undefined || info.isSymbolicLink() || (expectFile ? !info.isFile() : !info.isDirectory())) {
      return undefined;
    }
  }
  if (info === undefined) return undefined;
  return (await realpath(current).catch(() => undefined)) === current ? { path: current, info } : undefined;
}

/** True when the database is the same inode as before the prompt, or did not exist yet when the prompt started. */
export function sameAntigravityFile(
  before: Pick<BigIntStats, "dev" | "ino"> | undefined,
  after: Pick<BigIntStats, "dev" | "ino">,
): boolean {
  return before === undefined || (before.dev === after.dev && before.ino === after.ino);
}

/**
 * Walks `segments` below canonical `profileRoot`, distinguishing a confirmed missing path (`ENOENT` under verified
 * symlink-free directories) from an unsafe path (symlink, wrong entry type, or realpath mismatch).
 */
export async function probeAntigravityManagedFile(
  profileRoot: string,
  segments: readonly string[],
): Promise<AntigravityManagedProbe> {
  if (segments.length === 0) return { kind: "unsafe" };
  let current = profileRoot;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const isLast = index === segments.length - 1;
    let info: BigIntStats;
    try {
      info = await lstat(current, { bigint: true });
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "missing" } : { kind: "unsafe" };
    }
    if (info.isSymbolicLink() || (isLast ? !info.isFile() : !info.isDirectory())) return { kind: "unsafe" };
    if (isLast) {
      return (await realpath(current).catch(() => undefined)) === current
        ? { kind: "file", entry: { path: current, info } }
        : { kind: "unsafe" };
    }
  }
  return { kind: "unsafe" };
}

/**
 * Resolves a session's unlinked SQLite conversation database below `profileDirectory`. Returns `file: undefined` when
 * the database (or its conversation directory) does not exist yet, and `undefined` if any component is a link or wrong type.
 */
export async function locateAntigravityConversationDb(
  profileDirectory: string,
  sessionId: string,
): Promise<AntigravityConversationDb | undefined> {
  if (!ANTIGRAVITY_NATIVE_SESSION_ID.test(sessionId)) return undefined;
  const root = await antigravityProfileRoot(profileDirectory);
  if (root === undefined) return undefined;
  const segments = [...ANTIGRAVITY_CONVERSATION_SEGMENTS, `${sessionId}.db`];
  const probed = await probeAntigravityManagedFile(root, segments);
  if (probed.kind === "unsafe") return undefined;
  return { root, segments, file: probed.kind === "file" ? probed.entry : undefined };
}

/**
 * Opens an Antigravity SQLite database read-only with WAL visibility (never `immutable=1`, which ignores live `-wal`
 * frames). When `snapshot` is set, wraps `read` in a deferred read transaction so multi-table queries see one snapshot.
 */
export function openAntigravityDbReadOnly<A>(
  file: string,
  read: (db: DatabaseSync) => A,
  options?: { readonly snapshot?: boolean },
): A {
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  let begun = false;
  try {
    db.exec("PRAGMA busy_timeout = 100");
    if (options?.snapshot) {
      db.exec("BEGIN");
      begun = true;
    }
    return read(db);
  } finally {
    if (begun) {
      try {
        db.exec("ROLLBACK");
      } catch {}
    }
    try {
      db.close();
    } catch {}
  }
}

export function antigravityTableColumns(db: DatabaseSync, table: AntigravityTableName): Set<string> {
  if (!ALLOWED_TABLES.has(table)) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  const columns = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") columns.add(row.name);
  }
  return columns;
}

/** Highest `rowid` in `table`, or `-1` when empty so `rowid > -1` includes an initial `idx = 0` row. */
export function antigravityMaxRowId(db: DatabaseSync, table: AntigravityTableName): number {
  if (!ALLOWED_TABLES.has(table)) return -1;
  const row = db.prepare(`SELECT max(rowid) AS max_id FROM ${table}`).get() as { max_id?: unknown } | undefined;
  return typeof row?.max_id === "number" ? row.max_id : -1;
}

export function decodeProtoFields(bytes: Uint8Array, wanted?: ReadonlySet<number>): ProtoFields {
  let offset = 0;
  const result: ProtoFields = new Map();
  const varint = (): number | bigint => {
    const first = bytes[offset++];
    if (first === undefined) throw new Error("Invalid Antigravity protobuf varint");
    if (first < 128) return first;
    let value = BigInt(first & 127);
    for (let shift = 7n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: ProtoFieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      if (wire !== 2 || (wanted !== undefined && !wanted.has(number))) {
        offset += length;
        continue;
      }
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    if (wanted !== undefined && !wanted.has(number)) continue;
    const entries = result.get(number);
    if (entries === undefined) result.set(number, [value]);
    else entries.push(value);
  }
  return result;
}

export function protoNumber(fields: ProtoFields, key: number): number {
  const entry = fields.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
}

export function protoBytes(fields: ProtoFields, key: number): Uint8Array | undefined {
  const entry = fields.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
}

export function protoNested(fields: ProtoFields, key: number, wanted?: ReadonlySet<number>): ProtoFields {
  const bytes = protoBytes(fields, key);
  return bytes === undefined ? new Map() : decodeProtoFields(bytes, wanted);
}

/** Decodes a UTF-8 protobuf string field, returning empty string for corrupt UTF-8 instead of throwing. */
export function protoText(fields: ProtoFields, key: number): string {
  const bytes = protoBytes(fields, key);
  if (bytes === undefined) return "";
  try {
    return utf8Decoder.decode(bytes).trim();
  } catch {
    return "";
  }
}

export function protoTimestampMs(fields: ProtoFields): number | null {
  const seconds = protoNumber(fields, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(protoNumber(fields, 2) / 1_000_000) : null;
}
