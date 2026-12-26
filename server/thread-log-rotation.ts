// Opt-in size cap for per-thread NDJSON logs: keep the newest half, cut on a line boundary, same filename.
// Asynchronous throughout: the log target can be a stalled or unreachable filesystem, and a synchronous
// stat or open of it would freeze the server's event loop (a symlinked file on a hung external volume did).
import { unlinkSync } from "node:fs";
import { appendFile, open, rename, rm, stat } from "node:fs/promises";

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

export type ThreadLogAppend = (path: string, data: string, options?: { mode?: number }) => void | Promise<void>;

/** A log write that runs for longer is stuck: its disk does not answer. */
export const STUCK_MS = 500;

/** The logs being written: an append, and the trim that may follow it. `removed` once the log was deleted meanwhile. */
const writing = new Map<string, { since: number; removed: boolean }>();

/** Appends to a conversation's log and keeps the log within its cap. The caller makes one append to a log at a time. */
export async function appendThreadLog(file: string, payload: string, append: ThreadLogAppend = appendFile): Promise<void> {
  const write = { since: Date.now(), removed: false };
  writing.set(file, write);
  try {
    await append(file, payload, { mode: 0o600 });
    await capThreadLog(file, currentThreadLogCap(), Buffer.byteLength(payload));
  } catch (error) {
    knownSizes.delete(file);
    // Windows refuses to open a file at the moment it is deleted. What a deleted log was to get is not missed.
    if (!write.removed) throw error;
  } finally {
    writing.delete(file);
    if (write.removed) await rm(file, { force: true }).catch(() => {});
  }
}

/** Deletes a conversation's log; false when there is none. One being written is deleted again when that write is over, so
 * it does not come back. */
export function removeThreadLog(file: string): boolean {
  knownSizes.delete(file);
  const write = writing.get(file);
  if (write) write.removed = true;
  try {
    unlinkSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    return false;
  }
}

/** Ends the process. Node waits for its file threads as it exits, and a stuck log keeps one of them for good, so with one
 * the process is killed once every exit handler has run. */
export function exitPastStuckLogs(code: number): never {
  const now = Date.now();
  if ([...writing.values()].some((write) => now - write.since > STUCK_MS)) process.once("exit", () => process.kill(process.pid, "SIGKILL"));
  process.exit(code);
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
    await rename(staging, file);
  } catch {
    try {
      await rm(staging, { force: true });
    } catch {
    }
  }
}
