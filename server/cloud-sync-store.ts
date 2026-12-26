// The Cloud side of folder sync's records: which PC folders sync (folders.json), what each synced folder holds with
// hashes cached by size and modified time (index.db), and the trash. Bot output folders are not stored: they are the
// conversation folders under task-workspaces that hold a file.
import { open } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, type Stats } from "node:fs";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { writeFileAtomic } from "./atomic.ts";
import { TRASH_DAYS, foldKey, safeFolderName, skipped, validWirePath } from "../electron/cloud-sync-rules.mjs";
import { SyncPathError, insideFolder, lentRoot, syncRoot } from "./cloud-sync-paths.ts";
import { createWalkThread, walkError, type WalkAsk, type Walked } from "./cloud-sync-walk-thread.ts";

export interface SyncFolder {
  id: string;
  kind: "pc" | "bot";
  cloudPath: string;
  computerId?: string;
  computerName?: string;
  pcPath?: string;
  botId?: string;
  threadId?: string;
  /** A bot folder in the whole list: when it last changed (the folder and what sits directly in it). */
  newestMs?: number;
  /** A copy of a folder lent to My Cloud: kept in the data folder, out of every bot's box, so only shared_computer
   * reaches it, with lending's own rules (server/lent-copies.ts). */
  lent?: boolean;
  createdAt?: number;
}

interface WalkedFile { path: string; size: number; mtimeMs: number }
export interface SyncFile extends WalkedFile { sha256: string }
/** A folder as a walk met it, and what was recorded of it by then. */
interface FolderLook { walked: Walked<WalkedFile>; records: Map<string, SyncFile> }
/** A folder that is no longer shared, whose copy is on its way to the trash. After a restart only what is as it was `before`:
 * a file restored into it since, or a bot's new work there, stays. */
export type LeavingFolder = Pick<SyncFolder, "id" | "cloudPath"> & { before?: number };
export interface TrashEntry { id: string; folderId: string; path: string; size: number; deletedAt: number }

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("error", reject).on("data", (chunk) => hash.update(chunk)).on("end", () => resolve(hash.digest("hex")));
  });
}

/** `file`'s first `size` bytes, or null when it holds fewer. */
async function readBytes(file: string, size: number): Promise<Buffer | null> {
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.alloc(size);
    let filled = 0;
    while (filled < size) {
      const { bytesRead } = await handle.read(bytes, filled, size - filled, filled);
      if (bytesRead === 0) return null;
      filled += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}

type FileRow = { path: string; size: number; mtime: number; sha256: string };
type TrashRow = { id: string; folder: string; path: string; size: number; deleted_at: number; cloud_path: string | null };
const trashEntryOf = (row: TrashRow): TrashEntry => ({ id: row.id, folderId: row.folder, path: row.path, size: row.size, deletedAt: row.deleted_at });

/** A listing killed halfway hashes at most this much again. */
const LISTING_SAVE_MS = 1_000;
const FORGOTTEN_AT_ONCE = 2_000;
const SLICE_MS = 10;
const SUMMED_AT_ONCE = 2_000;
const WALKED_AT_ONCE = 2_000;
const TRASHED_AT_ONCE = 200;

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const pcKey = (path: string) => WINDOWS_PATH.test(path) ? path.replaceAll("\\", "/").toLowerCase() : path;

/** Every name in `dir`, of any kind: a new folder's name must not take one a file or link already has. */
function names(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

function directories(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(); } catch { return []; }
}

const gone = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
/** Also a path whose folder is a file by now. */
const noLonger = (error: unknown) => gone(error) || (error as NodeJS.ErrnoException)?.code === "ENOTDIR";

/** A regular, singly linked file's stat; undefined for anything sync does not carry. */
function fileStat(path: string): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1 ? stat : undefined;
}

/** Lets the event loop go on once the work since the last pause took SLICE_MS. */
function slices(): () => Promise<void> | undefined {
  let started = performance.now();
  return () => performance.now() - started < SLICE_MS ? undefined : nextTurn().then(() => { started = performance.now(); });
}

/** Regular, singly linked files under `root` as wire paths. Skips links, sync's skip list and names that cannot travel.
 * Only a folder that is not there reads as empty: any other error is thrown, so nothing reads as deleted unproven. */
