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
    let closed = false;

    return {
      db: null,

      async close(
        stopProducers: () => Promise<void> | void,
        options?: { drainProfileClear?: () => Promise<void>; timeoutMs?: number },
      ): Promise<void> {
        if (closed) return;
        closed = true;

        const timeoutMs = options?.timeoutMs ?? 5000;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.warn(
              "control-plane-lifecycle: close timed out after " + timeoutMs + "ms",
            );
            resolve();
          }, timeoutMs);
          timer.unref?.();
        });

        const sequence = (async () => {
          await stopProducers();
          await options?.drainProfileClear?.();
        })();

        await Promise.race([sequence, timeout]);
        if (timer) clearTimeout(timer);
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

  let closed = false;

  return {
    db,

    async close(
      stopProducers: () => Promise<void> | void,
      options?: { drainProfileClear?: () => Promise<void>; timeoutMs?: number },
    ): Promise<void> {
      if (closed) return;
      closed = true;

      const timeoutMs = options?.timeoutMs ?? 5000;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.warn(
            "control-plane-lifecycle: close timed out after " + timeoutMs + "ms",
          );
          resolve();
        }, timeoutMs);
        timer.unref?.();
      });

      const sequence = (async () => {
        try {
          // 1. Stop producers
          await stopProducers();

          // 2. Drain profile clear
          await options?.drainProfileClear?.();

          // 3. Fence config saves
          fenceConfigSaves();

          // 4. Drain in-flight merges
          await drainConfigSaves();

          // 5. Close the database
          await db.close();
        } catch (error) {
          console.warn(
            "control-plane-lifecycle: close error: " +
              (error instanceof Error ? error.message : String(error)),
          );
        }
      })();

      await Promise.race([sequence, timeout]);

      if (timer) clearTimeout(timer);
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