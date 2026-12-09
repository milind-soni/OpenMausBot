// Stage (b)/(c1) of docs/design/threads-in-sqlite.md: bots.json and groups.json written exactly as before (JsonRegistry,
// the only truth while unflipped), and after each successful write the threads whose text changed written to registry.db
// as rows (registry-rows.ts), compared in the background with memory (registry-verify.ts). Nothing reads the rows yet.
// At start the folder's state (folderState) is inspected BEFORE any switch is consulted: a flipped folder ignores
// OMB_THREAD_ROWS=off, ignores remote rowsOff, and is never retired by a refreshed remote flag.
import { readFileSync } from "node:fs";

import { fileText, foldIdentity, foldIdentitySliced, scanFileTexts, type OwnerText, type Sliced } from "./bots-text.ts";
import { DATA_DIR } from "./config.ts";
import { serverVersion } from "./environment.ts";
import { BOT_PERSISTENCE, BOTS_FILE, GROUPS_FILE, JsonRegistry, ROOM_PERSISTENCE, type RegistryDurability, type RegistryOwner, type RegistryStore } from "./registry-store.ts";
import { ROW_KIND, RowRegistry, type FileTexts, type RowCounts, type RowFile } from "./registry-rows.ts";
import { FlippedRegistry, type FlippedHealthCounts } from "./registry-flipped.ts";
import { settleFlippingAtStart } from "./registry-flipping.ts";
import { markRegistryCleanStop, readRegistryHistory, recordRegistryStart, summarizeRegistryHistory, type RegistryHistoryHealth } from "./registry-history.ts";
import { folderState, type RegistryFolderState } from "./registry-state.ts";
import { RowVerifier, type VerifyCounts } from "./registry-verify.ts";
import { saveLater } from "./save-batch.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import { checkNamedSave, checkRowsEqualFile } from "./thread-rows/checks.ts";
import { startThreadRowsFlagRefresh, threadRowsFlagStore } from "./thread-rows/flag.ts";
import { THREAD_ROWS_CHECK_ENV, threadRowsSwitch, type ThreadRowsSwitch } from "./thread-rows-switch.ts";
import { traceTasks } from "./thread-rows/trace.ts";

export type RegistryMemory = () => { bots: readonly BotRecord[]; groups: readonly GroupRecord[] };

const FILE_PATH: Record<RowFile, string> = { bots: BOTS_FILE, groups: GROUPS_FILE };
/** The whole pass a verifier repair asks for has its own key: it must not supersede, or be superseded by, a waiting
 * thread save. */
const REPAIR_PASS = `${BOTS_FILE}:rows-repair`;

export type ThreadRowsLayout = "json" | "flipping" | "rows" | "unknown";
export type ThreadRowsHealth = { mode: "off" | "shadow" | "flipped"; source: ThreadRowsSwitch["source"]; layout: ThreadRowsLayout; history: RegistryHistoryHealth; flipped?: FlippedHealthCounts } & Partial<RowCounts> & Partial<Omit<VerifyCounts, "lastPassAt" | "lastCleanAt">>;

export class DualRegistry extends JsonRegistry {
  readonly rows: RowRegistry;
  readonly verifier: RowVerifier;
  private readonly memory: RegistryMemory;
  private readonly checks: "" | "1" | "trace";
  private started = false;
  private readonly parsedFiles: Record<RowFile, boolean> = { bots: false, groups: false };
  /** Each file's owners' texts as last written, and their identity once asked for. */
  private readonly latest: Partial<Record<RowFile, { owners: readonly OwnerText[]; identity?: string }>> = {};
  private readonly dataDir: string;
  private readonly version: string;
  /** The identity of a file as read at load, until its first write. */
  private readonly loadedTexts: Partial<Record<RowFile, FileTexts | null>> = {};
  /** The raw file text as read at load, kept intact even after startup saves so load-compare always compares the as-read JSON. */
  private readonly initialLoadedRaw: Partial<Record<RowFile, string | undefined>> = {};
  private readonly initialLoadedTexts: Partial<Record<RowFile, FileTexts | null>> = {};
  private botsWrite: (() => void) | null = null;
  /** Files written this turn whose rows are not committed yet: one transaction for all of them, in a later turn. */
  private readonly owed = new Set<RowFile>();
  private flushQueued = false;
  /** A save routed through upsertThread(s) is running: in tests, its whole text must hold no thread change it did not
   * name (check 2). */
  private namedSave = false;

