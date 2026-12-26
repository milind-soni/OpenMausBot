// Opt-in size cap for per-thread NDJSON logs: keep the newest half, cut on a line boundary, same filename.
import { closeSync, fstatSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";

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

export function forgetThreadLogSize(file: string): void {
  knownSizes.delete(file);
}

export function capThreadLog(file: string, maxBytes: number | null, appendedBytes?: number): void {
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
    size = statSync(file).size;
  } catch {
    knownSizes.delete(file);
    return;
  }
  if (size <= maxBytes) {
    if (knownSizes.size >= 4096) knownSizes.clear();
    knownSizes.set(file, size);
    return;
  }
  trimToTail(file, Math.max(1, Math.floor(maxBytes / 2)));
  try {
    if (knownSizes.size >= 4096) knownSizes.clear();
    knownSizes.set(file, statSync(file).size);
  } catch {
    knownSizes.delete(file);
  }
}

function trimToTail(file: string, keepBytes: number): void {
  const staging = `${file}.trim`;
  try {
    const source = openSync(file, "r");
    try {
      const size = fstatSync(source).size;
      const start = Math.max(0, size - keepBytes);
      const window = Buffer.allocUnsafe(size - start);
      // readSync may return fewer bytes than asked; zero means the file shrank, so leave it.
      let filled = 0;
      while (filled < window.length) {
        const count = readSync(source, window, filled, window.length - filled, start + filled);
        if (count === 0) return;
        filled += count;
      }
      // Start on a record boundary; a window with no newline is one oversized record, so leave the file alone.
      const firstNewline = window.indexOf(0x0a);
      if (firstNewline === -1 || firstNewline + 1 >= window.length) return;
      const target = openSync(staging, "w", 0o600);
      try {
        // writeSync can stop short too; zero progress is a failure.
        let written = firstNewline + 1;
        while (written < window.length) {
          const count = writeSync(target, window, written, window.length - written);
          if (count === 0) throw new Error(`no progress writing ${staging}`);
          written += count;
        }
      } finally {
        closeSync(target);
      }
    } finally {
      closeSync(source);
    }
    renameSync(staging, file);
  } catch {
    try {
      rmSync(staging, { force: true });
    } catch {
    }
  }
}
