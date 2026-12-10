// Shared PostgreSQL engine for control-plane stores.
// Mirrors the semantics of server/runtime/store-pg.ts:
//   - one long-lived pg.Client (not a pool);
//   - a FIFO mutex serialising every operation (reads included);
//   - explicit transaction handles with nested savepoints;
//   - ordered, versioned, idempotent migrations under pg_advisory_xact_lock
//     (lock id 20241202, distinct from store-pg.ts's 20241201);
//   - broken-store state after connection failure;
//   - close() is idempotent: drains accepted work, rejects new calls.
//
// The module accepts an explicit config (no process.env reads inside) and
// can be constructed from resolveStoreConfig() output when it is postgres.
import pg from "pg";
import type { ConnectionOptions } from "tls";

// ---------------------------------------------------------------------------
// Migration definitions
// ---------------------------------------------------------------------------

export const CONTROL_PLANE_MIGRATIONS: string[] = [
  // Migration 1: routine ledger
  `CREATE TABLE IF NOT EXISTS routine_ledger (
    seq BIGSERIAL PRIMARY KEY,
    routine_id TEXT NOT NULL,
    scheduled_for BIGINT NOT NULL,
    kind TEXT NOT NULL,
    at BIGINT NOT NULL,
    json JSONB NOT NULL
  )`,

  // Migration 2: event run receipts
  `CREATE TABLE IF NOT EXISTS event_run_receipts (
    webhook_id TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    accepted_at BIGINT NOT NULL,
    run_id TEXT NOT NULL,
    PRIMARY KEY (webhook_id, delivery_id)
  )`,

  // Migration 3: control-plane messages
  `CREATE TABLE IF NOT EXISTS control_plane_messages (
    thread_id TEXT NOT NULL,
    id TEXT NOT NULL,
    at BIGINT NOT NULL,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    json JSONB NOT NULL,
    PRIMARY KEY (thread_id, id)
  )`,

  // Migration 4: control-plane documents
  `CREATE TABLE IF NOT EXISTS control_plane_documents (
    name TEXT PRIMARY KEY,
    doc JSONB NOT NULL,
    updated_at BIGINT NOT NULL
  )`,

  // Migration 5: routine ledger index + mark table
  `CREATE INDEX IF NOT EXISTS idx_routine_ledger_lookup ON routine_ledger(routine_id, scheduled_for)`,
  `CREATE TABLE IF NOT EXISTS routine_ledger_mark (
    id SMALLINT PRIMARY KEY DEFAULT 1,
    seq BIGINT NOT NULL,
    at BIGINT NOT NULL
  )`,

  // Migration 6: event run receipts index
  `CREATE INDEX IF NOT EXISTS idx_event_run_receipts_accepted ON event_run_receipts(accepted_at)`,

  // Migration 7: control-plane message indexes + thread state
  `CREATE INDEX IF NOT EXISTS idx_cp_messages_thread ON control_plane_messages(thread_id, at)`,
  `CREATE INDEX IF NOT EXISTS idx_cp_messages_kind ON control_plane_messages(kind, at)`,
  `CREATE TABLE IF NOT EXISTS control_plane_thread_state (
    thread_id TEXT PRIMARY KEY,
    active_leaf_id TEXT
  )`,

  // Migration 8: notification log
  `CREATE TABLE IF NOT EXISTS notification_log (
    id TEXT PRIMARY KEY,
    at BIGINT NOT NULL,
    kind TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    bot_name TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    group_id TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    avatar_url TEXT,
    read INTEGER NOT NULL DEFAULT 0,
    for_person TEXT,
    read_by JSONB DEFAULT '[]'::jsonb,
    cleared_by JSONB DEFAULT '[]'::jsonb
  )`,
  `CREATE INDEX IF NOT EXISTS idx_notification_log_at ON notification_log(at DESC)`,

  // Migration 9: command receipts
  `CREATE TABLE IF NOT EXISTS command_receipts (
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    at BIGINT NOT NULL,
    result TEXT NOT NULL,
    PRIMARY KEY (kind, key)
  )`,

  // Migration 10: seq on control_plane_messages for stable ordering
  `ALTER TABLE control_plane_messages ADD COLUMN IF NOT EXISTS seq BIGINT`,
  `CREATE SEQUENCE IF NOT EXISTS control_plane_messages_seq OWNED BY control_plane_messages.seq`,
  `ALTER TABLE control_plane_messages ALTER COLUMN seq SET DEFAULT nextval('control_plane_messages_seq')`,
  `UPDATE control_plane_messages SET seq = nextval('control_plane_messages_seq') WHERE seq IS NULL`,
  `ALTER TABLE control_plane_messages ALTER COLUMN seq SET NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_cp_messages_seq ON control_plane_messages(thread_id, seq)`,

  // Migration 11: seq on notification_log for stable ordering
  `ALTER TABLE notification_log ADD COLUMN IF NOT EXISTS seq BIGINT`,
  `CREATE SEQUENCE IF NOT EXISTS notification_log_seq OWNED BY notification_log.seq`,
  `ALTER TABLE notification_log ALTER COLUMN seq SET DEFAULT nextval('notification_log_seq')`,
  `UPDATE notification_log SET seq = nextval('notification_log_seq') WHERE seq IS NULL`,
  `ALTER TABLE notification_log ALTER COLUMN seq SET NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_log_seq ON notification_log(seq)`,
];

