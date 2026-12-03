// Row-based SQLite RegistryStore: stores each bot, room, and thread as its own row in WAL-mode registry.db so a single
// thread or bot change writes one ~400 B row instead of serializing, joining, writing, and fsyncing a multi-megabyte
// bots.json whole. Preserves the exact RegistryStore contract, legacy bots.json/groups.json import on first boot (and
// external restore/replacement), 0600 permissions, rollback semantics, and the botSafetyDigest security invariant.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { botSafetyDigest } from "./bot-safety-digest.ts";
import { DATA_DIR } from "./config.ts";
import {
  BOTS_FILE,
  GROUPS_FILE,
  JsonRegistry,
  persistedPin,
  type RegistryDurability,
  type RegistryOwner,
  type RegistryStore,
} from "./registry-store.ts";
import { batchSaves, saveLater, saveSoon, supersedeLaterSave } from "./save-batch.ts";
import type { BotRecord, GroupRecord, TaskRecord } from "./store.ts";

export const REGISTRY_DB_FILE = join(DATA_DIR, "registry.db");
/** Set to "sqlite" to store bots, rooms, and threads as rows in registry.db instead of rewriting bots.json whole. */
export const REGISTRY_STORAGE_ENV = "OMB_REGISTRY_STORAGE";

export function createRegistryStore(): RegistryStore {
  return process.env[REGISTRY_STORAGE_ENV]?.trim().toLowerCase() === "sqlite"
    ? new SqliteRegistry()
    : new JsonRegistry();
}

function tightenFile(file: string): void {
  if (process.platform === "win32") return;
  try {
    if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
  } catch {
  }
}

