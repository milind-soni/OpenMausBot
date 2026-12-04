// SQLite engine for RuntimeStore.
// Uses node:sqlite DatabaseSync wrapped in a FIFO mutex so every operation
// (reads included) is serialised.  Nested transactions use SQLite savepoints.
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { timeBlocking } from "../perf/loop-stalls.ts";
import { TERMINAL, type Assignment, type AssignmentEvent, type EventKind, type InboxItem, type Owner } from "./types.ts";
import { readAssignment, readEvent, readInbox, toJson } from "./store-shared.ts";

const terminalList = TERMINAL.map(s => `'${s}'`).join(", ");
const LIVE = `status NOT IN (${terminalList})`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS assignments (
    id TEXT PRIMARY KEY,
    root_id TEXT NOT NULL,
    parent_id TEXT,
    status TEXT NOT NULL,
    requester_thread_id TEXT,
    requester_run_id TEXT,
    assignee_bot_id TEXT NOT NULL,
    assignee_thread_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assignments_root ON assignments(root_id);
  CREATE INDEX IF NOT EXISTS assignments_parent ON assignments(parent_id);
  CREATE INDEX IF NOT EXISTS assignments_status ON assignments(status);
  CREATE INDEX IF NOT EXISTS assignments_requester_thread ON assignments(requester_thread_id);
  CREATE INDEX IF NOT EXISTS assignments_requester_run ON assignments(requester_run_id);
  CREATE INDEX IF NOT EXISTS assignments_assignee ON assignments(assignee_bot_id, assignee_thread_id);
  CREATE INDEX IF NOT EXISTS assignments_assignee_thread ON assignments(assignee_thread_id, created_at);
  CREATE INDEX IF NOT EXISTS assignments_live ON assignments(created_at) WHERE ${LIVE};
  CREATE TABLE IF NOT EXISTS assignment_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assignment_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS assignment_events_assignment ON assignment_events(assignment_id, id);
  CREATE TABLE IF NOT EXISTS inbox (
    id TEXT PRIMARY KEY,
    owner_bot_id TEXT,
    owner_thread_id TEXT,
    owner_run_id TEXT,
    assignment_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS inbox_thread ON inbox(owner_thread_id, delivered_at);
  CREATE INDEX IF NOT EXISTS inbox_run ON inbox(owner_run_id, delivered_at);
  CREATE INDEX IF NOT EXISTS inbox_assignment ON inbox(assignment_id);
`;

type Row = Record<string, unknown>;

export interface SqliteStoreOptions {
  kind: "sqlite";
  path: string;
}

/** Mutex that serialises every store operation (reads included). */
class FifoMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.locked) {
      this.locked = true;
      try {
        return await fn();
      } finally {
        this.locked = false;
        this.drain();
      }
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push(async () => {
        this.locked = true;
        try {
          resolve(await fn());
        } catch (e) {
          reject(e);
        } finally {
          this.locked = false;
          this.drain();
        }
      });
    });
  }

  private drain(): void {
    if (this.queue.length > 0 && !this.locked) {
      const next = this.queue.shift()!;
      next();
    }
  }
}

export function openSqliteStore(options: SqliteStoreOptions) {
  const { path } = options;
  const memory = path === ":memory:";
  if (!memory) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    try { chmodSync(path, 0o600); } catch {}
  }
  const db = new DatabaseSync(path);
  if (!memory) {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA journal_size_limit = 67108864");
    db.exec("PRAGMA temp_store = MEMORY");
  }
  db.exec(SCHEMA);

  const mutex = new FifoMutex();

  const statements = {
    get: db.prepare("SELECT id, json FROM assignments WHERE id = ?"),
    children: db.prepare("SELECT id, json FROM assignments WHERE parent_id = ? ORDER BY created_at, rowid"),
    insert: db.prepare(`INSERT INTO assignments (id, root_id, parent_id, status, requester_thread_id, requester_run_id,
      assignee_bot_id, assignee_thread_id, created_at, finished_at, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    update: db.prepare(`UPDATE assignments SET root_id = ?, parent_id = ?, status = ?, requester_thread_id = ?,
      requester_run_id = ?, assignee_bot_id = ?, assignee_thread_id = ?, created_at = ?, finished_at = ?, json = ? WHERE id = ?`),
    event: db.prepare("INSERT INTO assignment_events (assignment_id, at, kind, detail) VALUES (?, ?, ?, ?)"),
    events: db.prepare("SELECT id, assignment_id, at, kind, detail FROM assignment_events WHERE assignment_id = ? ORDER BY id"),
    addInbox: db.prepare(`INSERT INTO inbox (id, owner_bot_id, owner_thread_id, owner_run_id, assignment_id, kind, created_at, delivered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    deliver: db.prepare("UPDATE inbox SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL"),
    prunable: db.prepare(`SELECT id FROM assignments r WHERE r.parent_id IS NULL AND r.status IN (${terminalList})
      AND r.finished_at IS NOT NULL AND r.finished_at < ?
      AND NOT EXISTS (SELECT 1 FROM assignments c WHERE c.root_id = r.id AND c.status NOT IN (${terminalList}))`),
    pruneEvents: db.prepare("DELETE FROM assignment_events WHERE assignment_id IN (SELECT id FROM assignments WHERE root_id = ?)"),
    pruneInbox: db.prepare("DELETE FROM inbox WHERE assignment_id IN (SELECT id FROM assignments WHERE root_id = ?)"),
    pruneRows: db.prepare("DELETE FROM assignments WHERE root_id = ?"),
  };

  const columns = (a: Assignment): SQLInputValue[] => [
    a.rootId, a.parentId ?? null, a.status, a.requester.threadId ?? null, a.requester.runId ?? null,
    a.assignee.botId, a.assignee.destination.threadId, a.createdAt, a.finishedAt ?? null, toJson(a),
  ];

  const writeEvent = (id: string, event: { kind: EventKind; detail?: string; at?: number }) => {
    statements.event.run(id, event.at ?? Date.now(), event.kind, event.detail ?? null);
  };

  let closed = false;
  let closeRequested = false;
  let closeResolve: (() => void) | null = null;

  const store = {
    path,
    kind: "sqlite" as const,

    async get(id: string): Promise<Assignment | undefined> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        const row = statements.get.get(id) as Row | undefined;
        return row ? readAssignment(row) : undefined;
      });
    },

    async children(id: string): Promise<Assignment[]> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        return (statements.children.all(id) as Row[]).map(readAssignment);
      });
    },

    async root(id: string): Promise<Assignment | undefined> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        const row = statements.get.get(id) as Row | undefined;
        if (!row) return undefined;
        const a = readAssignment(row);
        if (a.rootId === a.id) return a;
        const rootRow = statements.get.get(a.rootId) as Row | undefined;
        return rootRow ? readAssignment(rootRow) : undefined;
      });
    },

    async all(filter: {
      rootId?: string; nonTerminal?: boolean; ownerThreadId?: string;
      assignee?: { botId: string; threadId: string }; assigneeThreadId?: string;
      roots?: boolean; openSince?: number;
    } = {}): Promise<Assignment[]> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        const where: string[] = [];
        const params: SQLInputValue[] = [];
        if (filter.rootId !== undefined) { where.push("root_id = ?"); params.push(filter.rootId); }
        if (filter.nonTerminal) where.push(LIVE);
        if (filter.ownerThreadId !== undefined) { where.push("requester_thread_id = ?"); params.push(filter.ownerThreadId); }
        if (filter.assignee !== undefined) {
          where.push("assignee_bot_id = ? AND assignee_thread_id = ?");
          params.push(filter.assignee.botId, filter.assignee.threadId);
        }
        if (filter.assigneeThreadId !== undefined) { where.push("assignee_thread_id = ?"); params.push(filter.assigneeThreadId); }
        if (filter.roots) where.push("parent_id IS NULL");
        if (filter.openSince !== undefined) { where.push("(finished_at IS NULL OR finished_at >= ?)"); params.push(filter.openSince); }
        const sql = `SELECT id, json FROM assignments${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, rowid`;
        return timeBlocking("runtimeReads", () => (db.prepare(sql).all(...params) as Row[]).map(readAssignment));
      });
    },

    async insert(a: Assignment, event: { kind: EventKind; detail?: string; at?: number }): Promise<void> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        statements.insert.run(a.id, ...columns(a));
        writeEvent(a.id, event);
      });
    },

    async update(a: Assignment, event?: { kind: EventKind; detail?: string; at?: number }): Promise<void> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        const changes = statements.update.run(...columns(a), a.id).changes;
        if (changes === 0) throw new Error(`runtime.db: assignment ${a.id} does not exist`);
        if (event) writeEvent(a.id, event);
      });
    },

    async events(assignmentId: string): Promise<AssignmentEvent[]> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        return (statements.events.all(assignmentId) as Row[]).map(readEvent);
      });
    },

    async addInbox(item: InboxItem): Promise<void> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        statements.addInbox.run(item.id, item.ownerBotId ?? null, item.ownerThreadId ?? null, item.ownerRunId ?? null,
          item.assignmentId, item.kind, item.createdAt, item.deliveredAt ?? null);
      });
    },

    async inbox(owner: Owner, undeliveredOnly = false): Promise<InboxItem[]> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        const where: string[] = [];
        const params: SQLInputValue[] = [];
        if (owner.botId !== undefined) { where.push("owner_bot_id = ?"); params.push(owner.botId); }
        if (owner.threadId !== undefined) { where.push("owner_thread_id = ?"); params.push(owner.threadId); }
        if (owner.runId !== undefined) { where.push("owner_run_id = ?"); params.push(owner.runId); }
        if (where.length === 0) return [];
        if (undeliveredOnly) where.push("delivered_at IS NULL");
        const sql = `SELECT * FROM inbox WHERE ${where.join(" AND ")} ORDER BY created_at, rowid`;
        return (db.prepare(sql).all(...params) as Row[]).map(readInbox);
      });
    },

    async markDelivered(ids: string[], at: number): Promise<void> {
      if (ids.length === 0) return;
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        for (const id of ids) statements.deliver.run(at, id);
      });
    },

    async prune(before: number): Promise<number> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        const roots = (statements.prunable.all(before) as Row[]).map(row => String(row.id));
        let removed = 0;
        for (const rootId of roots) {
          statements.pruneEvents.run(rootId);
          statements.pruneInbox.run(rootId);
          removed += Number(statements.pruneRows.run(rootId).changes);
        }
        return removed;
      });
    },

    async transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
      return mutex.run(async () => {
        if (closed) throw new Error("store is closed");
        let txDepth = 0;
        let finished = false;

        const tx: StoreTx = {
          get: async (id) => {
            if (finished) throw new Error("transaction handle used after finish");
            const row = statements.get.get(id) as Row | undefined;
            return row ? readAssignment(row) : undefined;
          },
          children: async (id) => {
            if (finished) throw new Error("transaction handle used after finish");
            return (statements.children.all(id) as Row[]).map(readAssignment);
          },
          all: async (filter = {}) => {
            if (finished) throw new Error("transaction handle used after finish");
            const where: string[] = [];
            const params: SQLInputValue[] = [];
            if (filter.rootId !== undefined) { where.push("root_id = ?"); params.push(filter.rootId); }
            if (filter.nonTerminal) where.push(LIVE);
            if (filter.ownerThreadId !== undefined) { where.push("requester_thread_id = ?"); params.push(filter.ownerThreadId); }
            if (filter.assignee !== undefined) {
              where.push("assignee_bot_id = ? AND assignee_thread_id = ?");
              params.push(filter.assignee.botId, filter.assignee.threadId);
            }
            if (filter.assigneeThreadId !== undefined) { where.push("assignee_thread_id = ?"); params.push(filter.assigneeThreadId); }
            if (filter.roots) where.push("parent_id IS NULL");
            if (filter.openSince !== undefined) { where.push("(finished_at IS NULL OR finished_at >= ?)"); params.push(filter.openSince); }
            const sql = `SELECT id, json FROM assignments${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, rowid`;
            return (db.prepare(sql).all(...params) as Row[]).map(readAssignment);
          },
          events: async (assignmentId) => {
            if (finished) throw new Error("transaction handle used after finish");
            return (statements.events.all(assignmentId) as Row[]).map(readEvent);
          },
          inbox: async (owner, undeliveredOnly = false) => {
            if (finished) throw new Error("transaction handle used after finish");
            const where: string[] = [];
            const params: SQLInputValue[] = [];
            if (owner.botId !== undefined) { where.push("owner_bot_id = ?"); params.push(owner.botId); }
            if (owner.threadId !== undefined) { where.push("owner_thread_id = ?"); params.push(owner.threadId); }
            if (owner.runId !== undefined) { where.push("owner_run_id = ?"); params.push(owner.runId); }
            if (where.length === 0) return [];
            if (undeliveredOnly) where.push("delivered_at IS NULL");
            const sql = `SELECT * FROM inbox WHERE ${where.join(" AND ")} ORDER BY created_at, rowid`;
            return (db.prepare(sql).all(...params) as Row[]).map(readInbox);
          },
          insert: async (a, event) => {
            if (finished) throw new Error("transaction handle used after finish");
            statements.insert.run(a.id, ...columns(a));
            writeEvent(a.id, event);
          },
          update: async (a, event) => {
            if (finished) throw new Error("transaction handle used after finish");
            const changes = statements.update.run(...columns(a), a.id).changes;
            if (changes === 0) throw new Error(`runtime.db: assignment ${a.id} does not exist`);
            if (event) writeEvent(a.id, event);
          },
          addInbox: async (item) => {
            if (finished) throw new Error("transaction handle used after finish");
            statements.addInbox.run(item.id, item.ownerBotId ?? null, item.ownerThreadId ?? null, item.ownerRunId ?? null,
              item.assignmentId, item.kind, item.createdAt, item.deliveredAt ?? null);
          },
          markDelivered: async (ids, at) => {
            if (finished) throw new Error("transaction handle used after finish");
            for (const id of ids) statements.deliver.run(at, id);
          },
          savepoint: async <T>(fn: () => Promise<T>): Promise<T> => {
            if (finished) throw new Error("transaction handle used after finish");
            txDepth += 1;
            const sp = `runtime_${txDepth}`;
            db.exec(`SAVEPOINT ${sp}`);
            try {
              const result = await fn();
              db.exec(`RELEASE ${sp}`);
              return result;
            } catch (error) {
              db.exec(`ROLLBACK TO ${sp}`);
              db.exec(`RELEASE ${sp}`);
              throw error;
            } finally { txDepth -= 1; }
          },
        };

        db.exec("BEGIN IMMEDIATE");
        txDepth = 0;
        try {
          const result = await fn(tx);
          finished = true;
          db.exec("COMMIT");
          return result;
        } catch (error) {
          finished = true;
          db.exec("ROLLBACK");
          throw error;
        }
      });
    },

    async close(): Promise<void> {
      if (closeRequested) {
        // If close is already in progress, wait for it
        if (closeResolve) await new Promise<void>(r => {
          const check = () => { if (closed) { r(); } else setTimeout(check, 5); };
          check();
        });
        return;
      }
      closeRequested = true;
      // Schedule close as a mutex operation so it drains after all queued work
      await mutex.run(async () => {
        closed = true;
        db.close();
      });
    },
  };

  return store;
}

export interface StoreTx {
  get(id: string): Promise<Assignment | undefined>;
  children(id: string): Promise<Assignment[]>;
  all(filter?: {
    rootId?: string; nonTerminal?: boolean; ownerThreadId?: string;
    assignee?: { botId: string; threadId: string }; assigneeThreadId?: string;
    roots?: boolean; openSince?: number;
  }): Promise<Assignment[]>;
  events(assignmentId: string): Promise<AssignmentEvent[]>;
  inbox(owner: Owner, undeliveredOnly?: boolean): Promise<InboxItem[]>;
  insert(a: Assignment, event: { kind: EventKind; detail?: string; at?: number }): Promise<void>;
  update(a: Assignment, event?: { kind: EventKind; detail?: string; at?: number }): Promise<void>;
  addInbox(item: InboxItem): Promise<void>;
  markDelivered(ids: string[], at: number): Promise<void>;
  savepoint<T>(fn: () => Promise<T>): Promise<T>;
}