  constructor(memory: RegistryMemory, options: { dataDir?: string; version?: string; checks?: string } = {}) {
    super();
    this.memory = memory;
    const checks = options.checks ?? process.env[THREAD_ROWS_CHECK_ENV] ?? "";
    this.checks = checks === "trace" ? "trace" : checks === "1" ? "1" : "";
    const dataDir = options.dataDir ?? DATA_DIR;
    const version = options.version ?? serverVersion();
    this.dataDir = dataDir;
    this.version = version;
    this.rows = new RowRegistry(dataDir, { file: (file) => this.fileTexts(file), initialFile: (file) => this.initialFileTexts(file), parsed: (file) => this.parsedFiles[file] }, { version });
    this.verifier = new RowVerifier(this.rows, {
      memory: (file) => (file === "bots" ? this.memory().bots : this.memory().groups) as never,
      persistence: (file) => (file === "bots" ? BOT_PERSISTENCE : ROOM_PERSISTENCE) as never,
      pending: (file, ownerId, threadId) => (file === "bots" ? this.botsText : this.roomsText).isNamed(ownerId, threadId),
      latest: (file) => this.latest[file]?.owners,
      wholePass: (file) => { if (file === "bots" && this.botsWrite) saveLater(REPAIR_PASS, this.botsWrite); },
    }, { dataDir, version });
    this.rows.onLoadCompare = (outcome) => {
      recordRegistryStart(this.dataDir, { version: this.version, result: outcome.result, counts: outcome.counts });
    };
    this.rows.onReady = () => this.verifier.start();
    // A job (the start, a rebuild, a repair) deferred the flushes of its turns: what they owe goes now.
    this.rows.onSettled = () => { for (const file of ["bots", "groups"] as const) if (this.latest[file]) this.owed.add(file); this.queueFlush(); };
  }

  loadBots(): BotRecord[] {
    this.parsedFiles.bots = false;
    const bots = super.loadBots();
    this.parsedFiles.bots = Array.isArray(bots);
    this.initialLoadedRaw.bots = this.loaded.bots;
    delete this.initialLoadedTexts.bots;
    delete this.loadedTexts.bots;
    delete this.latest.bots;
    if (this.checks === "trace") traceTasks(bots);
    return bots;
  }

  loadGroups(): GroupRecord[] {
    this.parsedFiles.groups = false;
    const groups = super.loadGroups();
    this.parsedFiles.groups = Array.isArray(groups);
    this.initialLoadedRaw.groups = this.loaded.groups;
    delete this.initialLoadedTexts.groups;
    delete this.loadedTexts.groups;
    delete this.latest.groups;
    return groups;
  }

  /** Starts the rows: registry.db opened, backfilled or checked against the files, then the verifier. Called once the
   * server listens; never throws. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.botsText.dedupe = this.roomsText.dedupe = true;
    this.rows.start();
  }

  /** start, with its sliced work run to the end now (tests and the bench). */
  startNow(sliceMs?: number): void {
    this.start();
    this.rows.finishWork(sliceMs);
    this.flushRows();
  }

  /** Commits now what this turn's writes owe the rows (normally done in a later turn): one transaction for every file
   * written since the last flush. Never throws. */
  flushRows(): void {
    this.flushQueued = false;
    if (!this.owed.size) return;
    const files = [...this.owed];
    this.owed.clear();
    const entries = files.flatMap((file) => {
      const latest = this.latest[file];
      return latest ? [{ file, owners: latest.owners, identityOf: () => latest.identity ??= foldIdentity(latest.owners) }] : [];
    });
    let result: string;
    try {
      result = this.rows.flush(entries);
    } catch (error) {
      // The JSON is on disk: nothing of the rows may throw, and what they owe stays owed (held did not move).
      this.rows.unexpected(files, error);
      return;
    }
    if (result === "deferred") { for (const file of files) this.owed.add(file); return; }
    if (this.checks && result === "done" && this.rows.ready && !this.rows.snapshot().stale) {
      for (const { file, owners } of entries) {
        try {
          checkRowsEqualFile(this.rows, ROW_KIND[file], FILE_PATH[file], (file === "bots" ? BOT_PERSISTENCE : ROOM_PERSISTENCE) as never, fileText(owners));
        } catch (error) {
          // In a later turn there is no save to fail: the test setup fails the test from this list, and a fixture server
          // logs it.
          ((globalThis as { ombThreadRowsCheckFailures?: string[] }).ombThreadRowsCheckFailures ??= []).push((error as Error).message);
          console.error((error as Error).message);
        }
      }
    }
  }

  private queueFlush(): void {
    if (this.flushQueued || !this.owed.size) return;
    this.flushQueued = true;
    setImmediate(() => this.flushRows());
  }

  close(): void {
    this.flushRows();
    // Nothing queued before the close may open the database again after it (the maintenance flush holds it shut): what
    // is still owed is caught up by the start the next write triggers, which checks the rows against the files.
    this.owed.clear();
    this.verifier.stop();
    this.rows.close();
    if (this.started) markRegistryCleanStop(this.dataDir);
  }

