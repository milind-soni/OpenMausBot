// Shared OpenCode SQLite/storage helpers used only by OpenCode (V1) and OpenCode 2 (V2).
// Discovery follows Orca's multi-database rules (`opencode.db`, channel DBs `opencode-*.db`, `$OPENCODE_DB`)
// and Magpie's V1->V2 migration marker (`kv['migration.v1-v2']`).
import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  asRecord,
  formatProviderModel,
  LruCache,
  parseJsonObject,
  regularDirExists,
  regularFileExists,
  sqliteNonEmptyWalStamp,
  stringField,
  type JsonRow,
} from "../../io.ts";
import type { AgentSessionTool } from "../../types.ts";
import { buildToolActivity, extractStandardContentText } from "../provider-helpers.ts";

export const OPENCODE_DB_NAME = "opencode.db";
export const OPENCODE_DB_FILE_RE = /^opencode(?:-[A-Za-z0-9_.-]+)?\.db$/i;
/** Beta-only V2 databases; current OpenCode 2 releases share `opencode.db` with V1. */
export const OPENCODE_V2_ONLY_DB_RE = /^opencode-(?:next|local)\.db$/i;
export const OPENCODE_SEARCH_MAX_BYTES = 16 * 1024 * 1024;
/** Caps individual message/part JSON rows read during preview probes so one huge blob never stalls listing. */
export const OPENCODE_PREVIEW_MAX_ROW_BYTES = 2 * 1024 * 1024;
const SESSION_PART_BATCH = 500;

function hasOpenCodeStoreInDir(dir: string): boolean {
  if (regularFileExists(join(dir, OPENCODE_DB_NAME))) return true;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isSymbolicLink() && entry.isFile() && OPENCODE_DB_FILE_RE.test(entry.name)) return true;
    }
  } catch {
    return false;
  }
  return regularDirExists(join(dir, "storage", "session"));
}

/** Resolves OpenCode's XDG-first data directory (or explicit `OPENCODE_DB`), falling back to OS app-data locations. */
export function openCodeDataHome(env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  const primary = join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "opencode");
  const explicitDb = env.OPENCODE_DB?.trim();
  if (explicitDb && explicitDb !== ":memory:") {
    return isAbsolute(explicitDb) ? resolve(explicitDb) : resolve(primary, explicitDb);
  }
  if (hasOpenCodeStoreInDir(primary)) return primary;
  const fallbackRoot = process.platform === "darwin"
    ? join(home, "Library", "Application Support")
    : process.platform === "win32"
      ? env.LOCALAPPDATA || join(home, "AppData", "Local")
      : "";
  if (fallbackRoot) {
    const fallback = join(fallbackRoot, "opencode");
    if (hasOpenCodeStoreInDir(fallback)) return fallback;
  }
  return primary;
}

export function compareOpenCodeDbPriority(left: string, right: string): number {
  const leftRank = basename(left).toLowerCase() === OPENCODE_DB_NAME ? 0 : 1;
  const rightRank = basename(right).toLowerCase() === OPENCODE_DB_NAME ? 0 : 1;
  if (leftRank !== rightRank) return leftRank - rightRank;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Lists readable, non-symlink OpenCode SQLite databases under `home` (or `[home]` when `home` is a DB file path). */
export function discoverOpenCodeDbPaths(home: string): string[] {
  const resolved = resolve(home);
  try {
    const stats = lstatSync(resolved);
    if (stats.isSymbolicLink()) return [];
    if (stats.isFile()) return stats.size > 0 ? [resolved] : [];
    if (!stats.isDirectory()) return [];
  } catch {
    return [];
  }
  try {
    return readdirSync(resolved, { withFileTypes: true })
      .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && OPENCODE_DB_FILE_RE.test(entry.name))
      .map((entry) => join(resolved, entry.name))
      .filter((path) => regularFileExists(path))
      .sort(compareOpenCodeDbPriority);
  } catch {
    return [];
  }
}

/** Resolves the legacy JSON storage directory (`<dataDir>/storage`) corresponding to `home`. */
export function openCodeStorageDir(home: string): string {
  const resolved = resolve(home);
  try {
    if (lstatSync(resolved).isFile()) return join(dirname(resolved), "storage");
  } catch {}
  return join(resolved, "storage");
}

export function combinedOpenCodeDbStamp(dbPaths: readonly string[]): string {
  return dbPaths.map((path) => `${path}=${sqliteNonEmptyWalStamp(path)}`).join("\n");
}

export interface OpenCodeDbSchema {
  tables: ReadonlySet<string>;
  columns: ReadonlyMap<string, ReadonlySet<string>>;
}

const schemaCache = new LruCache<string, { version: number; schema: OpenCodeDbSchema }>(64);

/** Probes tables and columns once per `(dbPath, PRAGMA schema_version)` to keep repeated opens cheap. */
export function readOpenCodeDbSchema(db: DatabaseSync, dbPath: string): OpenCodeDbSchema {
  let version = -1;
  try {
    const row = db.prepare("PRAGMA schema_version").get() as { schema_version?: number } | undefined;
    if (typeof row?.schema_version === "number") version = row.schema_version;
  } catch {}
  if (version >= 0) {
    const cached = schemaCache.get(dbPath);
    if (cached && cached.version === version) return cached.schema;
  }
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name),
  );
  const columns = new Map<string, ReadonlySet<string>>();
  for (const table of ["session_v2", "session_message", "session_part", "session", "message", "part", "kv"]) {
    if (!tables.has(table)) continue;
    const cols = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
    );
    columns.set(table, cols);
  }
  const schema: OpenCodeDbSchema = { tables, columns };
  if (version >= 0) schemaCache.set(dbPath, { version, schema });
  return schema;
}

