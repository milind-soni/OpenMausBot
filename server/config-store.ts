import type { ControlPlaneDb } from "./control-plane-db.ts";
import { parseStoredConfig } from "./config.ts";
import type { JsonObject } from "./schema.ts";

let pgDb: ControlPlaneDb | null = null;
let cachedDoc: JsonObject | null = null;

let writeLock: Promise<void> | null = null;

async function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  while (writeLock) {
    await writeLock;
  }
  let release: () => void;
  const lock = new Promise<void>((resolve) => { release = resolve; });
  writeLock = lock;
  try {
    return await fn();
  } finally {
    writeLock = null;
    release!();
  }
}

/**
 * Initialise the config store from the control-plane database.
 *
 * Reads the "config" document row and caches it in memory.  If the row is
 * absent the cache starts empty (defaults).  If the row exists but fails
 * parseStoredConfig validation, or the read itself fails, this rejects with
 * a clear error so the server can refuse to start.
 */
export async function initConfigStore(db: ControlPlaneDb): Promise<void> {
  let doc: unknown;
  try {
    doc = await db.getDocument("config");
  } catch (_error) {
    void _error;
    throw new Error(
      `config-store: failed to read the config document from the control-plane database`,
    );
  }

  if (doc === undefined) {
    pgDb = db;
    cachedDoc = {};
    return;
  }

  try {
    parseStoredConfig(doc as JsonObject);
  } catch (_error) {
    void _error;
    throw new Error(
      `config-store: the stored config document is invalid`,
    );
  }

  pgDb = db;
  cachedDoc = doc as JsonObject;
}

export function configBackend(): "file" | "postgres" {
  return pgDb !== null ? "postgres" : "file";
}

/**
 * Synchronous read of the stored config document.
 *
 * In postgres mode returns a defensive copy of the in-memory cache.  In file
 * mode delegates to the caller's file-based read path.
 */
export function readStoredDocument(fallback: () => JsonObject): JsonObject {
  if (pgDb !== null) {
    return structuredClone(cachedDoc ?? {});
  }
  return fallback();
}

/**
 * Atomically read the current cached document, apply a merge function, and
 * write the result through the database.  The entire read-merge-write-cache
 * sequence is serialised so concurrent disjoint patches do not lose updates.
 *
 * In file mode calls the fileWriter callback instead.
 */
export async function writeMergedDocument(
  merge: (current: JsonObject) => JsonObject,
  fileWriter: () => void,
): Promise<JsonObject> {
  if (pgDb !== null) {
    return await withWriteLock(async () => {
      const current = structuredClone(cachedDoc ?? {});
      const merged = merge(current);
      await pgDb!.putDocument("config", merged);
      cachedDoc = merged;
      return merged;
    });
  } else {
    fileWriter();
    return {};
  }
}

export function resetConfigStore(): void {
  pgDb = null;
  cachedDoc = null;
  writeLock = null;
}

export function assertDurableSaveAvailable(): void {
  if (pgDb !== null) {
    throw Object.assign(
      new Error(
        "The configuration is stored in the database, which does not support " +
        "synchronous saves. Use saveConfigDurable instead of saveConfig.",
      ),
      { status: 503 },
    );
  }
}