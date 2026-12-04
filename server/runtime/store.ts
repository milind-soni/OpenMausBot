// Runtime store factory.
// Accepts explicit config (no process.env reads inside the store).
// Returns a RuntimeStore backed by SQLite or PostgreSQL.
//
// Every operation (reads included) is serialised through a FIFO mutex.
// Writes use explicit transaction handles: transaction<T>(fn:(tx:StoreTx)=>Promise<T>).
// Top-level convenience writes (insert, update, markDelivered, prune) each
// wrap a one-operation transaction.
//
// close() is idempotent: the first call drains the mutex queue and closes the
// connection; subsequent calls are no-ops.  In-flight operations complete
// before close finishes; new calls after closeRequested throw.

import type { Assignment, AssignmentEvent, EventKind, InboxItem, Owner } from "./types.ts";
import type { StoreTx } from "./store-sqlite.ts";

export type { StoreTx };

export interface RuntimeStore {
  readonly path: string;
  readonly kind: "sqlite" | "postgres";
  get(id: string): Promise<Assignment | undefined>;
  children(id: string): Promise<Assignment[]>;
  root(id: string): Promise<Assignment | undefined>;
  all(filter?: {
    rootId?: string; nonTerminal?: boolean; ownerThreadId?: string;
    assignee?: { botId: string; threadId: string }; assigneeThreadId?: string;
    roots?: boolean; openSince?: number;
  }): Promise<Assignment[]>;
  insert(a: Assignment, event: { kind: EventKind; detail?: string; at?: number }): Promise<void>;
  update(a: Assignment, event?: { kind: EventKind; detail?: string; at?: number }): Promise<void>;
  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T>;
  events(assignmentId: string): Promise<AssignmentEvent[]>;
  addInbox(item: InboxItem): Promise<void>;
  inbox(owner: Owner, undeliveredOnly?: boolean): Promise<InboxItem[]>;
  markDelivered(ids: string[], at: number): Promise<void>;
  prune(before: number): Promise<number>;
  close(): Promise<void>;
}

export type StoreConfig =
  | { kind: "sqlite"; path: string }
  | { kind: "postgres"; host: string; port: number; database: string; user: string; password: string; ssl?: boolean | { rejectUnauthorized?: boolean } };

/**
 * Resolve a StoreConfig from environment variables.
 *
 * Order of precedence:
 *   1. DATABASE_URL (postgres://…) — parsed for host, port, database, user, password, sslmode.
 *   2. PGHOST + PGPORT + PGDATABASE + PGUSER + PGPASSWORD — individual variables.
 *   3. Neither set → SQLite (default).
 *
 * TLS is enabled by default for postgres. Set sslmode=disable (in DATABASE_URL query params)
 * or PGSSLMODE=disable to disable TLS. PGSSLMODE=require (or any other value) keeps TLS on.
 */
export function resolveStoreConfig(): StoreConfig {
  const url = process.env.DATABASE_URL;
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "postgres:" || parsed.protocol === "postgresql:") {
        const host = parsed.hostname;
        const port = parsed.port ? parseInt(parsed.port, 10) : 5432;
        const database = parsed.pathname.replace(/^\//, "");
        const user = decodeURIComponent(parsed.username);
        const password = decodeURIComponent(parsed.password);
        const sslmode = parsed.searchParams.get("sslmode");
        const ssl = sslmode === "disable" ? false : true;
        return { kind: "postgres", host, port, database, user, password, ssl };
      }
    } catch {
      // Invalid URL, fall through to individual vars or sqlite.
    }
  }

  const host = process.env.PGHOST;
  if (host) {
    const port = process.env.PGPORT ? parseInt(process.env.PGPORT, 10) : 5432;
    const database = process.env.PGDATABASE ?? "";
    const user = process.env.PGUSER ?? "";
    const password = process.env.PGPASSWORD ?? "";
    const sslmode = process.env.PGSSLMODE;
    const ssl = sslmode === "disable" ? false : true;
    return { kind: "postgres", host, port, database, user, password, ssl };
  }

  // Default: sqlite (caller provides the path).
  return { kind: "sqlite", path: ":memory:" };
}

/** Open a runtime store, returning a Promise<RuntimeStore>.
 *  Delegates to createStore. No sync shim, no require, no busy-wait. */
export async function openRuntimeStore(pathOrConfig: string | StoreConfig): Promise<RuntimeStore> {
  const config: StoreConfig = typeof pathOrConfig === "string"
    ? { kind: "sqlite", path: pathOrConfig }
    : pathOrConfig;
  return createStore(config);
}

export async function createStore(config: StoreConfig): Promise<RuntimeStore> {
  if (config.kind === "sqlite") {
    const { openSqliteStore } = await import("./store-sqlite.ts");
    return openSqliteStore(config);
  }
  const { openPostgresStore } = await import("./store-pg.ts");
  return openPostgresStore(config);
}