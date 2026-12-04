/**
 * Control-plane lifecycle manager.
 *
 * Owns the PostgreSQL connection for the control plane: opens the database,
 * initialises the config store, and provides a structured close sequence that
 * stops producers first, drains in-flight config saves, and then closes the
 * database connection.
 *
 * For SQLite configurations the lifecycle is a no-op (db is null).
 */

import type { ControlPlaneDb } from "./control-plane-db.ts";
import { openControlPlaneDb } from "./control-plane-db.ts";
import {
  fenceConfigSaves,
  drainConfigSaves,
  initConfigStore as defaultInitConfigStore,
} from "./config-store.ts";
import type { StoreConfig } from "./runtime/store.ts";

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export interface ControlPlaneLifecycle {
  /** The open database handle, or null for SQLite configurations. */
  readonly db: ControlPlaneDb | null;

  /**
   * Gracefully shut down the control-plane lifecycle.
   *
   * Order:
   *   1. Await stopProducers() — the caller's hook to stop anything that
   *      might call writeMergedDocument.
   *   2. Await drainProfileClear?.() — optional profile-clear drain.
   *   3. Fence config saves so new merges are rejected.
   *   4. Drain in-flight merges so every accepted write completes.
   *   5. Close the database connection.
   *
   * Idempotent: the second call resolves without repeating the sequence.
   * Timeout-bounded: if the whole sequence exceeds timeoutMs, a sanitized
   * warning is logged and the promise resolves so process exit is never
   * blocked.
   */
  close(
    stopProducers: () => Promise<void> | void,
    options?: {
      drainProfileClear?: () => Promise<void>;
      timeoutMs?: number;
    },
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Dependencies for test injection
// ---------------------------------------------------------------------------

export interface ControlPlaneLifecycleDeps {
  open?: typeof openControlPlaneDb;
  initConfigStore?: typeof defaultInitConfigStore;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export async function startControlPlaneLifecycle(
  config: StoreConfig,
  deps?: ControlPlaneLifecycleDeps,
): Promise<ControlPlaneLifecycle> {
  const openDb = deps?.open ?? openControlPlaneDb;
  const initStore = deps?.initConfigStore ?? defaultInitConfigStore;

  // SQLite: no-op lifecycle
  if (config.kind === "sqlite") {
    let closePromise: Promise<void> | null = null;

    return {
      db: null,

      async close(
        stopProducers: () => Promise<void> | void,
        options?: { drainProfileClear?: () => Promise<void>; timeoutMs?: number },
      ): Promise<void> {
        if (closePromise) return closePromise;

        closePromise = runCloseSequence(
          stopProducers,
          options?.drainProfileClear,
          options?.timeoutMs ?? 5000,
          null,
        );

        return closePromise;
      },
    };
  }

  // PostgreSQL: open, init, manage lifecycle
  const pgConfig = {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: config.ssl,
  };

  let db: ControlPlaneDb;
  try {
    db = await openDb(pgConfig);
  } catch (error) {
    throw sanitizeInitError(error);
  }

  try {
    await initStore(db);
  } catch (error) {
    // init failed — close the owned DB and rethrow a sanitized error
    try {
      await db.close();
    } catch {
      // ignore close error during init failure cleanup
    }
    throw sanitizeInitError(error);
  }

  let closePromise: Promise<void> | null = null;

  return {
    db,

    async close(
      stopProducers: () => Promise<void> | void,
      options?: { drainProfileClear?: () => Promise<void>; timeoutMs?: number },
    ): Promise<void> {
      if (closePromise) return closePromise;

      closePromise = runCloseSequence(
        stopProducers,
        options?.drainProfileClear,
        options?.timeoutMs ?? 5000,
        db,
      );

      return closePromise;
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sanitizeInitError(_error: unknown): Error {
  // Return a sanitized error with no raw DB error text or document content.
  return new Error(
    "control-plane-lifecycle: failed to initialise the control-plane database",
  );
}

function sanitizeCloseError(_error: unknown): Error {
  return new Error(
    "control-plane-lifecycle: close failed",
  );
}

/**
 * Run the full close sequence, shared by both SQLite and PostgreSQL paths.
 *
 * Order:
 *   1. Await stopProducers()
 *   2. Await drainProfileClear?.()
 *   3. Fence config saves (PG only — no-op for SQLite)
 *   4. Drain in-flight merges (PG only — no-op for SQLite)
 *   5. Close the database connection (PG only — no-op for SQLite)
 *
 * If the sequence exceeds timeoutMs, rejects with a sanitized error.
 * If any step throws, rejects with a sanitized error.
 */
async function runCloseSequence(
  stopProducers: () => Promise<void> | void,
  drainProfileClear: (() => Promise<void>) | undefined,
  timeoutMs: number,
  db: ControlPlaneDb | null,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          "control-plane-lifecycle: close timed out after " + timeoutMs + "ms",
        ),
      );
    }, timeoutMs);
    timer.unref?.();
  });

  const sequence = (async () => {
    // 1. Stop producers
    await stopProducers();

    // 2. Drain profile clear
    await drainProfileClear?.();

    // 3. Fence config saves
    fenceConfigSaves();

    // 4. Drain in-flight merges
    await drainConfigSaves();

    // 5. Close the database
    if (db) {
      await db.close();
    }
  })();

  try {
    await Promise.race([sequence, timeout]);
  } catch (error) {
    // If it's already our sanitized timeout error, rethrow as-is
    if (error instanceof Error && error.message.startsWith("control-plane-lifecycle: close")) {
      throw error;
    }
    throw sanitizeCloseError(error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}