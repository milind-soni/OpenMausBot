// registry.generation (docs/design/threads-in-sqlite.md, section 2): the evidence outside registry.db that commits
// happened. One fixed-width line, `{"database":"<database_id>","generation":N,"sum":"…"}`, padded with spaces and
// rewritten in place (no temp file, no rename) after every commit of a flipped folder. A torn or unreadable file, or
// one whose checksum does not match, counts as missing, which is never evidence on its own.
// `accepted` is written only by a recovery choice: a person chose to go on with this database at this generation, so
// the start that follows does not stop on records that are newer than it (registry-flipped-load.ts).
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

export const REGISTRY_GENERATION_FILE = "registry.generation";
const WIDTH = 192;

export interface GenerationMark {
  /** The database_id of the registry.db this names (cloud-backup-stage.ts reads the same field). */
  database: string;
  generation: number;
  accepted?: number;
  /** What the acceptance answers: the stop's reason, or "restore-copy" for a copy a person chose. It covers that and
   * nothing else. */
  for?: string;
}

/** Test seam: a failure of the next writes ("synced": only of writes that must be synced). */
export const generationFaults = { fail: null as null | "all" | "synced" };

const sumOf = (mark: GenerationMark): string =>
  createHash("sha256").update(`${mark.database}\n${mark.generation}\n${mark.accepted ?? ""}\n${mark.for ?? ""}`).digest("hex").slice(0, 16);

export function generationLine(mark: GenerationMark): string {
  const text = JSON.stringify({ database: mark.database, generation: mark.generation, ...(mark.accepted !== undefined ? { accepted: mark.accepted, ...(mark.for ? { for: mark.for } : {}) } : {}), sum: sumOf(mark) });
  return `${text.padEnd(WIDTH - 1, " ")}\n`;
}

export function readGenerationFile(dataDir: string): GenerationMark | null {
  const file = join(dataDir, REGISTRY_GENERATION_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8").trim()) as { database?: unknown; generation?: unknown; accepted?: unknown; for?: unknown; sum?: unknown } | null;
    if (!raw || typeof raw.database !== "string" || !raw.database || typeof raw.generation !== "number" || !Number.isSafeInteger(raw.generation)) return null;
    const mark: GenerationMark = { database: raw.database, generation: raw.generation, ...(typeof raw.accepted === "number" && Number.isSafeInteger(raw.accepted) ? { accepted: raw.accepted, ...(typeof raw.for === "string" && /^[a-z_+-]{1,60}$/.test(raw.for) ? { for: raw.for } : {}) } : {}) };
    return raw.sum === sumOf(mark) ? mark : null;
  } catch {
    return null;
  }
}

/** Rewrites the file in place; `sync` flushes it (and, for a new file, its folder) before returning. Throws on failure. */
export function writeGenerationFile(dataDir: string, mark: GenerationMark, sync: boolean): void {
  if (generationFaults.fail === "all" || (generationFaults.fail === "synced" && sync)) {
    throw Object.assign(new Error("injected registry.generation write failure"), { code: "ENOSPC" });
  }
  const file = join(dataDir, REGISTRY_GENERATION_FILE);
  const created = !existsSync(file);
  const line = Buffer.from(generationLine(mark), "utf8");
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT, 0o600);
  try {
    let offset = 0;
    while (offset < line.length) {
      const written = writeSync(fd, line, offset, line.length - offset, offset);
      if (written === 0) throw new Error("registry.generation write made no progress");
      offset += written;
    }
    ftruncateSync(fd, line.length);
    if (sync) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (sync && created && process.platform !== "win32") {
    const dirFd = openSync(dataDir, "r");
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  }
}
