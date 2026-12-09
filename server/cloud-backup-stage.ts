// Consistent databases for a Cloud server's own backup of its volume (its boot script, behind a switch on the Cloud's
// control side, off by default). That backup is a tar of the whole volume while the home runs, and a tar reads
// messages.db and its -wal at different moments: a checkpoint between the two reads leaves an archive that restores a
// database missing pages, or a corrupt one. So, just before the tar, the server's backup runs
// `docker exec -u maus omb-home timeout 1800 node /app/dist-server/cloud-backup-db-snapshot.js`, which writes one moment of
// each database (snapshotDatabase: SQLite's backup API in one step; writers go on meanwhile) into <data>/backup-stage/<name>.
// The tar packs each copy under its live name and leaves out the live file, its -wal and -shm; it removes the stage after.
//
// The contract with that script: only finished copies are left in the stage, each under its database's own name (a copy is
// written as <name>.partial and renamed when done); the stage holds nothing from an earlier run; and a database the disk has
// no room to copy is left out (its live files are packed, as before), never filling the disk. It runs as the data folder's
// owner only, so every copy is the server's own, as the live file is.
//
// Flipped folders (docs/design/threads-in-sqlite.md, section 7, stage c1): once threads live in registry.db, the JSON
// files (`bots.json`, `groups.json`), `registry.db`, and `registry.generation` MUST come from the same moment as one
// matched set. We take the matched set WITHOUT a write lock (reading generation & file stamps before, snapshotting
// registry.db, copying the JSON + generation files, and checking stamps & DB generation after), retrying up to 5 times,
// 1 second apart. On a flipped folder, failing to stage a matched set throws loudly so the backup never silently packs
// mismatched live files.
// Not covered: each bot's Data tables (DuckDB, bots/<id>/data.duckdb), which the server closes after 10 idle minutes and only
// it can let go of (releaseDataForBackup); sync/index.db (a rebuildable cache); the engines' and browsers' own databases.
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { renameWithRetry } from "./atomic.ts";
import { REGISTRY_DB } from "./registry-db.ts";
import { CLOUD_STAGE_DATABASES, snapshotDatabase } from "./workspace-backup-databases.ts";

/** The stage's folder in the data folder (the boot script reads it at /mnt/omb-data/.openmausbot/backup-stage). */
export const BACKUP_STAGE = "backup-stage";
const REGISTRY_GENERATION = "registry.generation";
const REGISTRY_JSON_FILES = ["bots.json", "groups.json"] as const;
const DEFAULT_MATCH_ATTEMPTS = 5;
const DEFAULT_MATCH_RETRY_MS = 1_000;
const GB = 1024 ** 3;
/** Room a copy must leave free on the disk: the larger of 1 GB and 5% of it. The live WAL grows meanwhile (no checkpoint
 * passes the copy's read), and the server keeps writing; this is what they get. */
export const stageReserve = (total: number) => Math.max(GB, Math.ceil(total * 0.05));

export interface StageDisk { free: number; total: number }
export interface PrepareBackupStage {
  dataDir: string;
  /** The disk under the data folder now (statfs): bytes free to this user, and its size. */
  disk?: (path: string) => StageDisk;
  log?: (line: string) => void;
  /** This process's user id (null where there is none, as on Windows). */
  uid?: number | null;
  /** Attempts to capture a matched registry set on a flipped folder (default: 5). */
  maxMatchAttempts?: number;
  /** Wait between matched-set retry attempts in ms (default: 1000). */
  matchRetryMs?: number;
  /** Optional hook called between snapshotting registry.db and verifying the matched set (tests). */
  afterRegistrySnapshot?: (attempt: number) => void;
}
export interface PreparedBackupStage { stage: string; staged: string[]; skipped: { name: string; why: string }[] }

const statDisk = (path: string): StageDisk => {
  const disk = statfsSync(path);
  return { free: disk.bavail * disk.bsize, total: disk.blocks * disk.bsize };
};
const size = (path: string) => (existsSync(path) ? lstatSync(path).size : 0);
const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

