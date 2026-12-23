// Opening a flipped folder's registry.db (docs/design/threads-in-sqlite.md, section 4 (c2)): never created and never
// removed here. What cannot be opened stops the start with a reason that tells damage from what passes, and a save
// that was cut off between its commit and its rename is settled from the committed `undo` record before anything
// loads.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { moveFileAside } from "./registry-aside.ts";
import { quickCheck, REGISTRY_DB, registryDbPath, sqliteReason } from "./registry-db.ts";
import {
  acceptHash, deleteMeta, FLIPPED_BUSY_TIMEOUT_MS, FLIPPED_PRAGMAS, FLIPPED_VERSION, getMetaJson, getMetaWord, hashFileText, readHistory,
  setMeta, storageProblem, writeHistory, writeRecordsFile, type UndoRecord,
} from "./registry-flipped-io.ts";
import type { RowFile } from "./registry-rows.ts";
import { RegistryLoadError } from "./registry-stop.ts";

export interface OpenedRegistry {
  db: DatabaseSync;
  databaseId: string;
  generation: number;
  layout: "rows" | "flipping";
}

/** How many times a start waits out a lock (FLIPPED_BUSY_TIMEOUT_MS each, plus the same again between tries) before
 * it stops with "try again": a reader finishing its snapshot must not stop a healthy start. */
export const OPEN_BUSY_TRIES = 12;

const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const RETRY_DETAIL = {
  busy: "the conversation database is in use by another program",
  read_only: "the data folder or the conversation database in it cannot be written",
  no_space: "the disk is full, so the conversation database could not be opened for writing",
  unexpected: "the conversation database could not be opened",
} as const;

/** A storage error as the stop it means; `what` says what was being done, for an unexpected one. */
export function loadErrorOf(error: unknown, what: string): RegistryLoadError {
  if (error instanceof RegistryLoadError) return error;
  const problem = storageProblem(error);
  if (problem === "db_damaged") return new RegistryLoadError("db_damaged", `the conversation database (${REGISTRY_DB}) is damaged (${sqliteReason(error)})`);
  if (problem === "unexpected") return new RegistryLoadError("unexpected", `${what} failed (${sqliteReason(error).slice(0, 200)})`);
  return new RegistryLoadError(problem, RETRY_DETAIL[problem]);
}