  /** A newer Store took over (tests, a restart in process): this one's rows stop for good. */
  retire(): void {
    this.verifier.stop();
    this.rows.retire();
  }

  health(): Omit<ThreadRowsHealth, "mode" | "source" | "layout" | "history"> {
    const { lastPassAt: _lastPassAt, lastCleanAt: _lastCleanAt, ...verify } = this.verifier.counts;
    // Counts only: why the rows stopped (free text that can hold a path) stays in the log.
    const { reason: _reason, ...rows } = this.rows.snapshot();
    return { ...rows, ...verify };
  }

  writeBots(bots: readonly BotRecord[], current: boolean): void {
    if (this.checks && this.namedSave && current && this.botsText.canNarrow(bots)) checkNamedSave(this.botsText, bots, this.checks === "trace");
    super.writeBots(bots, current);
    if (this.checks === "trace" && current) traceTasks(bots);
  }

  protected written(file: RowFile, owners: readonly OwnerText[]): void {
    const latest: { owners: readonly OwnerText[]; identity?: string } = { owners };
    this.latest[file] = latest;
    this.loadedTexts[file] = null; // the file is this write's now; what was read at load is let go of
    if (!this.started) return;
    // Every write of this turn goes in one row transaction, after them (a turn's four bookkeeping saves are one commit).
    this.owed.add(file);
    this.queueFlush();
  }

  upsertThread(owner: RegistryOwner, threadId: string | undefined, durability: RegistryDurability, write: () => void): void {
    super.upsertThread(owner as never, threadId, durability as never, this.remember(owner, write));
  }

  upsertThreads(owner: RegistryOwner, threadIds: readonly string[] | undefined, durability: RegistryDurability, write: () => void): void {
    super.upsertThreads(owner as never, threadIds, durability as never, this.remember(owner, write));
  }

  /** Rooms are always written whole, so naming one changes nothing in its text: it marks the room's change as not on disk
   * yet (a batched room save that failed is retried by the next one), which the verifier skips. */
  protected name(owner: RegistryOwner, threadId: string | readonly string[] | undefined): void {
    super.name(owner, threadId);
    if (owner.kind === "group") this.roomsText.name(owner.id, threadId);
  }

  /** The file's text as this registry last wrote it (or read it), or undefined: what the rows follow. After a save that
   * failed just after its rename, the disk is ahead of it until the next write (atomic.ts OwnedFile). */
  writtenText(file: RowFile): string | undefined {
    const latest = this.latest[file];
    if (latest) return fileText(latest.owners);
    return this.loaded[file];
  }

  /** Keeps the Store's save of bots.json (for a repair's whole pass), and in tests marks the save as one that names what
   * it changed. */
  private remember(owner: RegistryOwner, write: () => void): () => void {
    if (owner.kind !== "bot") return write;
    this.botsWrite = write;
    if (!this.checks) return write;
    return () => {
      const was = this.namedSave;
      this.namedSave = true;
      try { write(); } finally { this.namedSave = was; }
    };
  }

  /** What the file held when read at load, in slices (never replaced by startup writes): used by load-compare. */
  private *initialFileTexts(file: RowFile): Sliced<FileTexts | undefined> {
    if (!(file in this.initialLoadedTexts)) {
      const text = this.initialLoadedRaw[file];
      let texts: FileTexts | null = null;
      try {
        if (text !== undefined) {
          const owners = yield* scanFileTexts(text);
          texts = { owners, identity: yield* foldIdentitySliced(owners) };
        }
      } catch {
        texts = null;
      }
      this.initialLoadedTexts[file] = texts;
    }
    return this.initialLoadedTexts[file] ?? undefined;
  }

  /** What the file holds now, in slices: the texts of its last write, else of the text read at load (scanned once). */
  private *fileTexts(file: RowFile): Sliced<FileTexts | undefined> {
    const latest = this.latest[file];
    if (latest) {
      const identity = latest.identity ?? (yield* foldIdentitySliced(latest.owners));
      latest.identity = identity;
      return { owners: latest.owners, identity };
    }
    if (!(file in this.loadedTexts)) {
      const text = this.loaded[file];
      let texts: FileTexts | null = null;
      try {
        if (text !== undefined) {
          const owners = yield* scanFileTexts(text);
          texts = { owners, identity: yield* foldIdentitySliced(owners) };
        }
      } catch {
        texts = null;
      }
      // A write while this ran made the file that write's: its texts are the ones to use.
      if (this.latest[file]) return yield* this.fileTexts(file);
      this.loadedTexts[file] = texts;
    }
    return this.loadedTexts[file] ?? undefined;
  }
}

let active: { registry: DualRegistry | null; flippedRegistry: FlippedRegistry | null; switch: ThreadRowsSwitch; flipped: boolean } | null = null;

/** The Store's registry: folder state is decided first, and the switch second (section 4 (b)/(c1)/(c2)). The newest
 * Store's is the one the server starts and reports. */
