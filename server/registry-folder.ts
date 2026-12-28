// The one way to read the bots, rooms and threads of a data folder the Store does not have open: another folder staged
// for a merge, a backup snapshot, the sentinel's scan, tests. Each part comes back as stored today: the records with
// their threads inline under `tasks`. When a folder is flipped (docs/design/threads-in-sqlite.md, stage c1/d) a record
// saved without `tasks` (or carrying `threadsIn`) gets its threads from registry.db (opened read-only, never created) in
// `seq` order, with `threadsIn` removed, so no reader below this function has to know where threads are kept. Nothing is
// checked or repaired here, and every reader keeps its own rule for a part that is missing or damaged: the errors of
// reading and parsing come out as they are.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { REGISTRY_DB } from "./registry-db.ts";

export type RegistryPart = "bots" | "rooms";

export const REGISTRY_PART_FILES: Readonly<Record<RegistryPart, string>> = { bots: "bots.json", rooms: "groups.json" };
const OWNER_KIND: Readonly<Record<RegistryPart, "bot" | "group">> = { bots: "bot", rooms: "group" };

export interface RegistryFolder {
  /** The file that holds the part's records. */
  file(part: RegistryPart): string;
  /** The part's text with its threads inline: what JSON.parse reads for `records`, and what a search of the registry's
   * own words looks through. Throws as reading throws (ENOENT when the part was never saved). */
  text(part: RegistryPart): string;
  /** The part's records as parsed, threads inline; not validated. Throws as reading or parsing throws. */
  records(part: RegistryPart): unknown;
  /** True when the part had records whose threads were materialized from registry.db (a flipped folder). */
  materialized(part: RegistryPart): boolean;
}

export interface RegistryFolderOptions {
  /** Reads one file as text: a reader with rules of its own (no symbolic links, a size cap) passes it. */
  read?: (file: string) => string;
  /** Where a part is when it is not under its own name in `dataDir`: a link the caller has already followed. */
  at?: Partial<Record<RegistryPart, string>>;
}

function recordNeedsRows(part: RegistryPart, item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  if ("threadsIn" in rec && rec.threadsIn !== undefined) return true;
  if (part === "rooms" && rec.dm === true) return false;
  return !Array.isArray(rec.tasks);
}

function loadRowsByOwner(dataDir: string, part: RegistryPart): Map<string, unknown[]> {
  const dbPath = join(dataDir, REGISTRY_DB);
  if (!existsSync(dbPath)) {
    throw new Error(`Cannot materialize ${part} threads: ${REGISTRY_DB} is missing in ${dataDir}`);
  }
  const byOwner = new Map<string, unknown[]>();
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  try {
    const rows = db
      .prepare("SELECT owner_id, record FROM threads WHERE owner_kind = ? AND json_extract(record, '$.deletedAt') IS NULL ORDER BY owner_id, seq")
      .all(OWNER_KIND[part]) as { owner_id: string; record: string }[];
    for (const row of rows) {
      let list = byOwner.get(row.owner_id);
      if (!list) byOwner.set(row.owner_id, list = []);
      list.push(JSON.parse(row.record));
    }
  } finally {
    db.close();
  }
  return byOwner;
}

/** `dataDir`'s registry, each part read when first asked for and then kept. When any bot or non-DM room record lacks
 * inline `tasks` or carries `threadsIn`, its threads are materialized read-only from `registry.db` in `seq` order. */