function openOnce(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(FLIPPED_PRAGMAS);
    const check = quickCheck(db);
    if (check !== "ok") throw new RegistryLoadError("db_damaged", `the conversation database (${REGISTRY_DB}) is damaged (${check.slice(0, 160)})`);
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

export function openFlippedDb(dataDir: string, tries = OPEN_BUSY_TRIES): OpenedRegistry {
  const dbPath = registryDbPath(dataDir);
  if (!existsSync(dbPath)) {
    throw new RegistryLoadError("db_missing", `the conversation database (${REGISTRY_DB}) is missing from ${dataDir}, and this folder keeps its conversations in it`);
  }
  let db: DatabaseSync | null = null;
  for (let attempt = 1; !db; attempt++) {
    try {
      db = openOnce(dbPath);
    } catch (error) {
      const stop = loadErrorOf(error, "opening the conversation database");
      if (stop.reason !== "busy" || attempt >= tries) throw stop;
      pause(FLIPPED_BUSY_TIMEOUT_MS);
    }
  }
  try {
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (version > FLIPPED_VERSION) {
      throw new RegistryLoadError("db_newer_version", `the conversation database was written by a newer OpenMausBot (its format is ${version}; this version reads up to ${FLIPPED_VERSION})`);
    }
    const layout = getMetaWord(db, "layout");
    if (layout !== "rows" && layout !== "flipping") {
      throw new RegistryLoadError("db_not_flipped", `the conversation database is a copy from before this folder moved its conversations into it (its layout is "${layout ?? "none"}")`);
    }
    let databaseId = getMetaWord(db, "database_id") ?? "";
    if (!databaseId) {
      databaseId = randomUUID();
      setMeta(db, "database_id", databaseId);
    }
    const generation = Number(getMetaWord(db, "generation") ?? "0");
    return { db, databaseId, generation: Number.isSafeInteger(generation) && generation > 0 ? generation : 0, layout };
  } catch (error) {
    try { db.close(); } catch {}
    throw loadErrorOf(error, "reading the conversation database");
  }
}

/** The generation after one more commit, read inside the open transaction: it never goes down. */
export function bumpGeneration(db: DatabaseSync, atLeast: number): number {
  const stored = Number(getMetaWord(db, "generation") ?? "0");
  const next = Math.max(Number.isSafeInteger(stored) ? stored : 0, atLeast) + 1;
  setMeta(db, "generation", String(next));
  return next;
}

/** One commit that puts back what a save changed: its rows, its tombstones and its pending hashes. The generation goes
 * up, not back: a database is never behind the generation a file may already carry. Returns the new generation. */
export function applyUndo(db: DatabaseSync, undo: UndoRecord, atLeast: number): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    const put = db.prepare("INSERT INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET owner_kind = excluded.owner_kind, owner_id = excluded.owner_id, seq = excluded.seq, record = excluded.record");
    // Only a row the undone save itself made: taking it out again is not a deletion of a conversation.
    const unmake = db.prepare("DELETE FROM threads WHERE thread_id = ?");
    for (const row of undo.rows) {
      if (row.prev === null) unmake.run(row.id);
      else put.run(row.id, row.prev.kind, row.prev.owner, row.prev.seq, row.prev.record);
    }
    const tomb = db.prepare("INSERT INTO tombstones(kind, id, at) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET at = excluded.at");
    const untomb = db.prepare("DELETE FROM tombstones WHERE kind = ? AND id = ?");
    for (const one of undo.tombstones) {
      if (one.prevAt === null) untomb.run(one.kind, one.id);
      else tomb.run(one.kind, one.id, one.prevAt);
    }
    for (const entry of undo.files) {
      writeHistory(db, entry.file, readHistory(db, entry.file).filter((item) => !(item.hash === entry.pendingHash && item.state === "pending")));
    }
    const generation = bumpGeneration(db, atLeast);
    deleteMeta(db, "undo");
    db.exec("COMMIT");
    return generation;
  } catch (error) {
    try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

function fileHash(path: string): string | null {
  try { return hashFileText(readFileSync(path, "utf8")); } catch { return null; }
}

/**
 * Settles a committed `undo` (section 4 (c2), step 5 and "an undo found at start"). Each file it names is hashed and
 * compared with its pending hash: all equal, the renames happened and are accepted; none equal, no rename happened and
 * the save is put back; some equal (a save of both files whose second rename failed), the file already renamed is
 * written back first. Returns the generation afterwards, or null when there was no `undo`. Throws when it cannot settle.
 */
export function resolveUndo(db: DatabaseSync, pathOf: (file: RowFile) => string, generation: number): { generation: number; outcome: "accepted" | "undone" } | null {
  const undo = getMetaJson<UndoRecord>(db, "undo");
  if (!undo || !Array.isArray(undo.files) || !Array.isArray(undo.rows) || !Array.isArray(undo.tombstones)) return null;
  const renamed = undo.files.map((entry) => fileHash(pathOf(entry.file)) === entry.pendingHash);
  if (renamed.every(Boolean)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const entry of undo.files) acceptHash(db, entry.file, entry.pendingHash);
      deleteMeta(db, "undo");
      db.exec("COMMIT");
    } catch (error) {
      try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
      throw error;
    }
    return { generation, outcome: "accepted" };
  }
  undo.files.forEach((entry, at) => {
    if (!renamed[at]) return;
    const path = pathOf(entry.file);
    if (entry.previousText === null) moveFileAside(path, Date.now());
    else writeRecordsFile(path, entry.previousText);
  });
  return { generation: applyUndo(db, undo, generation), outcome: "undone" };
}