/** Signature of a legacy JSON file on disk, or null if absent. Used to detect an external restore/seed of bots.json. */
function fileSignature(file: string): string | null {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

/** Persisted bot fields excluding `tasks` (stored in `bot_threads`) and live state (`busy`, `activity`). */
export function persistedBotShell(bot: BotRecord): Record<string, unknown> {
  const { busy: _busy, activity: _activity, tasks: _tasks, ...shell } = bot;
  return shell;
}

/** Persisted thread fields excluding live state (`busy`, `activity`, `turnStartedAt`) and `pinned: false`. */
export function persistedTask(task: TaskRecord): TaskRecord {
  const { busy: _busy, activity: _activity, turnStartedAt: _turnStartedAt, ...rest } = task;
  return persistedPin(rest as TaskRecord);
}

/** Persisted room fields excluding `tasks` (stored in `group_threads`) and live turn state. */
function persistedGroupShell(group: GroupRecord): Record<string, unknown> {
  const { busyBotId: _busyBotId, turnStartedAt: _turnStartedAt, tasks: _tasks, ...shell } = group;
  return shell;
}

function persistedGroupTask(task: TaskRecord): TaskRecord {
  return persistedPin(task);
}

interface CachedShell {
  pos: number;
  hasTasks: number;
  json: string;
}

interface CachedThread {
  pos: number;
  json: string;
}

interface PreparedStatements {
  getMeta: StatementSync;
  setMeta: StatementSync;
  selectBots: StatementSync;
  selectBotThreads: StatementSync;
  upsertBot: StatementSync;
  deleteBot: StatementSync;
  upsertBotThread: StatementSync;
  deleteBotThread: StatementSync;
  deleteBotThreadsForBot: StatementSync;
  clearBots: StatementSync;
  clearBotThreads: StatementSync;
  selectGroups: StatementSync;
  selectGroupThreads: StatementSync;
  upsertGroup: StatementSync;
  deleteGroup: StatementSync;
  upsertGroupThread: StatementSync;
  deleteGroupThread: StatementSync;
  deleteGroupThreadsForGroup: StatementSync;
  clearGroups: StatementSync;
  clearGroupThreads: StatementSync;
}

const openRegistries = new Set<SqliteRegistry>();
let nextRegistryKeyId = 0;

/** Closes all open SqliteRegistry database handles (useful for clean shutdown or test teardown). */
export function closeSqliteRegistries(): void {
  for (const registry of Array.from(openRegistries)) registry.close();
}

export class SqliteRegistry implements RegistryStore {
  private readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private stmts: PreparedStatements | null = null;
  private readonly botsSaveKey: object;
  private readonly groupsSaveKey: object;
  private readonly botsLaterKey: string;

  // Bot row caches for O(1) narrowed updates and no-op skipping.
  private botsKnown = false;
  private botRefs: readonly BotRecord[] = [];
  private botIndexById = new Map<string, number>();
  private botDigests: string[] = [];
  private botShells = new Map<string, CachedShell>();
  private botThreads = new Map<string, Map<string, CachedThread>>();
  private botThreadOrders = new Map<string, string[]>();
  /** Dirty targets accumulated since the last committed bot write: `"*"` means shell or any thread; `Set` means specific threadIds. */
  private dirtyBots = new Map<string, Set<string> | "*">();
  private narrowing = false;

  // Group row caches for O(1) diffing.
  private groupsKnown = false;
  private groupShells = new Map<string, CachedShell>();
  private groupThreads = new Map<string, Map<string, CachedThread>>();

  constructor(dbPath = REGISTRY_DB_FILE) {
    this.dbPath = dbPath;
    this.botsSaveKey = { registry: this, kind: "bots" };
    this.groupsSaveKey = { registry: this, kind: "groups" };
    this.botsLaterKey = `${dbPath}:bots:${++nextRegistryKeyId}`;
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
      }
      this.db = null;
      this.stmts = null;
    }
    openRegistries.delete(this);
    this.forgetBots();
    this.forgetGroups();
  }

  private ensureDb(): { db: DatabaseSync; stmts: PreparedStatements } {
    if (this.db && this.stmts) {
      if (existsSync(this.dbPath)) return { db: this.db, stmts: this.stmts };
      // Underlying data directory was wiped/recreated (common in tests): reopen cleanly.
      this.close();
    }
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    if (!existsSync(this.dbPath)) closeSync(openSync(this.dbPath, "a", 0o600));
    tightenFile(this.dbPath);
    const db = new DatabaseSync(this.dbPath);
    db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 67108864; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384",
    );
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        position INTEGER NOT NULL,
        has_tasks INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bots_pos ON bots(position);
      CREATE TABLE IF NOT EXISTS bot_threads (
        bot_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (bot_id, thread_id)
      );
      CREATE INDEX IF NOT EXISTS bot_threads_bot_pos ON bot_threads(bot_id, position);
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        position INTEGER NOT NULL,
        has_tasks INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS groups_pos ON groups(position);
      CREATE TABLE IF NOT EXISTS group_threads (
        group_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (group_id, thread_id)
      );
      CREATE INDEX IF NOT EXISTS group_threads_group_pos ON group_threads(group_id, position);
    `);
    const stmts: PreparedStatements = {
      getMeta: db.prepare("SELECT value FROM meta WHERE key = ?"),
      setMeta: db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),
      selectBots: db.prepare("SELECT id, position, has_tasks, json FROM bots ORDER BY position ASC"),
      selectBotThreads: db.prepare("SELECT bot_id, thread_id, position, json FROM bot_threads ORDER BY bot_id ASC, position ASC"),
      upsertBot: db.prepare("INSERT OR REPLACE INTO bots (id, position, has_tasks, json) VALUES (?, ?, ?, ?)"),
      deleteBot: db.prepare("DELETE FROM bots WHERE id = ?"),
      upsertBotThread: db.prepare("INSERT OR REPLACE INTO bot_threads (bot_id, thread_id, position, json) VALUES (?, ?, ?, ?)"),
      deleteBotThread: db.prepare("DELETE FROM bot_threads WHERE bot_id = ? AND thread_id = ?"),
      deleteBotThreadsForBot: db.prepare("DELETE FROM bot_threads WHERE bot_id = ?"),
      clearBots: db.prepare("DELETE FROM bots"),
      clearBotThreads: db.prepare("DELETE FROM bot_threads"),
      selectGroups: db.prepare("SELECT id, position, has_tasks, json FROM groups ORDER BY position ASC"),
      selectGroupThreads: db.prepare("SELECT group_id, thread_id, position, json FROM group_threads ORDER BY group_id ASC, position ASC"),
      upsertGroup: db.prepare("INSERT OR REPLACE INTO groups (id, position, has_tasks, json) VALUES (?, ?, ?, ?)"),
      deleteGroup: db.prepare("DELETE FROM groups WHERE id = ?"),
      upsertGroupThread: db.prepare("INSERT OR REPLACE INTO group_threads (group_id, thread_id, position, json) VALUES (?, ?, ?, ?)"),
      deleteGroupThread: db.prepare("DELETE FROM group_threads WHERE group_id = ? AND thread_id = ?"),
      deleteGroupThreadsForGroup: db.prepare("DELETE FROM group_threads WHERE group_id = ?"),
      clearGroups: db.prepare("DELETE FROM groups"),
      clearGroupThreads: db.prepare("DELETE FROM group_threads"),
    };
    this.db = db;
    this.stmts = stmts;
    openRegistries.add(this);
    return { db, stmts };
  }

  private runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      throw error;
    }
  }

  private forgetBots(): void {
    this.botsKnown = false;
    this.botRefs = [];
    this.botIndexById.clear();
    this.botDigests = [];
    this.botShells.clear();
    this.botThreads.clear();
    this.botThreadOrders.clear();
  }

  private forgetGroups(): void {
    this.groupsKnown = false;
    this.groupShells.clear();
    this.groupThreads.clear();
  }

  private canNarrowBots(bots: readonly BotRecord[]): boolean {
    if (!this.botsKnown || bots.length !== this.botRefs.length) return false;
    for (let i = 0; i < bots.length; i++) if (bots[i] !== this.botRefs[i]) return false;
    return true;
  }

  private cacheBotsFromMemory(bots: readonly BotRecord[]): void {
    this.botRefs = bots.slice();
    this.botIndexById.clear();
    this.botDigests = new Array(bots.length);
    this.botShells.clear();
    this.botThreads.clear();
    this.botThreadOrders.clear();
    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i]!;
      this.botIndexById.set(bot.id, i);
      this.botDigests[i] = botSafetyDigest(bot);
      const hasTasks = Array.isArray(bot.tasks) ? 1 : 0;
      this.botShells.set(bot.id, { pos: i, hasTasks, json: JSON.stringify(persistedBotShell(bot)) });
      const threadsMap = new Map<string, CachedThread>();
      const order: string[] = [];
      if (bot.tasks) {
        for (let t = 0; t < bot.tasks.length; t++) {
          const task = bot.tasks[t]!;
          order.push(task.threadId);
          threadsMap.set(task.threadId, { pos: t, json: JSON.stringify(persistedTask(task)) });
        }
      }
      this.botThreads.set(bot.id, threadsMap);
      this.botThreadOrders.set(bot.id, order);
    }
    this.botsKnown = true;
    this.dirtyBots.clear();
  }

  loadBots(): BotRecord[] {
    supersedeLaterSave(this.botsLaterKey);
    const { db, stmts } = this.ensureDb();
    const ready = (stmts.getMeta.get("bots_ready") as { value?: string } | undefined)?.value === "1";
    const savedSig = (stmts.getMeta.get("bots_json_sig") as { value?: string } | undefined)?.value ?? "";
    const diskSig = fileSignature(BOTS_FILE);

    // Use SQLite unless not yet initialized OR bots.json was externally written/restored after our last import.
    if (ready && (diskSig === null || diskSig === savedSig)) {
      const botRows = stmts.selectBots.all() as Array<{ id: string; position: number; has_tasks: number; json: string }>;
      const threadRows = stmts.selectBotThreads.all() as Array<{ bot_id: string; thread_id: string; position: number; json: string }>;
      const threadsByBot = new Map<string, TaskRecord[]>();
      const cachedThreadsByBot = new Map<string, Map<string, CachedThread>>();
      const ordersByBot = new Map<string, string[]>();
      for (const row of threadRows) {
        let list = threadsByBot.get(row.bot_id);
        if (!list) {
          list = [];
          threadsByBot.set(row.bot_id, list);
        }
        list.push(JSON.parse(row.json) as TaskRecord);
        let cmap = cachedThreadsByBot.get(row.bot_id);
        if (!cmap) {
          cmap = new Map();
          cachedThreadsByBot.set(row.bot_id, cmap);
        }
        cmap.set(row.thread_id, { pos: row.position, json: row.json });
        let order = ordersByBot.get(row.bot_id);
        if (!order) {
          order = [];
          ordersByBot.set(row.bot_id, order);
        }
        order.push(row.thread_id);
      }

      const bots: BotRecord[] = new Array(botRows.length);
      this.botIndexById.clear();
      this.botDigests = new Array(botRows.length);
      this.botShells.clear();
      this.botThreads.clear();
      this.botThreadOrders.clear();
      for (let i = 0; i < botRows.length; i++) {
        const row = botRows[i]!;
        const shell = JSON.parse(row.json) as BotRecord;
        const bot = row.has_tasks ? ({ ...shell, tasks: threadsByBot.get(row.id) ?? [] } as BotRecord) : shell;
        bots[i] = bot;
        this.botIndexById.set(row.id, i);
        this.botDigests[i] = botSafetyDigest(bot);
        this.botShells.set(row.id, { pos: row.position, hasTasks: row.has_tasks, json: row.json });
        this.botThreads.set(row.id, cachedThreadsByBot.get(row.id) ?? new Map());
        this.botThreadOrders.set(row.id, ordersByBot.get(row.id) ?? []);
      }
      this.botRefs = bots.slice();
      this.botsKnown = true;
      this.dirtyBots.clear();
      return bots;
    }

    // Legacy migration / external bots.json restore: missing or corrupt file throws so Store never treats
    // unreadable state as "every bot was deleted".
    tightenFile(BOTS_FILE);
    const text = readFileSync(BOTS_FILE, "utf8");
    const parsed = JSON.parse(text) as BotRecord[];
    if (!Array.isArray(parsed)) throw new Error("bots.json must contain a JSON array");
    const sigAfterRead = fileSignature(BOTS_FILE) ?? "";
    this.runInTransaction(db, () => {
      stmts.clearBotThreads.run();
      stmts.clearBots.run();
      for (let i = 0; i < parsed.length; i++) {
        const bot = parsed[i]!;
        const hasTasks = Array.isArray(bot.tasks) ? 1 : 0;
        stmts.upsertBot.run(bot.id, i, hasTasks, JSON.stringify(persistedBotShell(bot)));
        if (bot.tasks) {
          for (let t = 0; t < bot.tasks.length; t++) {
            const task = bot.tasks[t]!;
            stmts.upsertBotThread.run(bot.id, task.threadId, t, JSON.stringify(persistedTask(task)));
          }
        }
      }
      stmts.setMeta.run("bots_ready", "1");
      stmts.setMeta.run("bots_json_sig", sigAfterRead);
    });
    this.cacheBotsFromMemory(parsed);
    return parsed;
  }

  loadGroups(): GroupRecord[] {
    const { db, stmts } = this.ensureDb();
    const ready = (stmts.getMeta.get("groups_ready") as { value?: string } | undefined)?.value === "1";
    const savedSig = (stmts.getMeta.get("groups_json_sig") as { value?: string } | undefined)?.value ?? "";
    const diskSig = fileSignature(GROUPS_FILE);

    if (ready && (diskSig === null || diskSig === savedSig)) {
      const groupRows = stmts.selectGroups.all() as Array<{ id: string; position: number; has_tasks: number; json: string }>;
      const threadRows = stmts.selectGroupThreads.all() as Array<{ group_id: string; thread_id: string; position: number; json: string }>;
      const threadsByGroup = new Map<string, TaskRecord[]>();
      this.groupShells.clear();
      this.groupThreads.clear();
      for (const row of threadRows) {
        let list = threadsByGroup.get(row.group_id);
        if (!list) {
          list = [];
          threadsByGroup.set(row.group_id, list);
        }
        list.push(JSON.parse(row.json) as TaskRecord);
        let cmap = this.groupThreads.get(row.group_id);
        if (!cmap) {
          cmap = new Map();
          this.groupThreads.set(row.group_id, cmap);
        }
        cmap.set(row.thread_id, { pos: row.position, json: row.json });
      }
      const groups: GroupRecord[] = new Array(groupRows.length);
      for (let i = 0; i < groupRows.length; i++) {
        const row = groupRows[i]!;
        const shell = JSON.parse(row.json) as GroupRecord;
        groups[i] = row.has_tasks ? ({ ...shell, tasks: threadsByGroup.get(row.id) ?? [] } as GroupRecord) : shell;
        this.groupShells.set(row.id, { pos: row.position, hasTasks: row.has_tasks, json: row.json });
        if (!this.groupThreads.has(row.id)) this.groupThreads.set(row.id, new Map());
      }
      this.groupsKnown = true;
      return groups;
    }

    tightenFile(GROUPS_FILE);
    const text = readFileSync(GROUPS_FILE, "utf8");
    const parsed = JSON.parse(text) as GroupRecord[];
    if (!Array.isArray(parsed)) throw new Error("groups.json must contain a JSON array");
    const sigAfterRead = fileSignature(GROUPS_FILE) ?? "";
    this.runInTransaction(db, () => {
      stmts.clearGroupThreads.run();
      stmts.clearGroups.run();
      for (let i = 0; i < parsed.length; i++) {
        const group = parsed[i]!;
        const hasTasks = Array.isArray(group.tasks) ? 1 : 0;
        stmts.upsertGroup.run(group.id, i, hasTasks, JSON.stringify(persistedGroupShell(group)));
        if (group.tasks) {
          for (let t = 0; t < group.tasks.length; t++) {
            const task = group.tasks[t]!;
            stmts.upsertGroupThread.run(group.id, task.threadId, t, JSON.stringify(persistedGroupTask(task)));
          }
        }
      }
      stmts.setMeta.run("groups_ready", "1");
      stmts.setMeta.run("groups_json_sig", sigAfterRead);
    });
    this.cacheGroupsFromMemory(parsed);
    return parsed;
  }

  private cacheGroupsFromMemory(groups: readonly GroupRecord[]): void {
    this.groupShells.clear();
    this.groupThreads.clear();
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!;
      const hasTasks = Array.isArray(group.tasks) ? 1 : 0;
      this.groupShells.set(group.id, { pos: i, hasTasks, json: JSON.stringify(persistedGroupShell(group)) });
      const cmap = new Map<string, CachedThread>();
      if (group.tasks) {
        for (let t = 0; t < group.tasks.length; t++) {
          const task = group.tasks[t]!;
          cmap.set(task.threadId, { pos: t, json: JSON.stringify(persistedGroupTask(task)) });
        }
      }
      this.groupThreads.set(group.id, cmap);
    }
    this.groupsKnown = true;
  }

  writeBots(bots: readonly BotRecord[], current: boolean): void {
    const narrow = this.narrowing && current && this.canNarrowBots(bots);
    this.narrowing = false;
    const { db, stmts } = this.ensureDb();

    if (narrow) {
      this.writeBotsNarrowed(db, stmts, bots);
      return;
    }

    this.writeBotsFull(db, stmts, bots, current);
  }

  /** Fast O(dirty rows) path: serializes and writes only the dirty threads/bots (plus any bot whose safety digest moved). */
  private writeBotsNarrowed(db: DatabaseSync, stmts: PreparedStatements, bots: readonly BotRecord[]): void {
    // Preserve the exact security invariant: any in-place permission change on any unnamed bot is caught immediately.
    const nextDigests = new Array<string>(bots.length);
    for (let i = 0; i < bots.length; i++) {
      const digest = botSafetyDigest(bots[i]!);
      nextDigests[i] = digest;
      if (digest !== this.botDigests[i]) {
        this.dirtyBots.set(bots[i]!.id, "*");
      }
    }

    const shellUpserts: Array<{ id: string; pos: number; hasTasks: number; json: string }> = [];
    const threadUpserts: Array<{ botId: string; threadId: string; pos: number; json: string }> = [];
    const threadDeletes: Array<{ botId: string; threadId: string }> = [];
    const updatedOrders: Array<{ botId: string; order: string[] }> = [];

    for (const [botId, target] of this.dirtyBots) {
      const pos = this.botIndexById.get(botId);
      if (pos === undefined) continue;
      const bot = bots[pos]!;
      const cachedThreads = this.botThreads.get(botId)!;
      const cachedOrder = this.botThreadOrders.get(botId)!;

      let needFullBot = target === "*";
      if (!needFullBot) {
        const tasks = bot.tasks;
        if (!Array.isArray(tasks) || tasks.length !== cachedOrder.length) {
          needFullBot = true;
        } else {
          for (const threadId of target) {
            const cached = cachedThreads.get(threadId);
            if (!cached || tasks[cached.pos]?.threadId !== threadId) {
              needFullBot = true;
              break;
            }
          }
        }
      }

      if (!needFullBot) {
        // Pure O(1) single-thread upsert path: checks the ~300 B bot shell (e.g. bot.unread / active-thread mirror)
        // and touches ONLY the targeted thread row(s) without serializing any untouched threads!
        const hasTasks = 1;
        const shellJson = JSON.stringify(persistedBotShell(bot));
        const cachedShell = this.botShells.get(botId);
        if (!cachedShell || cachedShell.pos !== pos || cachedShell.hasTasks !== hasTasks || cachedShell.json !== shellJson) {
          shellUpserts.push({ id: botId, pos, hasTasks, json: shellJson });
        }
        const tasks = bot.tasks!;
        for (const threadId of target as Set<string>) {
          const cached = cachedThreads.get(threadId)!;
          const json = JSON.stringify(persistedTask(tasks[cached.pos]!));
          if (json !== cached.json) {
            threadUpserts.push({ botId, threadId, pos: cached.pos, json });
          }
        }
      } else {
        // Bot shell and/or its thread list changed: diff this single bot only.
        const hasTasks = Array.isArray(bot.tasks) ? 1 : 0;
        const shellJson = JSON.stringify(persistedBotShell(bot));
        const cachedShell = this.botShells.get(botId);
        if (!cachedShell || cachedShell.pos !== pos || cachedShell.hasTasks !== hasTasks || cachedShell.json !== shellJson) {
          shellUpserts.push({ id: botId, pos, hasTasks, json: shellJson });
        }
        const seen = new Set<string>();
        const nextOrder: string[] = [];
        if (bot.tasks) {
          for (let t = 0; t < bot.tasks.length; t++) {
            const task = bot.tasks[t]!;
            const tid = task.threadId;
            seen.add(tid);
            nextOrder.push(tid);
            const json = JSON.stringify(persistedTask(task));
            const prev = cachedThreads.get(tid);
            if (!prev || prev.pos !== t || prev.json !== json) {
              threadUpserts.push({ botId, threadId: tid, pos: t, json });
            }
          }
        }
        for (const tid of cachedThreads.keys()) {
          if (!seen.has(tid)) threadDeletes.push({ botId, threadId: tid });
        }
        updatedOrders.push({ botId, order: nextOrder });
      }
    }

    if (shellUpserts.length || threadUpserts.length || threadDeletes.length) {
      try {
        this.runInTransaction(db, () => {
          for (const row of shellUpserts) stmts.upsertBot.run(row.id, row.pos, row.hasTasks, row.json);
          for (const del of threadDeletes) stmts.deleteBotThread.run(del.botId, del.threadId);
          for (const row of threadUpserts) stmts.upsertBotThread.run(row.botId, row.threadId, row.pos, row.json);
        });
      } catch (error) {
        this.forgetBots();
        throw error;
      }

      // Commit cache updates for touched rows only.
      for (const row of shellUpserts) {
        this.botShells.set(row.id, { pos: row.pos, hasTasks: row.hasTasks, json: row.json });
      }
      for (const del of threadDeletes) {
        this.botThreads.get(del.botId)?.delete(del.threadId);
      }
      for (const row of threadUpserts) {
        let cmap = this.botThreads.get(row.botId);
        if (!cmap) {
          cmap = new Map();
          this.botThreads.set(row.botId, cmap);
        }
        cmap.set(row.threadId, { pos: row.pos, json: row.json });
      }
      for (const { botId, order } of updatedOrders) {
        this.botThreadOrders.set(botId, order);
      }
    }

    this.botDigests = nextDigests;
    this.dirtyBots.clear();
    supersedeLaterSave(this.botsLaterKey);
  }

  /** Full synchronization (bot created/deleted/reordered, non-live list, or first write). Still diffs rows when known. */
  private writeBotsFull(db: DatabaseSync, stmts: PreparedStatements, bots: readonly BotRecord[], current: boolean): void {
    const nextShells = new Map<string, CachedShell>();
    const nextThreads = new Map<string, Map<string, CachedThread>>();
    const nextOrders = new Map<string, string[]>();
    const nextDigests = new Array<string>(bots.length);
    const nextIndex = new Map<string, number>();

    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i]!;
      nextIndex.set(bot.id, i);
      nextDigests[i] = botSafetyDigest(bot);
      const hasTasks = Array.isArray(bot.tasks) ? 1 : 0;
      nextShells.set(bot.id, { pos: i, hasTasks, json: JSON.stringify(persistedBotShell(bot)) });
      const cmap = new Map<string, CachedThread>();
      const order: string[] = [];
      if (bot.tasks) {
        for (let t = 0; t < bot.tasks.length; t++) {
          const task = bot.tasks[t]!;
          order.push(task.threadId);
          cmap.set(task.threadId, { pos: t, json: JSON.stringify(persistedTask(task)) });
        }
      }
      nextThreads.set(bot.id, cmap);
      nextOrders.set(bot.id, order);
    }

    try {
      if (this.botsKnown) {
        // Diff against cached state: touch only added/removed/changed/repositioned rows.
        const botDeletes: string[] = [];
        for (const id of this.botShells.keys()) {
          if (!nextShells.has(id)) botDeletes.push(id);
        }
        const shellUpserts: Array<{ id: string; shell: CachedShell }> = [];
        const threadDeletes: Array<{ botId: string; threadId: string }> = [];
        const threadUpserts: Array<{ botId: string; threadId: string; row: CachedThread }> = [];

        for (const [id, shell] of nextShells) {
          const prev = this.botShells.get(id);
          if (!prev || prev.pos !== shell.pos || prev.hasTasks !== shell.hasTasks || prev.json !== shell.json) {
            shellUpserts.push({ id, shell });
          }
          const prevThreads = this.botThreads.get(id);
          const nextMap = nextThreads.get(id)!;
          if (prevThreads) {
            for (const tid of prevThreads.keys()) {
              if (!nextMap.has(tid)) threadDeletes.push({ botId: id, threadId: tid });
            }
          }
          for (const [tid, row] of nextMap) {
            const prevRow = prevThreads?.get(tid);
            if (!prevRow || prevRow.pos !== row.pos || prevRow.json !== row.json) {
              threadUpserts.push({ botId: id, threadId: tid, row });
            }
          }
        }

        if (botDeletes.length || shellUpserts.length || threadDeletes.length || threadUpserts.length) {
          this.runInTransaction(db, () => {
            for (const id of botDeletes) {
              stmts.deleteBotThreadsForBot.run(id);
              stmts.deleteBot.run(id);
            }
            for (const { id, shell } of shellUpserts) {
              stmts.upsertBot.run(id, shell.pos, shell.hasTasks, shell.json);
            }
            for (const del of threadDeletes) {
              stmts.deleteBotThread.run(del.botId, del.threadId);
            }
            for (const { botId, threadId, row } of threadUpserts) {
              stmts.upsertBotThread.run(botId, threadId, row.pos, row.json);
            }
            stmts.setMeta.run("bots_ready", "1");
          });
        }
      } else {
        // Cache unknown (fresh DB or after failed write / non-live list): rewrite tables cleanly in one transaction.
        this.runInTransaction(db, () => {
          stmts.clearBotThreads.run();
          stmts.clearBots.run();
          for (const [id, shell] of nextShells) {
            stmts.upsertBot.run(id, shell.pos, shell.hasTasks, shell.json);
            const cmap = nextThreads.get(id)!;
            for (const [tid, row] of cmap) {
              stmts.upsertBotThread.run(id, tid, row.pos, row.json);
            }
          }
          stmts.setMeta.run("bots_ready", "1");
        });
      }
    } catch (error) {
      this.forgetBots();
      throw error;
    }

    if (current) {
      this.botRefs = bots.slice();
      this.botIndexById = nextIndex;
      this.botDigests = nextDigests;
      this.botShells = nextShells;
      this.botThreads = nextThreads;
      this.botThreadOrders = nextOrders;
      this.botsKnown = true;
      this.dirtyBots.clear();
      supersedeLaterSave(this.botsLaterKey);
    } else {
      this.forgetBots();
    }
  }

  writeGroups(groups: readonly GroupRecord[]): void {
    const { db, stmts } = this.ensureDb();
    const nextShells = new Map<string, CachedShell>();
    const nextThreads = new Map<string, Map<string, CachedThread>>();
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!;
      const hasTasks = Array.isArray(group.tasks) ? 1 : 0;
      nextShells.set(group.id, { pos: i, hasTasks, json: JSON.stringify(persistedGroupShell(group)) });
      const cmap = new Map<string, CachedThread>();
      if (group.tasks) {
        for (let t = 0; t < group.tasks.length; t++) {
          const task = group.tasks[t]!;
          cmap.set(task.threadId, { pos: t, json: JSON.stringify(persistedGroupTask(task)) });
        }
      }
      nextThreads.set(group.id, cmap);
    }

    try {
      if (this.groupsKnown) {
        const groupDeletes: string[] = [];
        for (const id of this.groupShells.keys()) {
          if (!nextShells.has(id)) groupDeletes.push(id);
        }
        const shellUpserts: Array<{ id: string; shell: CachedShell }> = [];
        const threadDeletes: Array<{ groupId: string; threadId: string }> = [];
        const threadUpserts: Array<{ groupId: string; threadId: string; row: CachedThread }> = [];

        for (const [id, shell] of nextShells) {
          const prev = this.groupShells.get(id);
          if (!prev || prev.pos !== shell.pos || prev.hasTasks !== shell.hasTasks || prev.json !== shell.json) {
            shellUpserts.push({ id, shell });
          }
          const prevThreads = this.groupThreads.get(id);
          const nextMap = nextThreads.get(id)!;
          if (prevThreads) {
            for (const tid of prevThreads.keys()) {
              if (!nextMap.has(tid)) threadDeletes.push({ groupId: id, threadId: tid });
            }
          }
          for (const [tid, row] of nextMap) {
            const prevRow = prevThreads?.get(tid);
            if (!prevRow || prevRow.pos !== row.pos || prevRow.json !== row.json) {
              threadUpserts.push({ groupId: id, threadId: tid, row });
            }
          }
        }

        if (groupDeletes.length || shellUpserts.length || threadDeletes.length || threadUpserts.length) {
          this.runInTransaction(db, () => {
            for (const id of groupDeletes) {
              stmts.deleteGroupThreadsForGroup.run(id);
              stmts.deleteGroup.run(id);
            }
            for (const { id, shell } of shellUpserts) {
              stmts.upsertGroup.run(id, shell.pos, shell.hasTasks, shell.json);
            }
            for (const del of threadDeletes) {
              stmts.deleteGroupThread.run(del.groupId, del.threadId);
            }
            for (const { groupId, threadId, row } of threadUpserts) {
              stmts.upsertGroupThread.run(groupId, threadId, row.pos, row.json);
            }
            stmts.setMeta.run("groups_ready", "1");
          });
        }
      } else {
        this.runInTransaction(db, () => {
          stmts.clearGroupThreads.run();
          stmts.clearGroups.run();
          for (const [id, shell] of nextShells) {
            stmts.upsertGroup.run(id, shell.pos, shell.hasTasks, shell.json);
            const cmap = nextThreads.get(id)!;
            for (const [tid, row] of cmap) {
              stmts.upsertGroupThread.run(id, tid, row.pos, row.json);
            }
          }
          stmts.setMeta.run("groups_ready", "1");
        });
      }
    } catch (error) {
      this.forgetGroups();
      throw error;
    }

    this.groupShells = nextShells;
    this.groupThreads = nextThreads;
    this.groupsKnown = true;
  }

  private markBotDirty(botId: string, threadId: string | undefined): void {
    if (threadId === undefined) {
      this.dirtyBots.set(botId, "*");
      return;
    }
    const existing = this.dirtyBots.get(botId);
    if (existing === "*") return;
    if (existing) {
      existing.add(threadId);
    } else {
      this.dirtyBots.set(botId, new Set([threadId]));
    }
  }

  upsertThread(
    owner: RegistryOwner & { kind: "bot" },
    threadId: string | undefined,
    durability: RegistryDurability,
    write: () => void,
  ): void;
  upsertThread(
    owner: RegistryOwner & { kind: "group" },
    threadId: string | undefined,
    durability: Exclude<RegistryDurability, "later">,
    write: () => void,
  ): void;
  upsertThread(
    owner: RegistryOwner,
    threadId: string | undefined,
    durability: RegistryDurability,
    write: () => void,
  ): void {
    if (owner.kind === "bot") {
      this.markBotDirty(owner.id, threadId);
      const narrowedWrite = () => this.narrowed(write);
      if (durability === "pass") saveSoon(this.botsSaveKey, narrowedWrite);
      else if (durability === "later") saveLater(this.botsLaterKey, narrowedWrite);
      else narrowedWrite();
      return;
    }
    if (durability === "pass") saveSoon(this.groupsSaveKey, write);
    else write();
  }

  private narrowed(write: () => void): void {
    this.narrowing = true;
    try {
      write();
    } finally {
      this.narrowing = false;
    }
  }

  changedInPlace(owner: RegistryOwner): void {
    if (owner.kind === "bot") this.dirtyBots.set(owner.id, "*");
  }

  deleteOwner(_owner: RegistryOwner, write: () => void): void {
    write();
  }

  batch<T>(run: () => T): T {
    return batchSaves(run);
  }
}
