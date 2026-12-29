// A full backup is many GB, and one request that carries all of it is cut on the way: Node ends a request whose body has
// not all arrived in five minutes (`requestTimeout`) with a 408 that has no body, and proxies in front of a hosted server
// keep limits of their own. So a backup goes up in parts, each a short request, comes down in ranges a cut download
// continues from, and is opened by a worker while the request that asked for it has long been answered.
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, lstatSync, rmSync, statfsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Worker } from "node:worker_threads";
import type { WorkspaceBackupPreviewProgress, WorkspaceBackupSummary } from "../shared/workspace-backup.ts";
import { userErrorFields } from "./user-errors.ts";

/** The most one part of an upload may carry: at the slowest pace a Team Cloud lets a body through (server/body-deadline.ts,
 * 128 KB a second) it still arrives well inside Node's five minutes. */
export const MAX_UPLOAD_PART_BYTES = 32 * 1024 ** 2;

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });

export const NO_ROOM_TEXT = "The disk ran out of room. Making a backup needs free space of about twice the size of the data it holds, and importing one about three times its size. Free some space and try again.";
/** How many times its own size an uploaded backup needs free: the file, what it holds once opened, and that unpacked. */
export const UPLOAD_ROOM_FACTOR = 3;

/** What a disk with no room left says, as a sentence a person can act on; null for any other failure. */
export function noRoomText(error: unknown): string | null {
  const text = error instanceof Error ? `${(error as NodeJS.ErrnoException).code ?? ""} ${error.message}` : "";
  return /\bENOSPC\b|\bEDQUOT\b|no space left on device/iu.test(text) ? NO_ROOM_TEXT : null;
}

/** What the system said of a file or folder (its message names a path on the server), as words that name none; null for
 * any other failure. */
export function diskErrorText(error: unknown): string | null {
  const system = error as NodeJS.ErrnoException | null;
  if (!(error instanceof Error) || typeof system?.code !== "string" || typeof system.syscall !== "string") return null;
  return noRoomText(error) ?? "The server could not read or write the backup's files. Try again.";
}

/** The bytes free for new files on the disk that holds `directory`; null where that can't be told. */
export function freeBytes(directory: string): number | null {
  try {
    const disk = statfsSync(directory), free = Number(disk.bavail) * Number(disk.bsize);
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch { return null; }
}

/** `file`, or the range of it the request asks for (one `bytes=from-to` range, as a download that was cut asks). The
 * validator is the file's size and time: a range for a file that changed since gets the whole file. */
export async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, headers: Record<string, string>): Promise<void> {
  const stat = statSync(file), size = stat.size;
  const etag = `"${size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
  const base = { ...headers, "accept-ranges": "bytes", etag };
  const asked = typeof req.headers.range === "string" ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range.trim()) : null;
  const fresh = req.headers["if-range"] === undefined || req.headers["if-range"] === etag;
  if (!asked || !fresh) {
    res.writeHead(200, { ...base, "content-length": size });
    await pipeline(createReadStream(file), res);
    return;
  }
  const start = Number(asked[1]), end = asked[2] === "" ? size - 1 : Math.min(Number(asked[2]), size - 1);
  if (!Number.isSafeInteger(start) || start >= size || end < start) {
    res.writeHead(416, { ...base, "content-range": `bytes */${size}`, "content-length": 0 });
    res.end();
    return;
  }
  res.writeHead(206, { ...base, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}` });
  await pipeline(createReadStream(file, { start, end }), res);
}

/** One part of an upload, written into `file` at `offset`: all `length` bytes of it, or an error. An error is `cut` when
 * the part only stopped arriving (what was written of it is written over by its next try); any other is one that sending
 * the part again does not cure. `stop` ends the writing. */
export async function writeUploadPart(req: IncomingMessage, file: string, offset: number, length: number, stop?: AbortSignal): Promise<void> {
  let bytes = 0, over = false;
  const counted = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length;
    over = bytes > length;
    callback(over ? failure("The upload was larger than it said.", 413) : null, chunk);
  } });
  try {
    await pipeline(req.iterator({ destroyOnReturn: false }), counted, createWriteStream(file, { flags: "r+", start: offset }), { signal: stop });
  } catch (error) {
    // The file's own failure (no room, no file, a disk that went away) is the system's word on writing it.
    const disk = /^(?:open|write|writev|close)$/u.test((error as NodeJS.ErrnoException | null)?.syscall ?? "");
    if (disk || over || stop?.aborted || !(error instanceof Error)) throw error;
    throw Object.assign(error, { cut: true });
  }
  if (bytes !== length) throw Object.assign(failure("The upload was incomplete. Try again."), { cut: true });
}

/** `offset` and `total` of an upload part, from its address. */
export function uploadPartOf(req: IncomingMessage, maxBytes: number): { offset: number; total: number; length: number } {
  const query = new URL(req.url ?? "/", "http://localhost").searchParams;
  const offset = Number(query.get("offset")), total = Number(query.get("total")), length = Number(req.headers["content-length"]);
  if (!Number.isSafeInteger(total) || total <= 0 || total > maxBytes) throw failure("Select a backup containing no more than 50 GB of workspace data.", 413);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= total) throw failure("Invalid backup upload.");
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_UPLOAD_PART_BYTES || offset + length > total) throw failure("Invalid backup upload.", 413);
  return { offset, total, length };
}

/** `stageWorkspaceBackup` off the request thread: it decrypts, unpacks and hashes every file of the backup, which for a
 * large one would hold the server's only thread (and every other request) for minutes. */
export async function stageWorkspaceBackupInWorker(
  dataDir: string,
  archivePath: string,
  options: { password: string; currentAppVersion?: string; onProgress?: (progress: WorkspaceBackupPreviewProgress) => void; signal?: AbortSignal },
): Promise<{ id: string; summary: WorkspaceBackupSummary }> {
  const source = new URL("./workspace-backup.worker.ts", import.meta.url);
  const { onProgress, signal, ...workerOptions } = options;
  const jobId = randomUUID();
  let completed = false;
  const worker = new Worker(existsSync(source) ? source : new URL("./workspace-backup.worker.js", import.meta.url), {
    workerData: { task: "stage", dataDir, archivePath, options: workerOptions, jobId }, execArgv: [],
  });
  const stop = () => void worker.terminate();
  try {
    const result = await new Promise<{ id: string; summary: WorkspaceBackupSummary }>((resolveStaged, reject) => {
      let settled = false;
      const done = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
      const failed = () => done(() => reject(new Error("The backup worker stopped before completing. Try again.")));
      worker.on("message", (reply: { progress?: WorkspaceBackupPreviewProgress; result?: { id: string; summary: WorkspaceBackupSummary }; error?: string } & ReturnType<typeof userErrorFields>) => {
        if (reply.progress) { onProgress?.(reply.progress); return; }
        if (reply.result) done(() => resolveStaged(reply.result!));
        else if (reply.error) done(() => reject(Object.assign(new Error(reply.error), userErrorFields(reply))));
        else failed();
      });
      worker.once("error", failed); worker.once("exit", failed);
      if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
    });
    completed = true;
    return result;
  } finally {
    signal?.removeEventListener("abort", stop);
    await worker.terminate();
    if (!completed) {
      const orphaned = join(dataDir, ".backups", jobId);
      try {
        if (existsSync(orphaned) && lstatSync(orphaned).isDirectory() && !lstatSync(orphaned).isSymbolicLink()) {
          rmSync(orphaned, { recursive: true, force: true });
        }
      } catch {}
    }
  }
}