function dbIsFlipped(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (version >= 3) return true;
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'registry_meta'").get();
    if (!hasMeta) return false;
    const row = db.prepare("SELECT value FROM registry_meta WHERE key = 'layout'").get() as { value?: unknown } | undefined;
    if (typeof row?.value !== "string") return false;
    let layout = row.value;
    try {
      const decoded = JSON.parse(row.value);
      if (typeof decoded === "string") layout = decoded;
    } catch {}
    return layout !== "json";
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

export function readRegistryFolder(dataDir: string, { read = (file) => readFileSync(file, "utf8"), at = {} }: RegistryFolderOptions = {}): RegistryFolder {
  const rawTexts = new Map<RegistryPart, string>();
  const texts = new Map<RegistryPart, string>();
  const parsed = new Map<RegistryPart, unknown>();
  const wasMaterialized = new Map<RegistryPart, boolean>();
  const file = (part: RegistryPart) => at[part] ?? join(dataDir, REGISTRY_PART_FILES[part]);

  const rawText = (part: RegistryPart) => {
    let value = rawTexts.get(part);
    if (value === undefined) rawTexts.set(part, value = read(file(part)));
    return value;
  };

  const resolvePart = (part: RegistryPart) => {
    if (parsed.has(part)) return;
    const raw = rawText(part);
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || !value.some((item) => recordNeedsRows(part, item))) {
      parsed.set(part, value);
      texts.set(part, raw);
      wasMaterialized.set(part, false);
      return;
    }
    // At least one record needs its threads from registry.db (or has `threadsIn` to strip).
    // On an unflipped folder (no `threadsIn` and registry.db is absent or still layout="json"), JSON remains
    // authoritative so hand edits or legacy fixtures missing optional `tasks` are not overwritten by stale rows.
    const hasThreadsIn = value.some(
      (item) => item && typeof item === "object" && !Array.isArray(item) && "threadsIn" in item && (item as Record<string, unknown>).threadsIn !== undefined,
    );
    const dbPath = join(dataDir, REGISTRY_DB);
    if (!hasThreadsIn && !dbIsFlipped(dbPath)) {
      parsed.set(part, value);
      texts.set(part, raw);
      wasMaterialized.set(part, false);
      return;
    }
    const byOwner = loadRowsByOwner(dataDir, part);
    const merged = value.map((item) => {
      if (!recordNeedsRows(part, item)) return item;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id : "";
      const { threadsIn: _threadsIn, ...rest } = rec;
      return { ...rest, tasks: byOwner.get(id) ?? [] };
    });
    parsed.set(part, merged);
    texts.set(part, JSON.stringify(merged, null, 2));
    wasMaterialized.set(part, true);
  };

  return {
    file,
    text(part) {
      let cached = texts.get(part);
      if (cached !== undefined) return cached;
      const raw = rawText(part);
      // Fast path when the folder is unflipped and raw JSON has no `threadsIn` marker: return raw text without parsing,
      // preserving every caller's own parse-error behavior on malformed JSON.
      if (!raw.includes('"threadsIn"') && !dbIsFlipped(join(dataDir, REGISTRY_DB))) {
        texts.set(part, raw);
        wasMaterialized.set(part, false);
        return raw;
      }
      // Malformed roster JSON still returns raw text from text() so callers that parse later keep their exact error
      // rules, whereas database-row parse failures or a missing/unreadable registry.db surface loudly.
      try {
        JSON.parse(raw);
      } catch (error) {
        if (error instanceof SyntaxError) {
          texts.set(part, raw);
          wasMaterialized.set(part, false);
          return raw;
        }
        throw error;
      }
      resolvePart(part);
      return texts.get(part)!;
    },
    records(part) {
      resolvePart(part);
      return parsed.get(part);
    },
    materialized(part) {
      if (!wasMaterialized.has(part)) resolvePart(part);
      return wasMaterialized.get(part) === true;
    },
  };
}

/** Returns materialized inline records for `part` ONLY when the folder needed SQLite materialization (e.g. a flipped
 * folder); returns undefined for an already-inline folder so callers can fast-copy raw bytes unchanged. */
export function materializedRegistryRecords(dataDir: string, part: RegistryPart, options: RegistryFolderOptions = {}): unknown | undefined {
  const folder = readRegistryFolder(dataDir, options);
  return folder.materialized(part) ? folder.records(part) : undefined;
}