type FileStamp = { exists: false } | { exists: true; size: number; mtimeMs: number; ino: number };
function stampOf(path: string): FileStamp {
  if (!existsSync(path)) return { exists: false };
  const s = lstatSync(path);
  return { exists: true, size: s.size, mtimeMs: s.mtimeMs, ino: s.ino };
}
function sameStamp(a: FileStamp, b: FileStamp): boolean {
  if (!a.exists && !b.exists) return true;
  if (!a.exists || !b.exists) return false;
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
}

interface GenerationRecord {
  raw: string;
  generation: string | null;
  database: string | null;
}

function readGenerationFile(path: string): GenerationRecord | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as { generation?: unknown; database?: unknown };
      const generation = typeof rec.generation === "number" || typeof rec.generation === "string" ? String(rec.generation) : null;
      const database = typeof rec.database === "string" ? rec.database : null;
      return { raw, generation, database };
    }
    if (typeof parsed === "number" || typeof parsed === "string") {
      return { raw, generation: String(parsed), database: null };
    }
  } catch {}
  return { raw, generation: raw, database: null };
}

function inspectDbForFlip(dbPath: string): { flipped: boolean; generation: string | null; database: string | null } {
  if (!existsSync(dbPath)) return { flipped: false, generation: null, database: null };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    let layout: string | null = null;
    let generation: string | null = null;
    let database: string | null = null;
    try {
      for (const row of db.prepare("SELECT key, value FROM registry_meta WHERE key IN ('layout', 'generation', 'database_id', 'database')").all() as { key: string; value: string }[]) {
        let decoded = row.value;
        try {
          const parsed = JSON.parse(row.value);
          if (typeof parsed === "string" || typeof parsed === "number") decoded = String(parsed);
        } catch {}
        if (row.key === "layout") layout = decoded;
        if (row.key === "generation") generation = decoded;
        if (row.key === "database_id" || row.key === "database") database = decoded;
      }
    } catch {}
    return { flipped: version >= 3 || (layout !== null && layout !== "json"), generation, database };
  } catch {
    return { flipped: false, generation: null, database: null };
  } finally {
    try { db?.close(); } catch {}
  }
}

function jsonRecordsGenerations(path: string): { hasThreadsIn: boolean; generations: Set<string> } {
  const generations = new Set<string>();
  let hasThreadsIn = false;
  if (!existsSync(path)) return { hasThreadsIn, generations };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(parsed)) return { hasThreadsIn, generations };
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      // What a flip writes: an object with a numeric generation (registry-state.ts reads the same way).
      const ti = (item as { threadsIn?: { generation?: unknown } | null }).threadsIn;
      if (!ti || typeof ti !== "object" || typeof ti.generation !== "number") continue;
      hasThreadsIn = true;
      generations.add(String(ti.generation));
    }
  } catch {}
  return { hasThreadsIn, generations };
}

function isFlippedForBackup(dataDir: string): boolean {
  if (existsSync(join(dataDir, REGISTRY_GENERATION))) return true;
  const dbInfo = inspectDbForFlip(join(dataDir, REGISTRY_DB));
  if (dbInfo.flipped) return true;
  for (const name of REGISTRY_JSON_FILES) {
    if (jsonRecordsGenerations(join(dataDir, name)).hasThreadsIn) return true;
  }
  return false;
}

/** Stages registry.db + bots.json + groups.json + registry.generation as one matched set without taking a write lock.
 * Retries up to `maxAttempts` times, `retryMs` apart, and throws loudly if no matched set can be captured. */
