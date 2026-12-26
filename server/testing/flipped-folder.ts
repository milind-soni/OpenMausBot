// A hand-flipped data folder for tests of the flipped registry (docs/design/threads-in-sqlite.md, section 4 (c2)).
// No release flips a folder yet, so tests make one the way the flip will: every thread of bots.json and groups.json
// becomes a row of registry.db (the real schema, made by openRegistryDb), the files are written again without `tasks`
// and with `threadsIn`, and the database says `layout = "rows"` at user_version 3, with each file's hash accepted.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openRegistryDb, registryDbPath } from "../registry-db.ts";
import { flippedRecordText, hashFileText, recordsFileText } from "../registry-flipped-io.ts";
import { writeGenerationFile } from "../registry-generation.ts";

export interface HandFlipOptions {
  generation?: number;
  database?: string;
  layout?: "rows" | "flipping" | "json";
  userVersion?: number;
  /** false: no registry.generation is written. */
  generationFile?: boolean;
  /** false: the files' hashes are not in the history (files this server "never wrote"). */
  history?: boolean;
  /** Extra `registry_meta` rows (the `flip` row of an unfinished flip). */
  meta?: Record<string, string>;
  /** false: the files keep their threads inside (an unfinished flip, or an older release's rewrite). */
  stripFiles?: boolean;
}

type Raw = Record<string, unknown> & { id: string };
const FILES = [["bots", "bot"], ["groups", "group"]] as const;

/** Flips `dataDir` by hand from its JSON files (threads inside). Returns the database's id and generation. */
export function handFlip(dataDir: string, options: HandFlipOptions = {}): { database: string; generation: number } {
  const generation = options.generation ?? 5, database = options.database ?? "db-test-1";
  const db = openRegistryDb(dataDir);
  try {
    db.exec("BEGIN");
    const insert = db.prepare("INSERT INTO threads(thread_id, owner_kind, owner_id, seq, record) VALUES (?, ?, ?, ?, ?)");
    const meta = db.prepare("INSERT INTO registry_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    for (const [file, kind] of FILES) {
      const path = join(dataDir, `${file}.json`);
      if (!existsSync(path)) continue;
      const before = readFileSync(path, "utf8");
      const records = JSON.parse(before) as Raw[];
      for (const record of records) {
        ((record.tasks as { threadId: string }[] | undefined) ?? []).forEach((task, seq) => insert.run(task.threadId, kind, record.id, seq, JSON.stringify(task)));
      }
      const text = options.stripFiles === false
        ? before
        : recordsFileText(records.map((record) => ({ record: flippedRecordText(file, record), threadless: file === "groups" && record.dm === true })), generation);
      if (text !== before) writeFileSync(path, text, { mode: 0o600 });
      if (options.history !== false) meta.run(`history.${file}`, JSON.stringify([{ hash: hashFileText(text), state: "accepted" }]));
    }
    meta.run("layout", options.layout ?? "rows");
    meta.run("database_id", database);
    meta.run("generation", String(generation));
    meta.run("backfill", JSON.stringify({ state: "done" }));
    for (const [key, value] of Object.entries(options.meta ?? {})) meta.run(key, value);
    db.exec(`PRAGMA user_version = ${options.userVersion ?? 3}`);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  if (options.generationFile !== false) writeGenerationFile(dataDir, { database, generation }, false);
  return { database, generation };
}

const thread = (threadId: string, title: string, at: number) => ({ threadId, title, createdAt: at, updatedAt: at, resumeCursors: {}, unread: false });

/** Two bots' worth of plain records with their threads inside, as an unflipped folder holds them. */
export const plainBots = (): Raw[] => [
  { id: "b1", name: "Nova", threadId: "t1", createdAt: 1, tasks: [thread("t1", "Hello", 100), thread("t2", "Second", 200)] },
  { id: "b2", name: "Sol", threadId: "s1", createdAt: 2, tasks: [thread("s1", "Solo", 300)] },
];

/** Writes `bots` and `groups` (threads inside) into `dataDir` and flips it by hand. */
export function seedFlipped(dataDir: string, options: HandFlipOptions & { bots?: Raw[]; groups?: Raw[] } = {}): { database: string; generation: number } {
  writeFileSync(join(dataDir, "bots.json"), JSON.stringify(options.bots ?? plainBots()), { mode: 0o600 });
  writeFileSync(join(dataDir, "groups.json"), JSON.stringify(options.groups ?? []), { mode: 0o600 });
  return handFlip(dataDir, options);
}

export interface RowLook { id: string; kind: string; owner: string; seq: number; record: Record<string, unknown>; deleted: boolean }

function reading<T>(dataDir: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(registryDbPath(dataDir), { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

/** Every row of the database, in owner and list order, read on a connection of its own. */
export const rowsOf = (dataDir: string): RowLook[] => reading(dataDir, (db) =>
  (db.prepare("SELECT thread_id, owner_kind, owner_id, seq, record, deleted_at FROM threads ORDER BY owner_kind, owner_id, seq").all() as { thread_id: string; owner_kind: string; owner_id: string; seq: number; record: string; deleted_at: unknown }[])
    .map((row) => ({ id: row.thread_id, kind: row.owner_kind, owner: row.owner_id, seq: row.seq, record: JSON.parse(row.record) as Record<string, unknown>, deleted: row.deleted_at !== null })));

export const metaOf = (dataDir: string, key: string): string | undefined => reading(dataDir, (db) =>
  (db.prepare("SELECT value FROM registry_meta WHERE key = ?").get(key) as { value: string } | undefined)?.value);

export const tombstonesOf = (dataDir: string): string[] => reading(dataDir, (db) =>
  (db.prepare("SELECT kind, id FROM tombstones ORDER BY kind, id").all() as { kind: string; id: string }[]).map((row) => `${row.kind}:${row.id}`));
