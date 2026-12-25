// Opt-in size cap for per-thread NDJSON logs: keep the newest half, cut on a line boundary, same filename.
// Asynchronous throughout: the log target can be a stalled or unreachable filesystem, and a synchronous
// stat or open of it would freeze the server's event loop (a symlinked file on a hung external volume did).
// Removing a log belongs here as well: a trim that is still running must not put the log back once it is gone.
import { rmSync, unlinkSync } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";

/** Where no limit is set, each conversation's event log is still trimmed (to its newest half) past this: one runaway
 * conversation, or hundreds of long ones across many bots, cannot fill the disk. Transcripts are never trimmed. */
export const DEFAULT_THREAD_EVENT_LOG_MAX_BYTES = 256 * 1024 * 1024;

/** The cap the logs are trimmed to: the person's limit (config's threadEventLogMaxBytes), or the default ceiling. */
export const threadLogCapOrDefault = (cap: number | null): number => cap ?? DEFAULT_THREAD_EVENT_LOG_MAX_BYTES;

let capProvider: () => number | null = () => null;

export function bindThreadLogCapProvider(provider: () => number | null): void {
  capProvider = provider;
}

export function currentThreadLogCap(): number | null {
  try {
    return capProvider();
  } catch {
    return null;
  }
}

const knownSizes = new Map<string, number>();

/** Trims in flight, so a removal that lands mid-trim can stop that trim from putting the log back. */
const inFlightTrims = new Map<string, { cancelled: boolean }>();

export function forgetThreadLogSize(file: string): void {
  knownSizes.delete(file);
}

/**
 * The log is being removed while a trim may be in flight, so that trim must not restore it: the rename at the
 * end of the trim would otherwise put the log back after the removal, and the staged copy would be left behind.
 */
export function cancelThreadLogTrim(file: string): void {
  const trim = inFlightTrims.get(file);
  if (trim) trim.cancelled = true;
}

/** Removes a log and the copy a trim stages beside it; returns whether the log was there. */
export function removeThreadLog(file: string): boolean {
  cancelThreadLogTrim(file);
  forgetThreadLogSize(file);
  let removed = false;
  try {
    unlinkSync(file);
    removed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  try {
    rmSync(`${file}.trim`, { force: true });
  } catch {
  }
  return removed;
}

export async function capThreadLog(file: string, maxBytes: number | null, appendedBytes?: number): Promise<void> {
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes <= 0) return forgetThreadLogSize(file);
  if (typeof appendedBytes === "number" && appendedBytes >= 0) {
    const cached = knownSizes.get(file);
    if (cached !== undefined) {
      const estimated = cached + appendedBytes;
      if (estimated <= maxBytes) {
        knownSizes.set(file, estimated);
        return;
      }
    }
  }
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    knownSizes.delete(file);
    return;
  }
  if (size <= maxBytes) {
    if (knownSizes.size >= 4096) knownSizes.clear();
    knownSizes.set(file, size);
    return;
  }
  await trimToTail(file, Math.max(1, Math.floor(maxBytes / 2)));
  try {
    if (knownSizes.size >= 4096) knownSizes.clear();
    knownSizes.set(file, (await stat(file)).size);
  } catch {
    knownSizes.delete(file);
  }
}

async function trimToTail(file: string, keepBytes: number): Promise<void> {
  const staging = `${file}.trim`;
  const trim = { cancelled: false };
  inFlightTrims.set(file, trim);
  try {
    const source = await open(file, "r");
    try {
      const size = (await source.stat()).size;
      const start = Math.max(0, size - keepBytes);
      const window = Buffer.allocUnsafe(size - start);
      // A read may return fewer bytes than asked; zero means the file shrank, so leave it.
      let filled = 0;
      while (filled < window.length) {
        const { bytesRead } = await source.read(window, filled, window.length - filled, start + filled);
        if (bytesRead === 0) return;
        filled += bytesRead;
      }
      // Start on a record boundary; a window with no newline is one oversized record, so leave the file alone.
      const firstNewline = window.indexOf(0x0a);
      if (firstNewline === -1 || firstNewline + 1 >= window.length) return;
      const target = await open(staging, "w", 0o600);
      try {
        // A write can stop short too; zero progress is a failure.
        let written = firstNewline + 1;
        while (written < window.length) {
          const { bytesWritten } = await target.write(window, written, window.length - written);
          if (bytesWritten === 0) throw new Error(`no progress writing ${staging}`);
          written += bytesWritten;
        }
      } finally {
        await target.close();
      }
    } finally {
      await source.close();
    }
    if (trim.cancelled) {
      // The log was removed while its tail was staged: leave it removed and drop the staged copy.
      await rm(staging, { force: true });
      return;
    }
    await rename(staging, file);
    if (trim.cancelled) {
      // The removal landed while the rename was in flight, so drop the log the rename just put back.
      await rm(file, { force: true });
    }
  } catch {
    try {
      await rm(staging, { force: true });
    } catch {
    }
  } finally {
    if (inFlightTrims.get(file) === trim) inFlightTrims.delete(file);
  }
}