async function stageMatchedRegistrySet(options: {
  dataDir: string;
  stage: string;
  disk: (path: string) => StageDisk;
  maxAttempts: number;
  retryMs: number;
  afterRegistrySnapshot?: (attempt: number) => void;
}): Promise<string[]> {
  const { dataDir, stage, disk, maxAttempts, retryMs, afterRegistrySnapshot } = options;
  const dbSource = join(dataDir, REGISTRY_DB);
  if (!existsSync(dbSource)) throw new Error(`omb backup: flipped folder is missing ${REGISTRY_DB}; cannot stage a matched registry set`);
  const dbLive = lstatSync(dbSource);
  if (!dbLive.isFile()) throw new Error(`omb backup: ${REGISTRY_DB} is not a plain file; cannot stage a matched registry set for flipped folder`);

  const extraNames = [...REGISTRY_JSON_FILES, REGISTRY_GENERATION] as const;
  const partials = [REGISTRY_DB, ...extraNames].map((name) => join(stage, `${name}.partial`));
  const cleanupPartials = () => {
    for (const path of partials) {
      rmSync(path, { force: true });
      rmSync(`${path}-journal`, { force: true });
    }
  };

  let lastReason = "unknown";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    cleanupPartials();
    const jsonBytes = extraNames.reduce((sum, name) => sum + size(join(dataDir, name)), 0);
    const need = dbLive.size + size(`${dbSource}-wal`) + jsonBytes;
    const { free, total } = disk(dataDir);
    if (free - need < stageReserve(total)) {
      throw new Error(`omb backup: flipped folder cannot stage matched registry set (${gb(free)} free, needs up to ${gb(need)} and must leave ${gb(stageReserve(total))})`);
    }

    const genPath = join(dataDir, REGISTRY_GENERATION);
    const genBefore = readGenerationFile(genPath);
    const stampsBefore = extraNames.map((name) => stampOf(join(dataDir, name)));

    try {
      const dbPartial = join(stage, `${REGISTRY_DB}.partial`);
      await snapshotDatabase(dataDir, REGISTRY_DB, dbPartial);
      chmodSync(dbPartial, dbLive.mode & 0o777);

      const copiedNames: string[] = [];
      for (const name of extraNames) {
        const src = join(dataDir, name);
        if (!existsSync(src)) continue;
        const st = lstatSync(src);
        if (!st.isFile()) throw new Error(`${name} is not a plain file`);
        const dst = join(stage, `${name}.partial`);
        copyFileSync(src, dst);
        chmodSync(dst, st.mode & 0o777);
        copiedNames.push(name);
      }

      afterRegistrySnapshot?.(attempt);

      // Verify nothing moved during the snapshot+copy window and the staged files agree on generation.
      const genAfter = readGenerationFile(genPath);
      const stampsAfter = extraNames.map((name) => stampOf(join(dataDir, name)));
      const stable = genBefore?.raw === genAfter?.raw && stampsBefore.every((s, i) => sameStamp(s, stampsAfter[i]!));
      if (!stable) {
        lastReason = "registry files or generation changed during snapshot";
      } else {
        const stagedDb = inspectDbForFlip(dbPartial);
        const expectedGen = genBefore?.generation ?? stagedDb.generation;
        let genMatches = true;
        if (genBefore !== null) {
          if (genBefore.generation === null || stagedDb.generation !== genBefore.generation) {
            genMatches = false;
            lastReason = `staged registry.db generation (${stagedDb.generation}) does not match registry.generation (${genBefore.generation})`;
          } else if (genBefore.database !== null && stagedDb.database !== null && stagedDb.database !== genBefore.database) {
            genMatches = false;
            lastReason = `staged registry.db database (${stagedDb.database}) does not match registry.generation (${genBefore.database})`;
          }
        }
        if (genMatches && expectedGen !== null) {
          const expectedNum = Number(expectedGen);
          const expectedIsNum = Number.isFinite(expectedNum) && expectedGen.trim() !== "";
          for (const jsonName of REGISTRY_JSON_FILES) {
            const stagedJson = join(stage, `${jsonName}.partial`);
            if (!existsSync(stagedJson)) continue;
            const { generations } = jsonRecordsGenerations(stagedJson);
            for (const g of generations) {
              // Row-only commits advance the database generation without rewriting JSON, so record generations may
              // precede the snapshot generation, but must never be ahead of it.
              const gNum = Number(g);
              const valid = expectedIsNum && Number.isFinite(gNum) && g.trim() !== "" ? gNum <= expectedNum : g === expectedGen;
              if (!valid) {
                genMatches = false;
                lastReason = `staged ${jsonName} threadsIn.generation (${g}) is ahead of generation (${expectedGen})`;
                break;
              }
            }
            if (!genMatches) break;
          }
        }
        if (genMatches) {
          renameWithRetry(dbPartial, join(stage, REGISTRY_DB));
          for (const name of copiedNames) renameWithRetry(join(stage, `${name}.partial`), join(stage, name));
          return [REGISTRY_DB, ...copiedNames];
        }
      }
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }

    cleanupPartials();
    if (attempt < maxAttempts && retryMs > 0) await new Promise((resolve) => setTimeout(resolve, retryMs));
  }

  throw new Error(`omb backup: could not stage a matched registry set for flipped folder after ${maxAttempts} attempts (${lastReason})`);
}