// ---------------------------------------------------------------------------
// FIFO mutex
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Transaction handle
// ---------------------------------------------------------------------------

export interface ControlPlaneTx {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  transaction<T>(fn: (tx: ControlPlaneTx) => Promise<T>): Promise<T>;
}

// ---------------------------------------------------------------------------
// Public handle
// ---------------------------------------------------------------------------

export interface ControlPlaneDb {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  transaction<T>(fn: (tx: ControlPlaneTx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly broken: boolean;

  // Convenience helpers
  getDocument(name: string): Promise<any | undefined>;
  putDocument(name: string, doc: any): Promise<void>;
  appendLedger(rows: Array<{ routineId: string; scheduledFor: number; kind: string; at: number; json: any }>): Promise<void>;
  readLedger(routineId: string | null, since: number): Promise<any[]>;
  ledgerMark(): Promise<{ seq: number; at: number } | undefined>;
  setLedgerMark(seq: number, at: number): Promise<void>;
  putEventReceipt(webhookId: string, deliveryId: string, acceptedAt: number, runId: string): Promise<void>;
  pruneEventReceipts(before: number): Promise<void>;
}

export interface ControlPlaneDbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean | ConnectionOptions;
}

export interface ControlPlaneDbOptions {
  /** Override the connect function (for test injection). */
  connect?: (config: ControlPlaneDbConfig) => Promise<pg.Client | ClientLike>;
}

/** Minimal client interface matching pg.Client's subset used by this module. */
interface ClientLike {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  end(): Promise<void>;
  on(event: string, handler: (...args: any[]) => void): void;
}

// ---------------------------------------------------------------------------
// Open
// ---------------------------------------------------------------------------

export async function openControlPlaneDb(
  config: ControlPlaneDbConfig,
  options?: ControlPlaneDbOptions,
): Promise<ControlPlaneDb> {
  const connect = options?.connect ?? defaultConnect;
  const client = await connect(config);

  let broken = false;
  let closeRequested = false;
  const mutex = new FifoMutex();

  client.on("error", (err: Error) => {
    broken = true;
    console.error("control-plane db client error:", err);
  });

  // Run pending migrations under advisory lock
  await mutex.run(async () => {
    await runControlPlaneMigrations(client);
  });

  const db: ControlPlaneDb = {
    get broken() {
      return broken;
    },

    async query(text: string, params?: unknown[]): Promise<{ rows: any[] }> {
      return mutex.run(async () => {
        if (closeRequested) throw new Error("control-plane db is closed");
        if (broken) throw new Error("control-plane db connection is broken");
        return client.query(text, params);
      });
    },

    async transaction<T>(fn: (tx: ControlPlaneTx) => Promise<T>): Promise<T> {
      return mutex.run(async () => {
        if (closeRequested) throw new Error("control-plane db is closed");
        if (broken) throw new Error("control-plane db connection is broken");
        let txDepth = 0;
        let finished = false;

        const tx: ControlPlaneTx = {
          query: async (text, params) => {
            if (finished) throw new Error("transaction handle used after finish");
            return client.query(text, params);
          },
          transaction: async <T>(inner: (tx: ControlPlaneTx) => Promise<T>): Promise<T> => {
            if (finished) throw new Error("transaction handle used after finish");
            txDepth += 1;
            const sp = `cp_${txDepth}`;
            await client.query(`SAVEPOINT ${sp}`);
            try {
              const result = await inner(tx);
              await client.query(`RELEASE ${sp}`);
              return result;
            } catch (error) {
              await client.query(`ROLLBACK TO ${sp}`);
              await client.query(`RELEASE ${sp}`);
              throw error;
            } finally {
              txDepth -= 1;
            }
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
        closeRequested = true;
        if (broken) {
          try {
            await client.end();
          } catch {
            /* ignore */
          }
          return;
        }
        broken = true;
        await client.end();
      });
    },

    // Convenience helpers

    async getDocument(name: string): Promise<any | undefined> {
      return db.transaction(async (tx) => {
        const res = await tx.query("SELECT doc FROM control_plane_documents WHERE name = $1", [name]);
        if (res.rows.length === 0) return undefined;
        return res.rows[0].doc;
      });
    },

    async putDocument(name: string, doc: any): Promise<void> {
      return db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO control_plane_documents (name, doc, updated_at)
           VALUES ($1, $2::jsonb, $3)
           ON CONFLICT (name) DO UPDATE SET doc = $2::jsonb, updated_at = $3`,
          [name, JSON.stringify(doc), Date.now()],
        );
      });
    },

    async appendLedger(
      rows: Array<{ routineId: string; scheduledFor: number; kind: string; at: number; json: any }>,
    ): Promise<void> {
      return db.transaction(async (tx) => {
        for (const row of rows) {
          await tx.query(
            `INSERT INTO routine_ledger (routine_id, scheduled_for, kind, at, json)
             VALUES ($1, $2, $3, $4, $5::jsonb)`,
            [row.routineId, row.scheduledFor, row.kind, row.at, JSON.stringify(row.json)],
          );
        }
      });
    },

    async readLedger(routineId: string | null, since: number): Promise<any[]> {
      return db.transaction(async (tx) => {
        if (routineId === null) {
          const res = await tx.query(
            `SELECT seq, routine_id, scheduled_for, kind, at, json
             FROM routine_ledger
             WHERE scheduled_for >= $1
             ORDER BY seq`,
            [since],
          );
          return res.rows;
        }
        const res = await tx.query(
          `SELECT seq, routine_id, scheduled_for, kind, at, json
           FROM routine_ledger
           WHERE routine_id = $1 AND scheduled_for >= $2
           ORDER BY seq`,
          [routineId, since],
        );
        return res.rows;
      });
    },

    async ledgerMark(): Promise<{ seq: number; at: number } | undefined> {
      return db.transaction(async (tx) => {
        const res = await tx.query("SELECT seq, at FROM routine_ledger_mark WHERE id = 1");
        if (res.rows.length === 0) return undefined;
        return { seq: Number(res.rows[0].seq), at: Number(res.rows[0].at) };
      });
    },

    async setLedgerMark(seq: number, at: number): Promise<void> {
      return db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO routine_ledger_mark (id, seq, at)
           VALUES (1, $1, $2)
           ON CONFLICT (id) DO UPDATE SET seq = $1, at = $2`,
          [seq, at],
        );
      });
    },

    async putEventReceipt(webhookId: string, deliveryId: string, acceptedAt: number, runId: string): Promise<void> {
      return db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO event_run_receipts (webhook_id, delivery_id, accepted_at, run_id)
           VALUES ($1, $2, $3, $4)`,
          [webhookId, deliveryId, acceptedAt, runId],
        );
      });
    },

    async pruneEventReceipts(before: number): Promise<void> {
      return db.transaction(async (tx) => {
        await tx.query("DELETE FROM event_run_receipts WHERE accepted_at < $1", [before]);
      });
    },
  };

  return db;
}

// ---------------------------------------------------------------------------
// Default connect (production)
// ---------------------------------------------------------------------------

async function defaultConnect(config: ControlPlaneDbConfig) {
  const client = new pg.Client({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: config.ssl ?? false,
  });
  await client.connect();
  return client;
}

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

async function runControlPlaneMigrations(client: ClientLike): Promise<void> {
  // Ensure migration table exists first (standalone DDL, safe outside transaction)
  await client.query(
    `CREATE TABLE IF NOT EXISTS control_plane_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
  );

  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(20241202)");

    const appliedRes = await client.query("SELECT version FROM control_plane_migrations ORDER BY version");
    const applied = new Set(appliedRes.rows.map((r: any) => r.version));

    for (let i = 0; i < CONTROL_PLANE_MIGRATIONS.length; i++) {
      const version = i + 1;
      if (applied.has(version)) continue;
      await client.query(CONTROL_PLANE_MIGRATIONS[i]);
      await client.query("INSERT INTO control_plane_migrations (version) VALUES ($1)", [version]);
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}