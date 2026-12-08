// Recovery helpers for flipped registry stop conditions (docs/design/threads-in-sqlite.md, section 4 (c2)).
// Every recovery choice moves replaced files aside (never deletes them) and rewrites registry.generation for the
// database it leaves in place so the next start does not stop again on evidence 3.
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { renameWithRetry, writeFileAtomic } from "./atomic.ts";
import { REGISTRY_DB, REGISTRY_DB_FILES, registryDbPath } from "./registry-db.ts";
import {
  REGISTRY_GENERATION_FILE,
  REGISTRY_STOP_EXIT_CODE,
  REGISTRY_STOP_FILE,
  RegistryLoadError,
  writeGenerationFile,
  type RegistryRecoveryChoice,
  type RegistryRecoveryChoiceId,
  type RegistryStopReason,
} from "./registry-flipped.ts";

export const REGISTRY_BACKUPS_DIR = "registry-backups";
export const REGISTRY_RECOVERY_ENV = "OMB_REGISTRY_RECOVERY";

export interface RegistryStopNotice {
  reason: RegistryStopReason;
  message: string;
  choices: readonly RegistryRecoveryChoice[];
  gap?: number;
  at: string;
}

export function writeRegistryStop(dataDir: string, notice: Omit<RegistryStopNotice, "at">): string {
  const file = join(dataDir, REGISTRY_STOP_FILE);
  writeFileAtomic(file, `${JSON.stringify({ ...notice, at: new Date().toISOString() }, null, 2)}\n`);
  try { chmodSync(file, 0o600); } catch {}
  return file;
}

export function readRegistryStop(dataDir: string): RegistryStopNotice | null {
  const file = join(dataDir, REGISTRY_STOP_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as RegistryStopNotice;
  } catch {
    return null;
  }
}

export function clearRegistryStop(dataDir: string): void {
  rmSync(join(dataDir, REGISTRY_STOP_FILE), { force: true });
}

function moveAside(file: string, tag: string, now: () => number = Date.now): string | null {
  if (!existsSync(file)) return null;
  const stamp = Math.floor(now());
  let dest = `${file}.${tag}-${stamp}`;
  for (let i = 1; existsSync(dest); i++) dest = `${file}.${tag}-${stamp}-${i}`;
  renameWithRetry(file, dest);
  return dest;
}

function moveDbAside(dataDir: string, tag: string, now: () => number = Date.now): string | null {
  const moved = moveAside(registryDbPath(dataDir), tag, now);
  for (const name of REGISTRY_DB_FILES) {
    if (name === REGISTRY_DB) continue;
    rmSync(join(dataDir, name), { force: true });
  }
  return moved;
}