export function hasColumns(schema: OpenCodeDbSchema, table: string, required: readonly string[]): boolean {
  const cols = schema.columns.get(table);
  return Boolean(cols && required.every((col) => cols.has(col)));
}

export function canReadOpenCodeV2(schema: OpenCodeDbSchema): boolean {
  return (
    hasColumns(schema, "session_v2", ["id", "time_created", "time_updated"])
    && hasColumns(schema, "session_message", ["id", "session_id", "type", "seq", "time_created", "data"])
  );
}

export function canReadOpenCodeV2Parts(schema: OpenCodeDbSchema): boolean {
  return hasColumns(schema, "session_part", ["message_id", "session_id", "ordinal", "data"]);
}

export function canReadOpenCodeV1(schema: OpenCodeDbSchema): boolean {
  return (
    hasColumns(schema, "session", ["id", "time_created", "time_updated"])
    && hasColumns(schema, "message", ["id", "session_id", "time_created", "data"])
    && hasColumns(schema, "part", ["message_id", "session_id", "data"])
  );
}

/** Epoch ms when OpenCode 2 completed its V1->V2 migration, or null if not yet migrated. */
export function openCodeV1MigrationCompletedAt(db: DatabaseSync, schema: OpenCodeDbSchema): number | null {
  if (!hasColumns(schema, "kv", ["key", "value", "time_updated"])) return null;
  try {
    const row = db.prepare("SELECT value, time_updated FROM kv WHERE key = 'migration.v1-v2' LIMIT 1").get() as
      | { value?: unknown; time_updated?: unknown }
      | undefined;
    if (!row || typeof row.value !== "string" || typeof row.time_updated !== "number") return null;
    const parsed = parseJsonObject(row.value);
    return parsed?.phase === "completed" ? row.time_updated : null;
  } catch {
    return null;
  }
}

export function isOpenCodeDefaultTitle(title: string): boolean {
  return title.startsWith("New session - ") || title.startsWith("Child session - ");
}

export function formatOpenCodeModel(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
      const parsed = parseJsonObject(trimmed);
      return parsed ? formatOpenCodeModel(parsed) : null;
    }
    return trimmed;
  }
  const obj = asRecord(raw);
  if (!obj) return null;
  return formatProviderModel(
    stringField(obj, "providerID", "provider"),
    stringField(obj, "modelID", "model", "id"),
  );
}

export function extractOpenCodeTextParts(content: unknown): string {
  return extractStandardContentText(content, { skipSynthetic: true });
}

function openCodeToolOutputText(state: JsonRow | undefined): string {
  if (!state) return "";
  if (typeof state.output === "string" && state.output.trim()) return state.output;
  if (typeof state.error === "string" && state.error.trim()) return state.error;
  return extractOpenCodeTextParts(state.content);
}

export function openCodeToolFromBlock(block: JsonRow): AgentSessionTool {
  const state = asRecord(block.state);
  const status = stringField(state, "status").toLowerCase();
  const ok = status ? status === "completed" || (status !== "error" && status !== "failed" && status !== "cancelled") : undefined;
  return buildToolActivity({
    name: stringField(block, "name", "tool") || "tool",
    args: state?.input ?? block.input,
    fallbackSummary: stringField(state, "title"),
    output: openCodeToolOutputText(state),
    ok,
  });
}

/**
 * Loads `session_part` rows for OpenCode 2.4 assistant messages whose inline `content` array is empty.
 * Batches message IDs to stay well below SQLite's bound-parameter limit and optionally filters to text-only parts.
 */
export function loadOpenCode2PartsByMessage(
  db: DatabaseSync,
  schema: OpenCodeDbSchema,
  sessionId: string,
  messageIds: readonly string[],
  options: { textOnly?: boolean; maxRowBytes?: number } = {},
): Map<string, JsonRow[]> {
  const result = new Map<string, JsonRow[]>();
  if (!messageIds.length || !canReadOpenCodeV2Parts(schema)) return result;
  const hasType = schema.columns.get("session_part")?.has("type") ?? false;
  const typeClause = options.textOnly && hasType ? " AND type = 'text'" : "";
  const dataExpr = options.maxRowBytes !== undefined
    ? `CASE WHEN length(CAST(data AS BLOB)) <= ${options.maxRowBytes} THEN data ELSE NULL END AS data`
    : "data";

  for (let offset = 0; offset < messageIds.length; offset += SESSION_PART_BATCH) {
    const batch = messageIds.slice(offset, offset + SESSION_PART_BATCH);
    const placeholders = batch.map(() => "?").join(",");
    const rows = db.prepare(
      `SELECT message_id, ${dataExpr} FROM session_part WHERE session_id = ? AND message_id IN (${placeholders})${typeClause} ORDER BY message_id, ordinal ASC`,
    ).all(sessionId, ...batch) as Array<{ message_id: string; data: string | null }>;
    for (const row of rows) {
      if (typeof row.data !== "string") continue;
      const parsed = parseJsonObject(row.data);
      if (!parsed) continue;
      const list = result.get(row.message_id);
      if (list) list.push(parsed);
      else result.set(row.message_id, [parsed]);
    }
  }
  return result;
}
