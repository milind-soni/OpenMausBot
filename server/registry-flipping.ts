// A folder found with `layout = "flipping"`: a flip that began and did not finish (docs/design/threads-in-sqlite.md,
// section 4 (c2), "which copy wins is decided per file"). This release flips nothing and finishes no flip; it reads such
// a folder from its rows, like a flipped one, with one exception, decided here before any registry opens:
// an older release wrote a registry file after the flip began. That can only be while the flip had not yet written its
// marker (`flip.marker` unset): the older release was still let in, it saw the whole JSON, and what it saved is newer
// than the rows. Then the JSON wins: one commit returns the database to the unflipped layout, the rows are made again
// from the files by the unflipped code, and the flip starts over later.
// This is the only place a version-3 database is handed back to the JSON, so every condition must hold together.
// It is decided as the data-format marker is stamped at a start (data-format.ts), and only while the marker FILE still
// says less than 3: that is what "an older release was still let in" means. When this release instead goes on from
// the rows, it writes marker 3 and commits `flip.marker`, so no later start can hand back rows it has since written.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { REGISTRY_DB_VERSION, registryDbPath } from "./registry-db.ts";
import { FLIPPED_PRAGMAS, getMetaJson, getMetaWord, hashFileText } from "./registry-flipped-io.ts";
import type { RowFile } from "./registry-rows.ts";
import { inspectRegistryDb, inspectRegistryFiles } from "./registry-state.ts";

type FlipRow = { hashes?: Partial<Record<RowFile, unknown>>; marker?: unknown };

/** Returns true when the folder was returned to the unflipped layout. Never throws: any doubt leaves the folder as it
 * is, to be read from its rows. */
export function settleFlippingAtStart(dataDir: string, markerFormat: number | null, log: (line: string) => void = (line) => console.warn(line)): boolean {
  // Marker 3 on disk: no older release can have run since, and this release may have written rows.
  if (markerFormat !== null && markerFormat >= 3) return false;
  const state = inspectRegistryDb(dataDir);
  if (state.kind !== "ok" || state.layout !== "flipping") return false;
  const files = inspectRegistryFiles(dataDir);
  // The files must be whole on their own: every record with its threads inside, none marked as flipped.
  if (!files.anyFileExists || !files.parsed || files.hasThreadsIn || !files.allInline) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(registryDbPath(dataDir));
    db.exec(FLIPPED_PRAGMAS);
    if (getMetaWord(db, "layout") !== "flipping") return false;
    const flip = getMetaJson<FlipRow>(db, "flip");
    if (!flip || typeof flip !== "object" || !flip.hashes || flip.marker === true || getMetaWord(db, "flip.marker") !== null) return false;
    let rewritten = false;
    for (const file of ["bots", "groups"] as const) {
      const expected = flip.hashes[file];
      let text: string;
      try { text = readFileSync(join(dataDir, `${file}.json`), "utf8"); } catch { continue; }
      if (typeof expected !== "string") return false;
      if (hashFileText(text) !== expected) rewritten = true;
    }
    if (!rewritten) return false;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DELETE FROM registry_meta WHERE key IN ('flip', 'undo', 'history.bots', 'history.groups', 'identity.bots', 'identity.groups', 'backfill')");
      db.prepare("INSERT INTO registry_meta(key, value) VALUES ('layout', 'json') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
      db.exec(`PRAGMA user_version = ${REGISTRY_DB_VERSION}`);
      db.exec("COMMIT");
    } catch (error) {
      try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
      throw error;
    }
    log("thread rows: an older version saved bots.json or groups.json after a move to the database had begun and before it was marked; the files hold every conversation, so the folder goes on from them and the rows are made again");
    return true;
  } catch (error) {
    log(`thread rows: an unfinished move to the database could not be looked at (${error instanceof Error ? error.message : String(error)}); the folder is read from its rows`);
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

/** Commits `flip.marker` on a database in `flipping` once the marker file says 3: from here the rows are this folder's
 * truth for good, and the hand-back above can never apply. Returns whether the database now carries it. Never throws. */
export function commitFlipMarker(dataDir: string): boolean {
  const state = inspectRegistryDb(dataDir);
  if (state.kind !== "ok" || state.layout !== "flipping") return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(registryDbPath(dataDir));
    db.exec(FLIPPED_PRAGMAS);
    const flip = getMetaJson<FlipRow>(db, "flip");
    if (flip && typeof flip === "object" && flip.marker === true) return true;
    db.prepare("INSERT INTO registry_meta(key, value) VALUES ('flip', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify({ ...(flip && typeof flip === "object" ? flip : {}), marker: true }));
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}
