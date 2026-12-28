// Folder-level state for thread rows (docs/design/threads-in-sqlite.md, sections 4 (b) & 4 (c1)):
// - `folderState(dataDir)` inspects registry.db (read-only, never creating it) and bots.json / groups.json to decide
//   whether the folder is flipped BEFORE any switch (OMB_THREAD_ROWS or remote flag) is consulted.
// - `mayDiscardRows(dataDir)` is the single gate every stage-(b) discard or rebuild path asks before deleting, moving
//   aside, clearing, or dropping rows from registry.db.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { REGISTRY_DB_VERSION, registryDbPath } from "./registry-db.ts";

export type RegistryDbInspection =
  | { kind: "missing" }
  | { kind: "ok"; version: number; layout: string | null }
  | { kind: "unreadable"; reason: string };

export interface RegistryFilesInspection {
  /** At least one of bots.json or groups.json exists on disk. */
  anyFileExists: boolean;
  /** Every existing registry JSON file parsed as a JSON array. */
  parsed: boolean;
  /** Any bot or room record carries `threadsIn` (the flipped-folder marker on records). */
  hasThreadsIn: boolean;
  /** Every existing file parsed cleanly and every bot and non-DM room record carries inline `tasks`. */
  allInline: boolean;
}

export interface RegistryFolderState {
  flipped: boolean;
  reason?: string;
  db: RegistryDbInspection;
  files: RegistryFilesInspection;
}

/** Reads registry.db's `user_version` and `layout` meta value without ever creating or modifying the file. */
export function inspectRegistryDb(dataDir: string): RegistryDbInspection {
  const file = registryDbPath(dataDir);
  if (!existsSync(file)) return { kind: "missing" };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 100 });
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    let layout: string | null = null;
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'registry_meta'").get();
    if (hasMeta) {
      const row = db.prepare("SELECT value FROM registry_meta WHERE key = 'layout'").get() as { value?: unknown } | undefined;
      if (typeof row?.value === "string") {
        // Older or raw meta values may be plain strings ("json", "flipping", "rows") or JSON-encoded strings.
        try {
          const decoded = JSON.parse(row.value);
          layout = typeof decoded === "string" ? decoded : row.value;
        } catch {
          layout = row.value;
        }
      }
    }
    return { kind: "ok", version, layout };
  } catch (error) {
    return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  } finally {
    try { db?.close(); } catch {}
  }
}

/** Inspects bots.json and groups.json for `threadsIn` and inline `tasks` without mutating or throwing. */
export function inspectRegistryFiles(dataDir: string): RegistryFilesInspection {
  let anyFileExists = false;
  let parsed = true;
  let hasThreadsIn = false;
  let allInline = true;

  for (const [name, kind] of [["bots.json", "bot"], ["groups.json", "group"]] as const) {
    const file = join(dataDir, name);
    if (!existsSync(file)) continue;
    anyFileExists = true;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      parsed = false;
      allInline = false;
      continue;
    }
    if (!Array.isArray(raw)) {
      parsed = false;
      allInline = false;
      continue;
    }
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      // What a flip writes: an object with a numeric generation. Anything else under that key (null, an empty object) is
      // not a flipped record, and must not stop a folder that has no database to stop for.
      const threadsIn = record.threadsIn as { generation?: unknown } | null | undefined;
      if (threadsIn && typeof threadsIn === "object" && typeof threadsIn.generation === "number") hasThreadsIn = true;
      // Direct-message rooms are single-threaded and have no `tasks` array by design.
      const exempt = kind === "group" && record.dm === true;
      if (!exempt && !Array.isArray(record.tasks)) allInline = false;
    }
  }

  return { anyFileExists, parsed, hasThreadsIn, allInline };
}

/** Decides whether `dataDir` is already flipped by inspecting registry.db (`user_version`, `layout`) and the JSON
 * records (`threadsIn`), before any switch is read. */
export function folderState(dataDir: string): RegistryFolderState {
  const db = inspectRegistryDb(dataDir);
  const files = inspectRegistryFiles(dataDir);
  if (db.kind === "ok" && db.layout !== null && db.layout !== "json") {
    return { flipped: true, reason: `registry.db has layout "${db.layout}"`, db, files };
  }
  if (files.hasThreadsIn) {
    return { flipped: true, reason: "registry records carry threadsIn", db, files };
  }
  if (db.kind === "ok" && db.version === 3) {
    return { flipped: true, reason: `registry.db has schema version ${db.version}`, db, files };
  }
  return { flipped: false, db, files };
}

/** Single fence asked by every stage-(b) discard/rebuild path before removing, moving aside, clearing, or dropping rows
 * from registry.db. Answers false whenever the database's user_version >= 3, its layout is not "json", or any record
 * carries `threadsIn`. When the database cannot be read at all, answers true only when the JSON files parse cleanly with
 * every non-DM record carrying inline `tasks` and none carrying `threadsIn`. */
export function mayDiscardRows(dataDir: string): boolean {
  const state = folderState(dataDir);
  if (state.flipped) return false;
  if (state.db.kind === "ok") {
    return state.db.version <= REGISTRY_DB_VERSION && (state.db.layout === null || state.db.layout === "json");
  }
  // Database is missing or unreadable: only disposable if the JSON files hold complete inline copies (or do not exist
  // yet on a fresh folder) and no record carries `threadsIn`.
  if (!state.files.anyFileExists) return true;
  return state.files.parsed && !state.files.hasThreadsIn && state.files.allInline;
}
