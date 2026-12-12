// A backup file sent to the server in parts, and checked there by a job this page asks after: no request stays open for
// as long as a multi-GB file takes (server/workspace-backup-transfer.ts says what cuts one that does).
import type { WorkspaceBackupPreviewStatus, WorkspaceBackupSummary } from "../../shared/workspace-backup";
import { randomUuid } from "./random-uuid";

type Api = <T>(path: string, init?: RequestInit & { timeoutMs?: number }) => Promise<T>;
type Progress = { id: string; received: number; total: number; complete: boolean };

/** One part: small enough to arrive in a few minutes on a slow line, large enough that 50 GB is not a million requests. */
export const UPLOAD_PART_BYTES = 8 * 1024 ** 2;
const PART_TIMEOUT_MS = 4 * 60_000;
/** How many tries in a row may fail (no answer, a cut connection, a busy proxy) before the upload gives up. */
const MAX_FAILURES = 8;
/** How many times one upload may start again from its first byte (the server holds nothing of it any more). */
const MAX_RESTARTS = 3;
const POLL_MS = 2_000;
/** How long the check of an uploaded backup may go unanswered before this page gives up asking. */
const UNANSWERED_MS = 10 * 60_000;

const backoff = (failures: number) => Math.min(30_000, 1_000 * 2 ** failures);
const statusOf = (cause: unknown) => (cause as { status?: number } | null)?.status;
/** A failure that says nothing about the request itself: the network, a timeout, a proxy or a restarting server. */
export function passing(cause: unknown): boolean {
  const status = statusOf(cause);
  return status === undefined || status === 408 || status === 425 || status === 429 || status >= 500;
}
const progressOf = (value: unknown): Progress | null => {
  const said = value as Partial<Progress> | null;
  return said && typeof said.received === "number" && typeof said.total === "number" ? said as Progress : null;
};

export interface BackupTransferOptions {
  api: Api;
  signal?: AbortSignal;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Tells the server to keep nothing of the upload `id`: it was given up, or its dialog was closed. Never waited on. */
export function cancelBackupUpload(id: string, api: Api): void {
  // Whatever becomes of it, it changes nothing about how the upload ended.
  try { void Promise.resolve(api(`/api/workspace-backup/uploads/${id}`, { method: "DELETE", timeoutMs: 30_000, keepalive: true })).catch(() => {}); } catch {}
}

/** `file`, uploaded part by part; the id the server holds it under. A part that fails is sent again from where the
 * server says the upload stands, so a cut connection costs one part, never the file. An upload that ends any other way
 * than whole (given up, refused, its dialog closed) is cancelled at the server, which then keeps nothing of it. */
export async function uploadBackupFile(file: Blob, onProgress: (sent: number, total: number) => void, options: BackupTransferOptions): Promise<string> {
  const id = randomUuid();
  try { return await sendParts(id, file, onProgress, options); } catch (cause) { cancelBackupUpload(id, options.api); throw cause; }
}

async function sendParts(id: string, file: Blob, onProgress: (sent: number, total: number) => void, { api, signal, wait = pause }: BackupTransferOptions): Promise<string> {
  const total = file.size, path = `/api/workspace-backup/uploads/${id}`;
  let offset = 0, failures = 0, restarts = 0;
  onProgress(0, total);
  for (;;) {
    signal?.throwIfAborted();
    try {
      const said = await api<Progress>(`${path}?offset=${offset}&total=${total}`, {
        method: "PUT", headers: { "content-type": "application/octet-stream" },
        body: file.slice(offset, Math.min(total, offset + UPLOAD_PART_BYTES)), timeoutMs: PART_TIMEOUT_MS, signal,
      });
      if (!progressOf(said)) throw Object.assign(new Error("Invalid backup upload status."), { status: 400 });
      failures = 0;
      offset = said.received;
      onProgress(offset, total);
      if (said.complete) return id;
    } catch (cause) {
      signal?.throwIfAborted();
      // Out of turn (an earlier try of this part did arrive): the server says where the upload stands.
      const stands = statusOf(cause) === 409 ? progressOf((cause as { body?: unknown }).body) : null;
      if (stands && stands.total === total) {
        if (++failures > MAX_FAILURES) throw cause;
        // Standing where this part starts: the server is still writing an earlier try of it. Not asked again at once.
        if (stands.received === offset) await wait(backoff(failures));
        offset = stands.received;
        continue;
      }
      // Nothing held under this id any more (the server started again): from the start, as when it is asked below.
      if (statusOf(cause) === 404 && offset > 0) {
        // Counted over the whole upload: parts that arrive between two restarts do not make a third one free.
        if (++failures > MAX_FAILURES || ++restarts > MAX_RESTARTS) throw cause;
        offset = 0;
        onProgress(0, total);
        continue;
      }
      if (!passing(cause) || ++failures > MAX_FAILURES) throw cause;
      await wait(backoff(failures));
      // What arrived of the part that failed is not known here: ask.
      try {
        const held = await api<Progress>(path, { timeoutMs: 30_000, signal });
        if (held.complete) return id;
        offset = held.received;
      } catch (asked) {
        signal?.throwIfAborted();
        // Nothing held under this id (the first part never arrived, or the server started again): from the start.
        if (statusOf(asked) === 404) { if (offset > 0 && ++restarts > MAX_RESTARTS) throw asked; offset = 0; }
        else if (!passing(asked)) throw asked;
      }
    }
  }
}

/** The uploaded backup `uploadId`, opened and checked by the server: a job started once and asked after. */
export async function previewUploadedBackup(uploadId: string, password: string, { api, signal, wait = pause, now = Date.now }: BackupTransferOptions): Promise<{ id: string; summary: WorkspaceBackupSummary }> {
  const path = `/api/workspace-backup/preview-jobs/${randomUuid()}`;
  let started = false, lostSince: number | null = null;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const job = await api<WorkspaceBackupPreviewStatus>(path, started ? { timeoutMs: 30_000, signal }
        : { method: "POST", body: JSON.stringify({ id: uploadId, password }), timeoutMs: 30_000, signal });
      started = true;
      lostSince = null;
      if (job.state === "ready") return { id: job.id, summary: job.summary };
      if (job.state === "failed") throw Object.assign(new Error(job.error), { failed: job });
      if (job.state !== "running") throw Object.assign(new Error("Invalid backup check status."), { failed: true });
    } catch (cause) {
      signal?.throwIfAborted();
      if ((cause as { failed?: unknown }).failed || !passing(cause)) throw cause;
      lostSince ??= now();
      if (now() - lostSince >= UNANSWERED_MS) throw cause;
    }
    await wait(POLL_MS);
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
