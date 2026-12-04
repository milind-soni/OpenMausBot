// PostgreSQL engine for RuntimeStore.
// Uses one long-lived pg.Client (not a pool), JSONB columns, BIGSERIAL event IDs,
// parameterised queries, and ordered transactional migrations under pg_advisory_xact_lock.
//
// Every multi-write operation (insert, update, markDelivered, prune, migrations)
// is wrapped in BEGIN/COMMIT/ROLLBACK for atomicity.  The FIFO mutex serialises
// all operations (reads included) so there is no concurrent interleaving.
import pg from "pg";
import type { ConnectionOptions } from "tls";

import { TERMINAL, type Assignment, type AssignmentEvent, type EventKind, type InboxItem, type Owner } from "./types.ts";
import { readAssignment, readEvent, readInbox, toJson } from "./store-shared.ts";

const terminalList = TERMINAL.map(s => `'${s}'`).join(", ");
const LIVE = `status NOT IN (${terminalList})`;

const MIGRATIONS = [
  // Migration 1: core tables
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS assignments (
    id TEXT PRIMARY KEY,
    root_id TEXT NOT NULL,
    parent_id TEXT,
    status TEXT NOT NULL,
    requester_thread_id TEXT,
    requester_run_id TEXT,
    assignee_bot_id TEXT NOT NULL,
    assignee_thread_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    finished_at BIGINT,
    json JSONB NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_assignments_root ON assignments(root_id)`,
  `CREATE INDEX IF NOT EXISTS idx_assignments_parent ON assignments(parent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_assignments_status ON assignments(status)`,
  `CREATE INDEX IF NOT EXISTS idx_assignments_requester_thread ON assignments(requester_thread_id)`,
  `CREATE INDEX IF NOT EXISTS idx_assignments_requester_run ON assignments(requester_run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_assignments_assignee ON assignments(assignee_bot_id, assignee_thread_id)`,
  `CREATE INDEX IF NOT EXISTS idx_assignments_assignee_thread ON assignments(assignee_thread_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_assignments_live ON assignments(created_at) WHERE ${LIVE}`,
  `CREATE TABLE IF NOT EXISTS assignment_events (
    id BIGSERIAL PRIMARY KEY,
    assignment_id TEXT NOT NULL,
    at BIGINT NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_assignment ON assignment_events(assignment_id, id)`,
  `CREATE TABLE IF NOT EXISTS inbox (
    id TEXT PRIMARY KEY,
    owner_bot_id TEXT,
    owner_thread_id TEXT,
    owner_run_id TEXT,
    assignment_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    delivered_at BIGINT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_thread ON inbox(owner_thread_id, delivered_at)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_run ON inbox(owner_run_id, delivered_at)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_assignment ON inbox(assignment_id)`,
];

export interface PostgresStoreOptions {
  kind: "postgres";
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean | ConnectionOptions;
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

export async function openPostgresStore(options: PostgresStoreOptions) {
  const client = new pg.Client({
    host: options.host,
    port: options.port,
    database: options.database,
    user: options.user,
    password: options.password,
    ssl: options.ssl ?? false,
  });

  let broken = false;
  const mutex = new FifoMutex();

  client.on("error", (err) => {
    broken = true;
    console.error("pg store client error:", err);
  });

  await client.connect();

  // Run migrations under advisory lock (uses its own BEGIN/COMMIT)
  await mutex.run(async () => {
    await runMigrations(client);
  });

  const store = {
    path: `${options.host}:${options.port}/${options.database}`,
    kind: "postgres" as const,

    async get(id: string): Promise<Assignment | undefined> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        const res = await client.query("SELECT id, json::text AS json FROM assignments WHERE id = $1", [id]);
        if (res.rows.length === 0) return undefined;
        return readAssignment(res.rows[0]);
      });
    },

    async children(id: string): Promise<Assignment[]> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        const res = await client.query(
          "SELECT id, json::text AS json FROM assignments WHERE parent_id = $1 ORDER BY created_at, id",
          [id],
        );
        return res.rows.map(readAssignment);
      });
    },

    async root(id: string): Promise<Assignment | undefined> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        const res = await client.query("SELECT id, json::text AS json FROM assignments WHERE id = $1", [id]);
        if (res.rows.length === 0) return undefined;
        const a = readAssignment(res.rows[0]);
        if (a.rootId === a.id) return a;
        const rootRes = await client.query("SELECT id, json::text AS json FROM assignments WHERE id = $1", [a.rootId]);
        return rootRes.rows.length > 0 ? readAssignment(rootRes.rows[0]) : undefined;
      });
    },

    async all(filter: {
      rootId?: string; nonTerminal?: boolean; ownerThreadId?: string;
      assignee?: { botId: string; threadId: string }; assigneeThreadId?: string;
      roots?: boolean; openSince?: number;
    } = {}): Promise<Assignment[]> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        const where: string[] = [];
        const params: string[] = [];
        let idx = 1;
        if (filter.rootId !== undefined) { where.push(`root_id = $${idx++}`); params.push(filter.rootId); }
        if (filter.nonTerminal) where.push(LIVE);
        if (filter.ownerThreadId !== undefined) { where.push(`requester_thread_id = $${idx++}`); params.push(filter.ownerThreadId); }
        if (filter.assignee !== undefined) {
          where.push(`assignee_bot_id = $${idx} AND assignee_thread_id = $${idx + 1}`);
          params.push(filter.assignee.botId, filter.assignee.threadId);
          idx += 2;
        }
        if (filter.assigneeThreadId !== undefined) { where.push(`assignee_thread_id = $${idx++}`); params.push(filter.assigneeThreadId); }
        if (filter.roots) where.push("parent_id IS NULL");
        if (filter.openSince !== undefined) { where.push(`(finished_at IS NULL OR finished_at >= $${idx++})`); params.push(String(filter.openSince)); }
        const sql = `SELECT id, json::text AS json FROM assignments${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`;
        const res = await client.query(sql, params);
        return res.rows.map(readAssignment);
      });
    },

    async insert(a: Assignment, event: { kind: EventKind; detail?: string; at?: number }): Promise<void> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        await client.query("BEGIN");
        try {
          await client.query(
            `INSERT INTO assignments (id, root_id, parent_id, status, requester_thread_id, requester_run_id,
              assignee_bot_id, assignee_thread_id, created_at, finished_at, json)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
            [a.id, a.rootId, a.parentId ?? null, a.status, a.requester.threadId ?? null, a.requester.runId ?? null,
              a.assignee.botId, a.assignee.destination.threadId, a.createdAt, a.finishedAt ?? null, toJson(a)],
          );
          await client.query(
            "INSERT INTO assignment_events (assignment_id, at, kind, detail) VALUES ($1, $2, $3, $4)",
            [a.id, event.at ?? Date.now(), event.kind, event.detail ?? null],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      });
    },

    async update(a: Assignment, event?: { kind: EventKind; detail?: string; at?: number }): Promise<void> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        await client.query("BEGIN");
        try {
          const res = await client.query(
            `UPDATE assignments SET root_id = $1, parent_id = $2, status = $3, requester_thread_id = $4,
              requester_run_id = $5, assignee_bot_id = $6, assignee_thread_id = $7, created_at = $8,
              finished_at = $9, json = $10::jsonb WHERE id = $11`,
            [a.rootId, a.parentId ?? null, a.status, a.requester.threadId ?? null, a.requester.runId ?? null,
              a.assignee.botId, a.assignee.destination.threadId, a.createdAt, a.finishedAt ?? null, toJson(a), a.id],
          );
          if (res.rowCount === 0) throw new Error(`runtime.db: assignment ${a.id} does not exist`);
          if (event) {
            await client.query(
              "INSERT INTO assignment_events (assignment_id, at, kind, detail) VALUES ($1, $2, $3, $4)",
              [a.id, event.at ?? Date.now(), event.kind, event.detail ?? null],
            );
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      });
    },

    async events(assignmentId: string): Promise<AssignmentEvent[]> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        const res = await client.query(
          "SELECT id, assignment_id, at, kind, detail FROM assignment_events WHERE assignment_id = $1 ORDER BY id",
          [assignmentId],
        );
        return res.rows.map(readEvent);
      });
    },

    async addInbox(item: InboxItem): Promise<void> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        await client.query(
          `INSERT INTO inbox (id, owner_bot_id, owner_thread_id, owner_run_id, assignment_id, kind, created_at, delivered_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [item.id, item.ownerBotId ?? null, item.ownerThreadId ?? null, item.ownerRunId ?? null,
            item.assignmentId, item.kind, item.createdAt, item.deliveredAt ?? null],
        );
      });
    },

    async inbox(owner: Owner, undeliveredOnly = false): Promise<InboxItem[]> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        const where: string[] = [];
        const params: string[] = [];
        let idx = 1;
        if (owner.botId !== undefined) { where.push(`owner_bot_id = $${idx++}`); params.push(owner.botId); }
        if (owner.threadId !== undefined) { where.push(`owner_thread_id = $${idx++}`); params.push(owner.threadId); }
        if (owner.runId !== undefined) { where.push(`owner_run_id = $${idx++}`); params.push(owner.runId); }
        if (where.length === 0) return [];
        if (undeliveredOnly) where.push("delivered_at IS NULL");
        const sql = `SELECT * FROM inbox WHERE ${where.join(" AND ")} ORDER BY created_at, id`;
        const res = await client.query(sql, params);
        return res.rows.map(readInbox);
      });
    },

    async markDelivered(ids: string[], at: number): Promise<void> {
      if (ids.length === 0) return;
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        await client.query("BEGIN");
        try {
          for (const id of ids) {
            await client.query("UPDATE inbox SET delivered_at = $1 WHERE id = $2 AND delivered_at IS NULL", [at, id]);
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      });
    },

    async prune(before: number): Promise<number> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        await client.query("BEGIN");
        try {
          const rootsRes = await client.query(
            `SELECT id FROM assignments r WHERE r.parent_id IS NULL AND r.status IN (${terminalList})
              AND r.finished_at IS NOT NULL AND r.finished_at < $1
              AND NOT EXISTS (SELECT 1 FROM assignments c WHERE c.root_id = r.id AND c.status NOT IN (${terminalList}))`,
            [before],
          );
          let removed = 0;
          for (const row of rootsRes.rows) {
            const rootId = String(row.id);
            await client.query("DELETE FROM assignment_events WHERE assignment_id IN (SELECT id FROM assignments WHERE root_id = $1)", [rootId]);
            await client.query("DELETE FROM inbox WHERE assignment_id IN (SELECT id FROM assignments WHERE root_id = $1)", [rootId]);
            const delRes = await client.query("DELETE FROM assignments WHERE root_id = $1", [rootId]);
            removed += delRes.rowCount ?? 0;
          }
          await client.query("COMMIT");
          return removed;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      });
    },

    async transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
      return mutex.run(async () => {
        if (broken) throw new Error("store connection is broken");
        let txDepth = 0;
        let finished = false;

        const tx: StoreTx = {
          get: async (id) => {
            if (finished) throw new Error("transaction handle used after finish");
            const res = await client.query("SELECT id, json::text AS json FROM assignments WHERE id = $1", [id]);
            return res.rows.length > 0 ? readAssignment(res.rows[0]) : undefined;
          },
          children: async (id) => {
            if (finished) throw new Error("transaction handle used after finish");
            const res = await client.query(
              "SELECT id, json::text AS json FROM assignments WHERE parent_id = $1 ORDER BY created_at, id",
              [id],
            );
            return res.rows.map(readAssignment);
          },
          all: async (filter = {}) => {
            if (finished) throw new Error("transaction handle used after finish");
            const where: string[] = [];
            const params: string[] = [];
            let idx = 1;
            if (filter.rootId !== undefined) { where.push(`root_id = $${idx++}`); params.push(filter.rootId); }
            if (filter.nonTerminal) where.push(LIVE);
            if (filter.ownerThreadId !== undefined) { where.push(`requester_thread_id = $${idx++}`); params.push(filter.ownerThreadId); }
            if (filter.assignee !== undefined) {
              where.push(`assignee_bot_id = $${idx} AND assignee_thread_id = $${idx + 1}`);
              params.push(filter.assignee.botId, filter.assignee.threadId);
              idx += 2;
            }
            if (filter.assigneeThreadId !== undefined) { where.push(`assignee_thread_id = $${idx++}`); params.push(filter.assigneeThreadId); }
            if (filter.roots) where.push("parent_id IS NULL");
            if (filter.openSince !== undefined) { where.push(`(finished_at IS NULL OR finished_at >= $${idx++})`); params.push(String(filter.openSince)); }
            const sql = `SELECT id, json::text AS json FROM assignments${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`;
            const res = await client.query(sql, params);
            return res.rows.map(readAssignment);
          },
          events: async (assignmentId) => {
            if (finished) throw new Error("transaction handle used after finish");
            const res = await client.query(
              "SELECT id, assignment_id, at, kind, detail FROM assignment_events WHERE assignment_id = $1 ORDER BY id",
              [assignmentId],
            );
            return res.rows.map(readEvent);
          },
          inbox: async (owner, undeliveredOnly = false) => {
            if (finished) throw new Error("transaction handle used after finish");
            const where: string[] = [];
            const params: string[] = [];
            let idx = 1;
            if (owner.botId !== undefined) { where.push(`owner_bot_id = $${idx++}`); params.push(owner.botId); }
            if (owner.threadId !== undefined) { where.push(`owner_thread_id = $${idx++}`); params.push(owner.threadId); }
            if (owner.runId !== undefined) { where.push(`owner_run_id = $${idx++}`); params.push(owner.runId); }
            if (where.length === 0) return [];
            if (undeliveredOnly) where.push("delivered_at IS NULL");
            const sql = `SELECT * FROM inbox WHERE ${where.join(" AND ")} ORDER BY created_at, id`;
            const res = await client.query(sql, params);
            return res.rows.map(readInbox);
          },
          insert: async (a, event) => {
            if (finished) throw new Error("transaction handle used after finish");
            await client.query(
              `INSERT INTO assignments (id, root_id, parent_id, status, requester_thread_id, requester_run_id,
                assignee_bot_id, assignee_thread_id, created_at, finished_at, json)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
              [a.id, a.rootId, a.parentId ?? null, a.status, a.requester.threadId ?? null, a.requester.runId ?? null,
                a.assignee.botId, a.assignee.destination.threadId, a.createdAt, a.finishedAt ?? null, toJson(a)],
            );
            await client.query(
              "INSERT INTO assignment_events (assignment_id, at, kind, detail) VALUES ($1, $2, $3, $4)",
              [a.id, event.at ?? Date.now(), event.kind, event.detail ?? null],
            );
          },
          update: async (a, event) => {
            if (finished) throw new Error("transaction handle used after finish");
            const res = await client.query(
              `UPDATE assignments SET root_id = $1, parent_id = $2, status = $3, requester_thread_id = $4,
                requester_run_id = $5, assignee_bot_id = $6, assignee_thread_id = $7, created_at = $8,
                finished_at = $9, json = $10::jsonb WHERE id = $11`,
              [a.rootId, a.parentId ?? null, a.status, a.requester.threadId ?? null, a.requester.runId ?? null,
                a.assignee.botId, a.assignee.destination.threadId, a.createdAt, a.finishedAt ?? null, toJson(a), a.id],
            );
            if (res.rowCount === 0) throw new Error(`runtime.db: assignment ${a.id} does not exist`);
            if (event) {
              await client.query(
                "INSERT INTO assignment_events (assignment_id, at, kind, detail) VALUES ($1, $2, $3, $4)",
                [a.id, event.at ?? Date.now(), event.kind, event.detail ?? null],
              );
            }
          },
          addInbox: async (item) => {
            if (finished) throw new Error("transaction handle used after finish");
            await client.query(
              `INSERT INTO inbox (id, owner_bot_id, owner_thread_id, owner_run_id, assignment_id, kind, created_at, delivered_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [item.id, item.ownerBotId ?? null, item.ownerThreadId ?? null, item.ownerRunId ?? null,
                item.assignmentId, item.kind, item.createdAt, item.deliveredAt ?? null],
            );
          },
          markDelivered: async (ids, at) => {
            if (finished) throw new Error("transaction handle used after finish");
            for (const id of ids) {
              await client.query("UPDATE inbox SET delivered_at = $1 WHERE id = $2 AND delivered_at IS NULL", [at, id]);
            }
          },
          savepoint: async <T>(fn: () => Promise<T>): Promise<T> => {
            if (finished) throw new Error("transaction handle used after finish");
            txDepth += 1;
            const sp = `runtime_${txDepth}`;
            await client.query(`SAVEPOINT ${sp}`);
            try {
              const result = await fn();
              await client.query(`RELEASE ${sp}`);
              return result;
            } catch (error) {
              await client.query(`ROLLBACK TO ${sp}`);
              await client.query(`RELEASE ${sp}`);
              throw error;
            } finally { txDepth -= 1; }
          },
        };

        await client.query("BEGIN");
        txDepth = 0;
        try {
          const result = await fn(tx);
          finished = true;
          await client.query("COMMIT");
          return result;
        } catch (error) {
          finished = true;
          await client.query("ROLLBACK");
          throw error;
        }
      });
    },

    async close(): Promise<void> {
      await mutex.run(async () => {
        if (broken) {
          // Always attempt client.end even after a connection error
          try { await client.end(); } catch { /* ignore */ }
          return;
        }
        broken = true;
        await client.end();
      });
    },
  };

  return store;
}

async function runMigrations(client: pg.Client): Promise<void> {
  // Ensure migration table exists first (outside transaction, safe standalone DDL)
  await client.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
  );

  // Acquire advisory lock to serialise migrations across processes.
  // pg_advisory_xact_lock requires an active transaction, so wrap in BEGIN/COMMIT.
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(20241201)");

    const appliedRes = await client.query("SELECT version FROM schema_migrations ORDER BY version");
    const applied = new Set(appliedRes.rows.map((r: any) => r.version));

    for (let i = 0; i < MIGRATIONS.length; i++) {
      const version = i + 1;
      if (applied.has(version)) continue;
      await client.query(MIGRATIONS[i]);
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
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