export function* walk(root: string, prefix = ""): Generator<WalkedFile> {
  let entries;
  try { entries = readdirSync(prefix ? join(root, ...prefix.split("/")) : root, { withFileTypes: true }); } catch (error) {
    if (gone(error)) return;
    throw error;
  }
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (skipped(entry.name, entry.isDirectory()) || !validWirePath(path)) continue;
    if (entry.isDirectory()) { yield* walk(root, path); continue; }
    if (!entry.isFile()) continue;
    const stat = fileStat(join(root, ...path.split("/")));
    if (!stat) continue;
    yield { path, size: stat.size, mtimeMs: stat.mtimeMs };
  }
}

/** One conversation's folder as Files offers it, or undefined when its names cannot be an id or it holds no file. */
function botFolder(base: string, botId: string, threadId: string): SyncFolder | undefined {
  if (!ID.test(botId) || !ID.test(threadId)) return undefined;
  const cloudPath = join(base, botId, threadId);
  let holdsFile = true;
  try { holdsFile = !walk(cloudPath).next().done; } catch {}
  if (!holdsFile) return undefined;
  return { id: `bot-${botId}-${threadId}`, kind: "bot", botId, threadId, cloudPath };
}

/** When a folder last changed, cheaply: the folder and what sits directly in it (the desktop takes only recent work). */
function newestMsOf(cloudPath: string): number {
  let newestMs = 0;
  try {
    newestMs = lstatSync(cloudPath).mtimeMs;
    for (const name of readdirSync(cloudPath)) newestMs = Math.max(newestMs, lstatSync(join(cloudPath, name), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  } catch {}
  return newestMs;
}

function* walkBotFolders(base: string): Generator<SyncFolder> {
  for (const botId of directories(base)) {
    for (const threadId of directories(join(base, botId))) {
      const folder = botFolder(base, botId, threadId);
      if (folder) yield { ...folder, newestMs: newestMsOf(folder.cloudPath) };
    }
  }
}

/** Removes directories left empty under (and including) `dir`, bottom up, never through a link. */
function pruneEmptyDirectories(dir: string): void {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) if (entry.isDirectory()) pruneEmptyDirectories(join(dir, entry.name));
  try { rmdirSync(dir); } catch {}
}

/** A walk to its end or its first error. `part` takes what was met so far, so nobody has to take a long list at once. */
export function walkAll({ kind, root }: WalkAsk, part?: (found: unknown[]) => void): Walked {
  let found: unknown[] = [];
  try {
    if (kind === "prune") {
      if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) pruneEmptyDirectories(root);
      return { found };
    }
    for (const entry of kind === "folders" ? walkBotFolders(root) : walk(root)) {
      if (part && found.length === WALKED_AT_ONCE) { part(found); found = []; }
      found.push(entry);
    }
    return { found };
  } catch (error) {
    return { found, failed: { message: String((error as Error)?.message ?? error), code: (error as NodeJS.ErrnoException)?.code } };
  }
}