export function listRegistryBackupCopies(dataDir: string): { path: string; mtimeMs: number }[] {
  const dir = join(dataDir, REGISTRY_BACKUPS_DIR);
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".db") || name.startsWith(REGISTRY_DB))
      .map((name) => {
        const full = join(dir, name);
        return { path: full, mtimeMs: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

function readDbIdentity(dbPath: string): { databaseId: string; generation: number } | null {
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const get = (k: string) => (db!.prepare("SELECT value FROM registry_meta WHERE key = ?").get(k) as { value?: unknown } | undefined)?.value;
    const databaseId = typeof get("database_id") === "string" ? (get("database_id") as string) : "";
    const generation = Number(get("generation") ?? "0") || 0;
    return databaseId ? { databaseId, generation } : null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

function syncGenerationFromDb(dataDir: string): void {
  const id = readDbIdentity(registryDbPath(dataDir));
  if (id) {
    writeGenerationFile(dataDir, id, true);
  } else {
    moveAside(join(dataDir, REGISTRY_GENERATION_FILE), "recovery");
  }
}

function alignRecordGenerations(dataDir: string, generation: number): void {
  for (const name of ["bots.json", "groups.json"] as const) {
    const file = join(dataDir, name);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (!Array.isArray(parsed)) continue;
      let changed = false;
      const updated = parsed.map((item) => {
        if (!item || typeof item !== "object") return item;
        const rec = item as Record<string, unknown>;
        const ti = rec.threadsIn as { generation?: unknown } | undefined;
        if (ti && typeof ti === "object" && typeof ti.generation === "number" && ti.generation > generation) {
          changed = true;
          return { ...rec, threadsIn: { generation } };
        }
        return item;
      });
      if (changed) {
        copyFileSync(file, `${file}.recovery-${Math.floor(Date.now())}`);
        writeFileAtomic(file, `${JSON.stringify(updated, null, 2)}\n`);
      }
    } catch {
    }
  }
}

/** Applies a chosen recovery action BEFORE registry.db is opened. Never deletes user data: replaced files are moved aside. */
export function applyRegistryRecovery(
  dataDir: string,
  choice: RegistryRecoveryChoiceId,
  now: () => number = Date.now,
): { ok: boolean; detail: string } {
  clearRegistryStop(dataDir);

  if (choice === "restore-copy") {
    const copies = listRegistryBackupCopies(dataDir);
    if (copies.length === 0) return { ok: false, detail: `No saved copies found in ${REGISTRY_BACKUPS_DIR}/` };
    const chosen = copies[0]!;
    moveDbAside(dataDir, "before-restore", now);
    copyFileSync(chosen.path, registryDbPath(dataDir));
    try { chmodSync(registryDbPath(dataDir), 0o600); } catch {}
    const id = readDbIdentity(registryDbPath(dataDir));
    if (id) {
      writeGenerationFile(dataDir, id, true);
      alignRecordGenerations(dataDir, id.generation);
    }
    return { ok: true, detail: `Restored ${REGISTRY_DB} from ${chosen.path}` };
  }

  if (choice === "before-rows") {
    const beforeBots = join(dataDir, "bots.before-rows.json");
    if (!existsSync(beforeBots)) return { ok: false, detail: "bots.before-rows.json does not exist" };
    moveDbAside(dataDir, "before-recovery", now);
    moveAside(join(dataDir, REGISTRY_GENERATION_FILE), "before-recovery", now);
    moveAside(join(dataDir, "bots.json"), "before-recovery", now);
    copyFileSync(beforeBots, join(dataDir, "bots.json"));
    const beforeGroups = join(dataDir, "groups.before-rows.json");
    if (existsSync(beforeGroups)) {
      moveAside(join(dataDir, "groups.json"), "before-recovery", now);
      copyFileSync(beforeGroups, join(dataDir, "groups.json"));
    }
    return { ok: true, detail: "Restored bots.before-rows.json and moved registry.db aside" };
  }

  if (choice === "take-inline") {
    moveDbAside(dataDir, "before-inline", now);
    moveAside(join(dataDir, REGISTRY_GENERATION_FILE), "before-inline", now);
    return { ok: true, detail: "Moved registry.db aside so startup imports inline threads from bots.json" };
  }

  if (choice === "keep-rows") {
    syncGenerationFromDb(dataDir);
    const id = readDbIdentity(registryDbPath(dataDir));
    if (id) alignRecordGenerations(dataDir, id.generation);
    return { ok: true, detail: "Aligned registry.generation and record generations to current registry.db" };
  }

  return { ok: false, detail: `Unknown recovery choice: ${String(choice)}` };
}

/** Applies any pending OMB_REGISTRY_RECOVERY choice before opening the store, and handles RegistryLoadError on boot. */
export function openStoreWithRecovery<T>(dataDir: string, desktopManaged: boolean, open: () => T): T {
  const pending = process.env[REGISTRY_RECOVERY_ENV]?.trim() as RegistryRecoveryChoiceId | undefined;
  if (pending) {
    const recovered = applyRegistryRecovery(dataDir, pending);
    console.warn(`[registry-recovery] ${pending}: ${recovered.detail}`);
  }
  try {
    const store = open();
    clearRegistryStop(dataDir);
    return store;
  } catch (error) {
    if (!(error instanceof RegistryLoadError)) throw error;
    if (desktopManaged) {
      writeRegistryStop(dataDir, { reason: error.reason, message: error.message, choices: error.choices, ...(error.gap !== undefined ? { gap: error.gap } : {}) });
    }
    console.error(error.message);
    process.exit(REGISTRY_STOP_EXIT_CODE);
  }
}