export async function prepareBackupStage(options: PrepareBackupStage): Promise<PreparedBackupStage> {
  const { dataDir } = options;
  const log = options.log ?? ((line: string) => console.error(line));
  const disk = options.disk ?? statDisk;
  const uid = options.uid === undefined ? (process.getuid?.() ?? null) : options.uid;
  const folder = lstatSync(dataDir);
  if (!folder.isDirectory()) throw new Error(`The data folder ${dataDir} is not a folder.`);
  // As root (docker exec without -u), the copies would be root's and the server could not open them after a restore.
  if (uid !== null && uid !== folder.uid) throw new Error(`Runs only as the data folder's owner (uid ${folder.uid}), not uid ${uid}.`);
  const stage = join(dataDir, BACKUP_STAGE);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { mode: 0o700 });
  const staged: string[] = [], skipped: { name: string; why: string }[] = [];
  const skip = (name: string, why: string) => { skipped.push({ name, why }); log(`omb backup: ${name} not snapshotted (${why}); the backup packs its live files`); };
  const flipped = isFlippedForBackup(dataDir);

  for (const name of Object.keys(CLOUD_STAGE_DATABASES)) {
    if (name === REGISTRY_DB && flipped) continue;
    const source = join(dataDir, name);
    if (!existsSync(source)) continue;
    const live = lstatSync(source);
    if (!live.isFile()) { skip(name, "not a plain file"); continue; }
    // The copy is at most the database and its log; it must leave the reserve free.
    const need = live.size + size(`${source}-wal`);
    const { free, total } = disk(dataDir);
    if (free - need < stageReserve(total)) { skip(name, `${gb(free)} free, the copy needs up to ${gb(need)} and must leave ${gb(stageReserve(total))}`); continue; }
    const partial = join(stage, `${name}.partial`);
    try {
      await snapshotDatabase(dataDir, name, partial);
      chmodSync(partial, live.mode & 0o777);
      // Windows refuses a rename while anything (a scanner) holds the new file: retried briefly, as every atomic write is.
      renameWithRetry(partial, join(stage, name));
      staged.push(name);
    } catch (error) {
      for (const path of [partial, `${partial}-journal`]) rmSync(path, { force: true });
      skip(name, error instanceof Error ? error.message : String(error));
    }
  }

  if (flipped) {
    const matched = await stageMatchedRegistrySet({
      dataDir,
      stage,
      disk,
      maxAttempts: options.maxMatchAttempts ?? DEFAULT_MATCH_ATTEMPTS,
      retryMs: options.matchRetryMs ?? DEFAULT_MATCH_RETRY_MS,
      afterRegistrySnapshot: options.afterRegistrySnapshot,
    });
    staged.push(...matched);
  }

  return { stage, staged, skipped };
}