/** A file a walk met, as it is now: undefined when it is gone, a link stands on its way, or it did not last change `before`. */
function stillThere(root: string, path: string, before = Infinity): WalkedFile | undefined {
  try {
    const stat = fileStat(insideFolder(root, path));
    return stat && stat.ctimeMs < before ? { path, size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
  } catch (error) {
    if (error instanceof SyncPathError || noLonger(error)) return undefined;
    throw error;
  }
}

export function readFolders(dataDir: string): SyncFolder[] {
  try {
    const value: unknown = JSON.parse(readFileSync(join(dataDir, "sync", "folders.json"), "utf8"));
    return Array.isArray(value)
      ? value.filter((folder): folder is SyncFolder => typeof folder?.id === "string" && folder.kind === "pc" && typeof folder.cloudPath === "string")
      : [];
  } catch { return []; }
}

/** For the Cloud prompt: each synced PC folder bots read where it is, and where that is here. A lent folder's copy is not
 * one: bots reach it through shared_computer. */
export function syncedFolders(dataDir: string): Array<{ computerName: string; pcPath: string; cloudPath: string }> {
  return readFolders(dataDir).filter((folder) => folder.lent !== true)
    .map((folder) => ({ computerName: folder.computerName ?? "", pcPath: folder.pcPath ?? "", cloudPath: folder.cloudPath }));
}

export class CloudSyncStore {
  dataDir: string;
  root: string;
  now: () => number;
  db: DatabaseSync;
  walks = createWalkThread(walkAll);

  constructor(options: { dataDir: string; root?: string; now?: () => number }) {
    this.dataDir = options.dataDir;
    this.root = options.root ?? syncRoot(options.dataDir);
    this.now = options.now ?? Date.now;
    for (const dir of [this.syncDir(), join(this.syncDir(), "uploads"), join(this.syncDir(), "trash"), this.root, this.lentRoot()]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(this.syncDir(), "index.db"));
    this.db.exec(`CREATE TABLE IF NOT EXISTS files(folder TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(folder, path));
      CREATE TABLE IF NOT EXISTS trash(id TEXT PRIMARY KEY, folder TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, deleted_at INTEGER NOT NULL, cloud_path TEXT);`);
    const columns = (this.db.prepare("PRAGMA table_info(trash)").all() as Array<{ name: string }>).map((column) => column.name);
    if (!columns.includes("cloud_path")) this.db.exec("ALTER TABLE trash ADD COLUMN cloud_path TEXT");
  }

  syncDir(): string { return join(this.dataDir, "sync"); }
  lentRoot(): string { return lentRoot(this.dataDir); }
  botRoot(): string { return join(this.dataDir, "task-workspaces"); }
  trashFile(id: string): string { return join(this.syncDir(), "trash", id); }
  close(): void {
    this.walks.close();
    this.db.close();
  }

  pcFolders(): SyncFolder[] { return readFolders(this.dataDir); }

  async botFolders(): Promise<SyncFolder[]> {
    const { found, failed } = await this.walks.walk<SyncFolder>({ kind: "folders", root: this.botRoot() });
    if (failed) throw walkError(failed);
    return found;
  }

  async folders(): Promise<SyncFolder[]> {
    const bots = await this.botFolders();
    return [...this.pcFolders(), ...bots];
  }

  /** The first folder of `folders()` with this id, without its `newestMs` or a look at any other conversation's folder. */
  folder(id: string): SyncFolder | undefined {
    const pc = this.pcFolders().find((folder) => folder.id === id);
    if (pc) return pc;
    const base = this.botRoot();
    for (const botId of directories(base)) {
      const prefix = `bot-${botId}-`;
      if (!id.startsWith(prefix)) continue;
      const threadId = id.slice(prefix.length);
      // Security: a case-insensitive disk opens "THREAD1" as "thread1", and who may see a folder is decided on its exact id.
      const folder = directories(join(base, botId)).includes(threadId) ? botFolder(base, botId, threadId) : undefined;
      if (folder) return folder;
    }
    return undefined;
  }

  register(input: { computerId: string; computerName: string; pcPath: string; name: string; lent?: boolean }): SyncFolder {
    let folders = this.pcFolders();
    const existing = folders.find((folder) => folder.computerId === input.computerId && pcKey(folder.pcPath ?? "") === pcKey(input.pcPath));
    if (existing && lstatSync(existing.cloudPath, { throwIfNoEntry: false })?.isDirectory()) return existing;
    if (existing) {
      // Its copy is gone (or a link replaced it): a new id, so no record of what the old copy held applies to an empty one.
      folders = folders.filter((folder) => folder.id !== existing.id);
      this.db.prepare("DELETE FROM files WHERE folder = ?").run(existing.id);
    }
    // A copy kept already (shared from the Files page before it was lent) stayed where it is, above: nothing is sent again.
    const lent = input.lent === true;
    const root = lent ? this.lentRoot() : this.root;
    const sibling = [existing, ...folders].find((folder) => folder?.computerId === input.computerId && folder.cloudPath.startsWith(root + sep));
    const computerDir = sibling
      ? relative(root, sibling.cloudPath).split(sep)[0]!
      : safeFolderName(input.computerName, new Set(names(root).map(foldKey)));
    const name = safeFolderName(input.name, new Set(names(join(root, computerDir)).map(foldKey)));
    const folder: SyncFolder = {
      id: randomUUID(), kind: "pc", computerId: input.computerId, computerName: input.computerName, pcPath: input.pcPath,
      cloudPath: join(root, computerDir, name), createdAt: this.now(), ...(lent ? { lent: true } : {}),
    };
    mkdirSync(folder.cloudPath, { recursive: true, mode: 0o700 });
    this.saveFolders([...folders, folder]);
    return folder;
  }

  /** The index with its table of the folders that leave. Made when it is used, not with the others: on a full disk it can't
   * be, and Files answers all the same. */
  private notes(): DatabaseSync {
    this.db.exec("CREATE TABLE IF NOT EXISTS leaving(id TEXT PRIMARY KEY, cloud_path TEXT NOT NULL, stopped_at INTEGER NOT NULL)");
    return this.db;
  }

  /** `leaves`: its copy goes to the trash (`leave`). Noted first: a restart from here on finishes that. If not, a stop that
   * failed before may have left a note. */
  unregister(id: string, leaves = false): SyncFolder | null {
    const folders = this.pcFolders();
    const folder = folders.find((entry) => entry.id === id) ?? null;
    if (!folder) return null;
    if (leaves) this.notes().prepare("INSERT OR REPLACE INTO leaving (id, cloud_path, stopped_at) VALUES (?, ?, ?)").run(id, folder.cloudPath, this.now());
    else this.notes().prepare("DELETE FROM leaving WHERE id = ?").run(id);
    this.saveFolders(folders.filter((entry) => entry.id !== id));
    if (!leaves) this.db.prepare("DELETE FROM files WHERE folder = ?").run(id);
    return folder;
  }

  /** Moves what sync carried of a folder that is no longer shared to the trash; what it never carried (.git, node_modules)
   * stays. Entries are saved before their files move: after a restart an entry without its file can be told (`leaving`), a
   * file without its entry would stay unseen. One file that can't be moved doesn't keep the others. */
  async leave({ id: folderId, cloudPath, before }: LeavingFolder): Promise<void> {
    // Never through a link, and never from a place that is shared again.
    const ours = () => lstatSync(cloudPath, { throwIfNoEntry: false })?.isDirectory() === true && !this.pcFolders().some((folder) => folder.cloudPath === cloudPath);
    // An empty copy goes at once: a repository still being cloned (lent-clone.ts) lands only in a folder that is there.
    try { if (ours()) rmdirSync(cloudPath); } catch {}
    const forget = this.db.prepare("DELETE FROM files WHERE rowid IN (SELECT rowid FROM files WHERE folder = ? LIMIT ?)");
    while (forget.run(folderId, FORGOTTEN_AT_ONCE).changes) await nextTurn();
    const add = this.db.prepare(`INSERT INTO trash (id, folder, path, size, deleted_at, cloud_path)
      SELECT json_extract(value, '$.id'), ?, json_extract(value, '$.path'), json_extract(value, '$.size'), ?, ? FROM json_each(?)`);
    let stuck: unknown;
    if (ours()) {
      const { found, failed } = await this.walks.walk<WalkedFile>({ kind: "files", root: cloudPath });
      if (failed) throw walkError(failed);
      for (let from = 0; from < found.length && ours(); from += TRASHED_AT_ONCE) {
        const moving: Array<{ id: string; path: string; size: number }> = [], stayed: string[] = [];
        for (const { path } of found.slice(from, from + TRASHED_AT_ONCE)) {
          const file = stillThere(cloudPath, path, before);
          if (file) moving.push({ id: randomUUID(), path, size: file.size });
        }
        add.run(folderId, this.now(), cloudPath, JSON.stringify(moving));
        for (const { id, path } of moving) {
          try { renameSync(join(cloudPath, ...path.split("/")), this.trashFile(id)); } catch (error) {
            stayed.push(id);
            // Not found: the file, unless it is the trash.
            if (!gone(error) || !existsSync(this.trashFile(""))) stuck ??= error;
          }
        }
        this.dropEntries(stayed);
        await nextTurn();
      }
      if (ours()) await this.walks.walk({ kind: "prune", root: cloudPath });
    }
    if (stuck) throw stuck;
    this.db.prepare("DELETE FROM leaving WHERE id = ?").run(folderId);
  }

  /** The folders a restart kept from reaching the trash, once the entries whose files had not moved yet are gone. One that is
   * still shared was never to leave. */
  leaving(): LeavingFolder[] {
    const shared = new Set(this.pcFolders().map((folder) => folder.id));
    const last = this.db.prepare("SELECT id FROM trash WHERE folder = ? ORDER BY rowid DESC LIMIT ?");
    const noted = this.notes().prepare("SELECT id, cloud_path AS cloudPath, stopped_at + 1 AS before FROM leaving").all() as unknown as LeavingFolder[];
    return noted.filter(({ id }) => {
      if (shared.has(id)) this.db.prepare("DELETE FROM leaving WHERE id = ?").run(id);
      else this.dropEntries((last.all(id, TRASHED_AT_ONCE) as Array<{ id: string }>).map((entry) => entry.id).filter((entry) => !existsSync(this.trashFile(entry))));
      return !shared.has(id);
    });
  }

  saveFolders(folders: SyncFolder[]): void {
    writeFileAtomic(join(this.syncDir(), "folders.json"), JSON.stringify(folders), { mode: 0o600 });
  }

  private async records(folder: SyncFolder): Promise<Map<string, SyncFile>> {
    const records = new Map<string, SyncFile>(), pause = slices();
    const read = this.db.prepare("SELECT path, size, mtime, sha256 FROM files WHERE folder = ? AND path > ? ORDER BY path");
    let after = "", rest: Promise<void> | undefined;
    do {
      rest = undefined;
      for (const row of read.iterate(folder.id, after) as Iterable<FileRow>) {
        records.set(row.path, { path: row.path, size: row.size, mtimeMs: row.mtime, sha256: row.sha256 });
        after = row.path;
        rest = pause();
        if (rest) break;
      }
      await rest;
    } while (rest);
    return records;
  }

  /** What `list` compares. Whoever changes files in the folder waits until this is done: a file replaced in between
   * would read as gone. */
  async look(folder: SyncFolder): Promise<FolderLook> {
    const walked = await this.walks.walk<WalkedFile>({ kind: "files", root: folder.cloudPath });
    return { walked, records: await this.records(folder) };
  }

  /** What a folder holds now. Rescans, and hashes only files whose size or modified time changed since last time. */
  async list(folder: SyncFolder, look?: FolderLook): Promise<SyncFile[]> {
    const { walked, records } = look ?? await this.look(folder);
    const files: SyncFile[] = [];
    let hashed: SyncFile[] = [], outdated: SyncFile[] = [], savedAt = this.now(), pause = slices();
    const save = () => {
      this.saveListed(folder, hashed, outdated);
      hashed = []; outdated = []; savedAt = this.now();
    };
    try {
      for (const met of walked.found) {
        await pause();
        const hit = records.get(met.path);
        records.delete(met.path);
        if (hit && hit.size === met.size && hit.mtimeMs === met.mtimeMs) { files.push(hit); continue; }
        if (hit) outdated.push(hit);
        const entry = stillThere(folder.cloudPath, met.path);
        if (!entry) continue;
        let sha256: string;
        try { sha256 = await sha256File(join(folder.cloudPath, ...entry.path.split("/"))); } catch (error) {
          if (gone(error)) continue;
          throw error;
        }
        const file = { ...entry, sha256 };
        hashed.push(file);
        files.push(file);
        if (this.now() - savedAt >= LISTING_SAVE_MS) save();
        pause = slices();
      }
      if (walked.failed) throw walkError(walked.failed);
      for (const left of records.values()) {
        if (outdated.length >= FORGOTTEN_AT_ONCE) { save(); await nextTurn(); }
        outdated.push(left);
      }
    } finally { save(); }
    return files;
  }

  /** The file at `path`, unless it is a link or has another name elsewhere. */
  private own(folder: SyncFolder, path: string) {
    const file = join(folder.cloudPath, ...path.split("/"));
    const stat = lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.nlink === 1 ? { file, stat } : null;
  }

  /** The file at `path` now, to read at most `size` bytes of; null when there is none or it is larger than `most`. `read` gives null for a file cut short. */
  upTo(folder: SyncFolder, path: string, most: number): { size: number; read: () => Promise<Buffer | null> } | null {
    const found = this.own(folder, path);
    if (!found || found.stat.size > most) return null;
    const { file, stat: { size } } = found;
    return { size, read: () => readBytes(file, size) };
  }

  /** The file at `path` now, hashed through the cache; null when there is none. */
  async current(folder: SyncFolder, path: string): Promise<SyncFile | null> {
    const found = this.own(folder, path);
    if (!found) return null;
    const { file, stat } = found;
    const row = this.db.prepare("SELECT path, size, mtime, sha256 FROM files WHERE folder = ? AND path = ?").get(folder.id, path) as FileRow | undefined;
    if (row && row.size === stat.size && row.mtime === stat.mtimeMs) return { path, size: stat.size, mtimeMs: stat.mtimeMs, sha256: row.sha256 };
    const current = { path, size: stat.size, mtimeMs: stat.mtimeMs, sha256: await sha256File(file) };
    this.remember(folder, current);
    return current;
  }

  remember(folder: SyncFolder, file: SyncFile): void {
    this.db.prepare("INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?, ?)").run(folder.id, file.path, file.size, file.mtimeMs, file.sha256);
  }

  forget(folder: SyncFolder, path: string): void {
    this.db.prepare("DELETE FROM files WHERE folder = ? AND path = ?").run(folder.id, path);
  }

  /** Keeps what a listing hashed, in one commit and never across an await. Other requests write rows while it hashes:
   * a row that is not the one the listing read stays, and a file that is not the one it hashed gets none. */
  private saveListed(folder: SyncFolder, hashed: SyncFile[], outdated: SyncFile[]): void {
    if (!hashed.length && !outdated.length) return;
    if (folder.kind === "pc" && !this.pcFolders().some(({ id }) => id === folder.id)) return;
    const drop = this.db.prepare("DELETE FROM files WHERE folder = ? AND path = ? AND size = ? AND mtime = ? AND sha256 = ?");
    const add = this.db.prepare("INSERT OR IGNORE INTO files VALUES (?, ?, ?, ?, ?)");
    this.db.exec("BEGIN");
    try {
      for (const file of outdated) drop.run(folder.id, file.path, file.size, file.mtimeMs, file.sha256);
      for (const file of hashed) {
        let stat: Stats | undefined;
        try { stat = fileStat(join(folder.cloudPath, ...file.path.split("/"))); } catch (error) { if (!noLonger(error)) throw error; }
        if (stat?.size === file.size && stat.mtimeMs === file.mtimeMs) add.run(folder.id, file.path, file.size, file.mtimeMs, file.sha256);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async bytesByKind(): Promise<{ pc: number; bot: number }> {
    const sum = this.db.prepare(`SELECT MAX(id) AS last, SUM(size) AS bytes, SUM(CASE WHEN bot THEN size ELSE 0 END) AS bot
      FROM (SELECT rowid AS id, size, substr(folder, 1, 4) = 'bot-' AS bot FROM files WHERE rowid > ? ORDER BY rowid LIMIT ?)`);
    let pc = 0, bot = 0;
    for (let after = 0;;) {
      const part = sum.get(after, SUMMED_AT_ONCE) as { last: number | null; bytes: number; bot: number };
      if (part.last === null) return { pc, bot };
      pc += part.bytes - part.bot;
      bot += part.bot;
      after = part.last;
      await nextTurn();
    }
  }

  toTrash(folder: SyncFolder, path: string, file: string): TrashEntry {
    const entry: TrashEntry = { id: randomUUID(), folderId: folder.id, path, size: lstatSync(file).size, deletedAt: this.now() };
    renameSync(file, this.trashFile(entry.id));
    this.db.prepare("INSERT INTO trash (id, folder, path, size, deleted_at, cloud_path) VALUES (?, ?, ?, ?, ?, ?)").run(entry.id, entry.folderId, entry.path, entry.size, entry.deletedAt, folder.cloudPath);
    this.forget(folder, path);
    return entry;
  }

  trash(): TrashEntry[] {
    return (this.db.prepare("SELECT * FROM trash ORDER BY deleted_at DESC, rowid DESC LIMIT 200").all() as TrashRow[]).map(trashEntryOf);
  }

  /** A deleted file, where it is kept, and the folder it came from (which may no longer sync, or be empty). */
  trashEntry(id: string): { entry: TrashEntry; file: string; cloudPath: string | null } | null {
    const row = this.db.prepare("SELECT * FROM trash WHERE id = ?").get(id) as TrashRow | undefined;
    return row ? { entry: trashEntryOf(row), file: this.trashFile(row.id), cloudPath: row.cloud_path } : null;
  }

  dropTrash(id: string): void {
    this.db.prepare("DELETE FROM trash WHERE id = ?").run(id);
    rmSync(this.trashFile(id), { force: true });
  }

  private dropEntries(ids: string[]): void {
    if (ids.length) this.db.prepare("DELETE FROM trash WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
  }

  /** Each file goes before its row: one left without a row would stay for ever. */
  async sweepTrash(): Promise<void> {
    const expired = this.db.prepare("SELECT id FROM trash WHERE deleted_at < ?").all(this.now() - TRASH_DAYS * 86_400_000) as Array<{ id: string }>;
    const pause = slices();
    let removed: string[] = [];
    for (const { id } of expired) {
      try { rmSync(this.trashFile(id), { force: true }); } catch { continue; }
      removed.push(id);
      const rest = pause();
      if (!rest) continue;
      this.dropEntries(removed);
      removed = [];
      await rest;
    }
    this.dropEntries(removed);
  }

  trashBytes(): number {
    return (this.db.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM trash").get() as { bytes: number }).bytes;
  }
}