export function createRegistry(memory: RegistryMemory): RegistryStore {
  const version = serverVersion();
  active?.registry?.retire();
  active?.flippedRegistry?.retire();
  let state = folderState(DATA_DIR);
  // An unfinished flip that an older release wrote over goes back to the JSON (registry-flipping.ts); anything else
  // that says "flipped" is read from its rows.
  if (state.flipped && settleFlippingAtStart(DATA_DIR)) state = folderState(DATA_DIR);
  const decided = threadRowsSwitch({ version, remoteRowsOff: (v) => threadRowsFlagStore().rowsOff(v), flipped: state.flipped });
  if (state.flipped) {
    const flippedRegistry = new FlippedRegistry(memory, { dataDir: DATA_DIR });
    active = { registry: null, flippedRegistry, switch: decided, flipped: true };
    return flippedRegistry;
  }
  const registry = decided.mode === "shadow" ? new DualRegistry(memory, { version }) : null;
  active = { registry, flippedRegistry: null, switch: decided, flipped: false };
  return registry ?? new JsonRegistry();
}

/** After the server listens: the rows start in a later turn, never on the way to listening. */
export function startThreadRows(): void {
  const registry = active?.registry;
  // The remote switch is refreshed on its own timer too, so a server nobody opens still gets it; one that turns rows off
  // for this version stops them at once on an unflipped folder. Only while rows are on (the flag can only turn them off),
  // and never with OMB_DISABLE_ANNOUNCEMENTS, which stops every download of these files.
  if (registry && !threadRowsFlagStore().disabled) startThreadRowsFlagRefresh(threadRowsFlagStore, Math.random, applyThreadRowsSwitch);
  // A few seconds after listening, so the start misses the health probes of a fresh boot; its work is sliced anyway.
  if (registry) setTimeout(() => { if (active?.registry === registry) registry.start(); }, THREAD_ROWS_START_DELAY_MS).unref?.();
}

/** How long after listening the rows start. */
export const THREAD_ROWS_START_DELAY_MS = 5_000;

/** The switch read again (after the remote flag refreshed): if it now says off on an unflipped folder, the rows stop
 * for this run, without a restart. It never turns rows on in a running server, and never retires a flipped folder. */
export function applyThreadRowsSwitch(): void {
  if (!active?.registry) return;
  if (active.flipped || folderState(DATA_DIR).flipped) return;
  const decided = threadRowsSwitch({ version: serverVersion(), remoteRowsOff: (v) => threadRowsFlagStore().rowsOff(v), flipped: false });
  if (decided.mode !== "off") return;
  console.warn(`thread rows: switched off by the ${decided.source}; registry.db is let go of until a start with rows on`);
  active.registry.retire();
  active = { registry: null, flippedRegistry: null, switch: decided, flipped: false };
}

/** The maintenance flush and shutdown: registry.db is let go of (and opened again, checked, at the next save). */
export function closeThreadRows(): void {
  active?.registry?.close();
  active?.flippedRegistry?.close();
}

/** The health report's `threadRows` counts (cloud-health.ts), beside `dataFormat`. */
function summarizeLayout(state: RegistryFolderState): ThreadRowsLayout {
  if (state.db.kind === "ok") {
    if (state.db.layout === "rows") return "rows";
    if (state.db.layout === "flipping") return "flipping";
    if (!state.flipped) return "json";
  }
  if (state.flipped) return "rows";
  if (state.db.kind === "missing") return "json";
  return "unknown";
}

export function threadRowsHealth(): ThreadRowsHealth | null {
  if (!active) return null;
  const layout = summarizeLayout(folderState(DATA_DIR));
  const history = summarizeRegistryHistory(readRegistryHistory(DATA_DIR));
  if (active.flippedRegistry) {
    return { mode: "flipped", source: active.switch.source, layout, history, flipped: active.flippedRegistry.health() };
  }
  return { mode: active.switch.mode, source: active.switch.source, layout, history, ...active.registry?.health() };
}

/** Reads a file this module may have to compare with (tests). */
export const readRegistryFile = (file: RowFile): string => readFileSync(FILE_PATH[file], "utf8");

// The test setup lets go of registry.db after each test (Windows will not remove a folder holding an open database).
if (process.env.VITEST !== undefined) (globalThis as { ombCloseThreadRows?: () => void }).ombCloseThreadRows = closeThreadRows;

/** The newest Store's shadow rows registry, or null when rows are off or flipped (tests, the doctor). */
export const activeThreadRows = (): DualRegistry | null => active?.registry ?? null;

/** The newest Store's flipped registry, or null when the folder is unflipped (tests, the doctor). */
export const activeFlippedRegistry = (): FlippedRegistry | null => active?.flippedRegistry ?? null;
