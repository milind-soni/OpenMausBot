import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { WorkspaceBackupExportStatus, WorkspaceBackupPreviewStatus } from "../shared/workspace-backup.ts";
import { WORKSPACE_BACKUP_CLIENT_KEYS } from "../shared/workspace-backup-client.ts";
import {
  createWorkspaceBackup, commitPendingWorkspaceRestore,
  MAX_WORKSPACE_BACKUP_UPLOAD_BYTES,
  removeWorkspaceBackupJob,
  type WorkspaceBackupSummary,
} from "./workspace-backup.ts";
import type { RequestAuth } from "./request-auth.ts";
import { noRoomText, sendFile, stageWorkspaceBackupInWorker, uploadPartOf, writeUploadPart } from "./workspace-backup-transfer.ts";
import { userErrorFields } from "./user-errors.ts";

/** For the gate's flush (server/index.ts): each bot's Data tables written into their files and let go. */
export { releaseDataForBackup } from "./workspace-backup-databases.ts";

const PREFIX = "/api/workspace-backup";
const MAX_UPLOAD_BYTES = MAX_WORKSPACE_BACKUP_UPLOAD_BYTES;
const MAX_CLIENT_STATE_BYTES = 2 * 1024 ** 2;
const EXPIRES_MS = 60 * 60_000;
/** The longest an export may run: one that never ends would hold the workspace's gate (every request refused, schedules
 * paused) for good. */
export const EXPORT_MAX_MS = 6 * 60 * 60_000;
/** How often an export job looks whether the session that started it is still signed in. */
const SESSION_CHECK_MS = 30_000;
const passwordSchema = z.string().min(12, "Use a password of at least 12 characters.").max(1024);
const exportSchema = z.object({ password: passwordSchema, clientState: z.record(z.string(), z.string()).default({}) });
const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
/** `uploading`: a backup file arriving in parts (`received` of `total` bytes so far); it is an `upload` once whole. */
type Artifact = { owner: string; kind: "download" | "uploading" | "upload" | "staged"; path?: string; expires: number; summary?: WorkspaceBackupSummary; keepUntilExpiry?: boolean; received?: number; total?: number; writing?: boolean };
type RestoreResult = { id?: string; restored?: boolean; safetyCopyPath?: string; clientState?: Record<string, string> };
type ExportJob =
  | Exclude<WorkspaceBackupExportStatus, { state: "ready" }>
  | { state: "ready"; id: string; filename: string; expiresAt: number };

function backupError(error: unknown) {
  return {
    error: error instanceof z.ZodError ? error.issues[0]?.message ?? "Invalid backup request." : noRoomText(error) ?? (error instanceof Error ? error.message : "Backup failed."),
    ...userErrorFields(error),
  };
}

export function isWorkspaceBackupSessionControl(method: string, path: string): boolean {
  return (method === "GET" && path === "/api/auth/sessions") ||
    (method === "POST" && path === "/api/auth/logout") ||
    (method === "DELETE" && /^\/api\/auth\/sessions\/[\w-]+$/.test(path));
}

/** Admin-only; passwords and raw credential metadata never appear in URLs, responses, logs or broadcasts. */
export function createWorkspaceBackupRoutes(options: {
  dataDir: string;
  appVersion: string;
  readBody: (req: IncomingMessage, limit?: number) => Promise<unknown>;
  exclusive: <T>(work: () => Promise<T>, keepLocked?: boolean) => Promise<T>;
  authorized: (req: IncomingMessage, auth: RequestAuth) => boolean;
  status: () => { busy: boolean; pendingRestore: boolean };
  restored: RestoreResult;
  /** Starts this server again so startup installs a committed restore. Given only where a launcher always starts it
   * again (My Cloud), since the person there has no app to quit or process to restart. */
  restart?: () => void;
  /** EXPORT_MAX_MS unless given. */
  exportMaxMs?: number;
  /** SESSION_CHECK_MS unless given. */
  sessionCheckMs?: number;
}) {
  const artifacts = new Map<string, Artifact>();
  const exportJobs = new Map<string, ExportJob>();
  const previewJobs = new Map<string, WorkspaceBackupPreviewStatus>();
  let operating = false;
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const owner = (auth: RequestAuth) => auth.kind === "session" ? auth.session.id : "local-owner";
  const check = (req: IncomingMessage, auth: RequestAuth) => {
    if (!options.authorized(req, auth)) throw failure("Your session changed. Reopen Backups and try again.", 403);
  };
  function remove(id: string, artifact: Artifact) {
    if (artifact.path) { try { unlinkSync(artifact.path); } catch {} }
    if (artifact.kind !== "upload" && artifact.kind !== "uploading") { try { removeWorkspaceBackupJob(options.dataDir, id); } catch {} }
    artifacts.delete(id);
  }
  // Reclaim only old app-named jobs, never safety copies or pending/committed recovery state.
  function reclaimAbandoned() {
    const root = join(options.dataDir, ".backups");
    if (!existsSync(root) || lstatSync(root).isSymbolicLink()) return;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
      const directory = join(root, entry.name);
      const delay = statSync(directory).mtimeMs + EXPIRES_MS - Date.now();
      const reclaim = () => { try { removeWorkspaceBackupJob(options.dataDir, entry.name); } catch {} };
      if (delay <= 0) reclaim();
      else setTimeout(reclaim, Math.min(delay, EXPIRES_MS)).unref();
    }
    const uploads = join(root, "uploads");
    if (!existsSync(uploads) || lstatSync(uploads).isSymbolicLink()) return;
    for (const entry of readdirSync(uploads, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9-]{36}\.ombbackup$/.test(entry.name)) continue;
      const file = join(uploads, entry.name);
      if (statSync(file).mtimeMs + EXPIRES_MS <= Date.now()) { try { unlinkSync(file); } catch {} }
    }
  }
  try { reclaimAbandoned(); } catch {}
  function expire() {
    for (const [id, artifact] of artifacts) {
      if (artifact.expires > Date.now()) continue;
      remove(id, artifact);
    }
  }
  function replacePrevious(auth: RequestAuth, kinds: Artifact["kind"][]) {
    expire();
    for (const [id, artifact] of artifacts) {
      if (artifact.owner === owner(auth) && kinds.includes(artifact.kind) && !artifact.keepUntilExpiry) remove(id, artifact);
    }
  }
  const get = (id: unknown, auth: RequestAuth, kind: Artifact["kind"]) => {
    expire();
    const artifact = typeof id === "string" ? artifacts.get(id) : undefined;
    if (!artifact || artifact.owner !== owner(auth) || artifact.kind !== kind) {
      throw failure("This backup has expired or belongs to another session. Select the file again.", 404);
    }
    return artifact;
  };
  async function operate<T>(work: () => Promise<T>): Promise<T> {
    if (operating) throw failure("Another backup operation is in progress. Wait for it to finish.", 409);
    operating = true;
    try { return await work(); } finally { operating = false; }
  }
  async function readExport(req: IncomingMessage) {
    const body = exportSchema.parse(await options.readBody(req, MAX_CLIENT_STATE_BYTES + 8 * 1024));
    if (Buffer.byteLength(JSON.stringify(body.clientState)) > MAX_CLIENT_STATE_BYTES) throw failure("Saved drafts exceed the 2 MB backup preference limit.", 413);
    const clientState = Object.fromEntries(Object.entries(body.clientState).filter(([key]) => WORKSPACE_BACKUP_CLIENT_KEYS.includes(key as typeof WORKSPACE_BACKUP_CLIENT_KEYS[number])));
    return { password: body.password, clientState };
  }
  /** `stop`: the export is abandoned, as when the client of one that answers only once it is made hangs up. */
  function runExport(req: IncomingMessage, auth: RequestAuth, input: z.infer<typeof exportSchema>, keepUntilExpiry = false, stop?: AbortSignal) {
    const capped = AbortSignal.timeout(options.exportMaxMs ?? EXPORT_MAX_MS), signal = stop ? AbortSignal.any([stop, capped]) : capped;
    return operate(async () => {
      // Abandoned before it started: the workspace is not paused for it.
      if (stop?.aborted) throw failure("The backup worker stopped before completing. Try again.", 409);
      const result = await options.exclusive(async () => {
        check(req, auth);
        if (keepUntilExpiry) expire();
        else replacePrevious(auth, ["download"]);
        if (artifacts.size >= 4) throw failure("There are already four backup files in progress. Restart or wait an hour before creating another.", 409);
        return createWorkspaceBackup(options.dataDir, { ...input, appVersion: options.appVersion }, signal);
      });
      try {
        check(req, auth);
        const bytes = statSync(result.path).size, expiresAt = Date.now() + EXPIRES_MS;
        artifacts.set(result.id, { owner: owner(auth), kind: "download", path: result.path, summary: result.summary, expires: expiresAt, keepUntilExpiry });
        return { id: result.id, filename: `OpenMausBot-${result.summary.createdAt.slice(0, 10)}.ombbackup`, bytes, summary: result.summary, expiresAt };
      } catch (error) {
        removeWorkspaceBackupJob(options.dataDir, result.id);
        throw error;
      }
    });
  }
  function finishExport(key: string, status: Exclude<ExportJob, { state: "running" }>) {
    exportJobs.set(key, status);
    const forget = () => {
      const artifact = status.state === "ready" ? artifacts.get(status.id) : undefined;
      // A file still being downloaded, or downloaded lately, is kept (its download moves `expires` on): so is its job.
      if (artifact && artifact.expires > Date.now()) return void setTimeout(forget, artifact.expires - Date.now()).unref();
      exportJobs.delete(key);
      if (artifact && status.state === "ready") remove(status.id, artifact);
    };
    setTimeout(forget, EXPIRES_MS).unref();
  }
  /** An uploaded backup, opened and checked; what `/preview` answers. */
  async function stagePreview(req: IncomingMessage, auth: RequestAuth, body: { id: string; password: string }) {
    const artifact = get(body.id, auth, "upload");
    const result = await operate(() => stageWorkspaceBackupInWorker(options.dataDir, artifact.path!, { password: body.password, currentAppVersion: options.appVersion }));
    try { check(req, auth); } catch (error) { removeWorkspaceBackupJob(options.dataDir, result.id); throw error; }
    try { unlinkSync(artifact.path!); } catch {}
    artifacts.delete(body.id);
    artifacts.set(result.id, { owner: owner(auth), kind: "staged", summary: result.summary, expires: Date.now() + EXPIRES_MS });
    return { id: result.id, summary: result.summary };
  }
  /** Where uploads are written, made if it is not there. */
  function uploadsFolder(): string {
    const root = join(options.dataDir, ".backups");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (lstatSync(root).isSymbolicLink()) throw failure("Backup storage must not be a symbolic link.");
    const directory = join(root, "uploads");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (lstatSync(directory).isSymbolicLink()) throw failure("Backup storage must not be a symbolic link.");
    return directory;
  }
  return async (req: IncomingMessage, res: ServerResponse, path: string, auth: RequestAuth): Promise<boolean> => {
    if (!path.startsWith(`${PREFIX}/`)) return false;
    res.setHeader("cache-control", "no-store");
    const method = req.method;
    try {
      check(req, auth);
      if (method === "GET" && path === `${PREFIX}/status`) {
        json(res, 200, {
          ...options.status(),
          ...(options.restart ? { restarts: true } : {}),
          lastRestoreId: options.restored.restored ? options.restored.id : null,
          safetyCopyPath: options.restored.safetyCopyPath ?? null,
        });
        return true;
      }
      if (method === "POST" && path === `${PREFIX}/client-state`) {
        const body = z.object({ restoreId: z.string().uuid() }).parse(await options.readBody(req));
        check(req, auth);
        if (!options.restored.restored || body.restoreId !== options.restored.id) throw failure("This restore has not completed. Restart OpenMausBot first.", 409);
        json(res, 200, { clientState: options.restored.clientState ?? {} });
        return true;
      }
      if (method === "POST" && path === `${PREFIX}/export`) {
        // Its file goes only to this answer: a client that hangs up first stops it, rather than holding the gate for nothing.
        const gone = new AbortController();
        res.once("close", () => { if (!res.writableEnded) gone.abort(); });
        const { id, filename, bytes, summary } = await runExport(req, auth, await readExport(req), false, gone.signal);
        json(res, 200, { id, filename, bytes, summary });
        return true;
      }
      const exportJob = /^\/api\/workspace-backup\/export-jobs\/([\w-]+)$/.exec(path);
      if (exportJob && (method === "GET" || method === "POST")) {
        const id = z.string().uuid().parse(exportJob[1]).toLowerCase();
        const input = method === "POST" ? await readExport(req) : null;
        check(req, auth);
        const key = `${owner(auth)}/${id}`;
        const existing = exportJobs.get(key);
        if (existing) {
          const status: WorkspaceBackupExportStatus = existing.state === "ready"
            ? { state: "ready", id: existing.id, filename: existing.filename, expiresInMs: Math.max(existing.expiresAt, artifacts.get(existing.id)?.expires ?? 0) - Date.now() }
            : existing;
          if (status.state === "ready" && status.expiresInMs <= 0) throw failure("This backup has expired. Start another export.", 404);
          json(res, input ? 202 : 200, status);
          return true;
        }
        if (!input) throw failure("This backup export is no longer available. Start another export.", 404);
        const { busy, pendingRestore } = options.status();
        if (operating || busy || pendingRestore) {
          throw failure("Another backup operation is in progress. Wait for it to finish.", 409);
        }
        const running = { state: "running" } as const;
        exportJobs.set(key, running);
        // A job goes on without its client, but not past its session: signed out or revoked (as the app signs out when it
        // gives up on one), it stops rather than holding the workspace for a file no one can take.
        const left = new AbortController();
        const watch = auth.kind === "session" ? setInterval(() => { try { if (!options.authorized(req, auth)) left.abort(); } catch {} }, options.sessionCheckMs ?? SESSION_CHECK_MS) : undefined;
        watch?.unref();
        void runExport(req, auth, input, true, left.signal).then(
          ({ id, filename, expiresAt }) => finishExport(key, { state: "ready", id, filename, expiresAt }),
          (error: unknown) => finishExport(key, { state: "failed", ...backupError(error) }),
        ).finally(() => clearInterval(watch));
        json(res, 202, running);
        return true;
      }
      const download = /^\/api\/workspace-backup\/download\/([\w-]+)$/.exec(path);
      if (method === "GET" && download) {
        const artifact = get(download[1], auth, "download");
        // A large backup takes longer to download than a file is kept: while it is being sent, and for as long again
        // after (a download that was cut continues from where it stopped), it stays.
        const held = () => { artifact.expires = Math.max(artifact.expires, Date.now() + EXPIRES_MS); };
        held();
        const holding = setInterval(held, 60_000);
        holding.unref();
        try {
          await sendFile(req, res, artifact.path!, {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename="OpenMausBot-${artifact.summary!.createdAt.slice(0, 10)}.ombbackup"`,
            "x-content-type-options": "nosniff",
          });
        } finally { clearInterval(holding); }
        return true;
      }
      const part = /^\/api\/workspace-backup\/uploads\/([\w-]+)$/.exec(path);
      if (part && (method === "GET" || method === "PUT")) {
        const id = z.string().uuid().parse(part[1]).toLowerCase();
        expire();
        let artifact = artifacts.get(id);
        if (artifact && (artifact.owner !== owner(auth) || (artifact.kind !== "uploading" && artifact.kind !== "upload"))) artifact = undefined;
        const progress = (held: Artifact) => ({ id, received: held.received ?? 0, total: held.total ?? 0, complete: held.kind === "upload" });
        if (method === "GET") {
          if (!artifact) throw failure("This upload is no longer held. Select the file again.", 404);
          json(res, 200, progress(artifact));
          return true;
        }
        const { offset, total, length } = uploadPartOf(req, MAX_UPLOAD_BYTES);
        if (!artifact) {
          // Nothing of this session's under the id; one held for another session is never written over.
          if (offset !== 0 || artifacts.has(id)) throw failure("This upload is no longer held. Select the file again.", 404);
          replacePrevious(auth, ["uploading", "upload", "staged"]);
          if (artifacts.size >= 4) throw failure("There are already four backup files in progress. Restart or wait an hour before uploading another.", 409);
          const file = join(uploadsFolder(), `${id}.ombbackup`);
          // What an upload under this id left before the server started again is not continued: it starts over.
          try { unlinkSync(file); } catch {}
          writeFileSync(file, "", { flag: "wx", mode: 0o600 });
          artifact = { owner: owner(auth), kind: "uploading", path: file, expires: Date.now() + EXPIRES_MS, received: 0, total };
          artifacts.set(id, artifact);
        }
        // A part sent again after its answer was lost, or sent out of turn: told where the upload stands.
        if (artifact.kind === "upload" || artifact.total !== total || artifact.received !== offset || artifact.writing) {
          req.resume();
          json(res, artifact.kind === "upload" && artifact.total === total ? 200 : 409, { ...progress(artifact), ...(artifact.kind === "upload" ? {} : { error: "This part of the upload was not the next one." }) });
          return true;
        }
        artifact.writing = true;
        try {
          await writeUploadPart(req, artifact.path!, offset, length);
          check(req, auth);
          artifact.received = offset + length;
          artifact.expires = Date.now() + EXPIRES_MS;
          if (artifact.received === total) artifact.kind = "upload";
        } finally { artifact.writing = false; }
        json(res, 200, progress(artifact));
        return true;
      }
      if (method === "POST" && path === `${PREFIX}/upload`) {
        await operate(async () => {
          const length = Number(req.headers["content-length"]);
          if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_UPLOAD_BYTES) throw failure("Select a backup containing no more than 50 GB of workspace data.", 413);
          replacePrevious(auth, ["uploading", "upload", "staged"]);
          if (artifacts.size >= 4) throw failure("There are already four backup files in progress. Restart or wait an hour before uploading another.", 409);
          const directory = uploadsFolder();
          const id = randomUUID();
          const file = join(directory, `${id}.ombbackup`);
          let bytes = 0;
          try {
            const limit = new Transform({ transform(chunk, _encoding, callback) {
              bytes += chunk.length;
              callback(bytes > MAX_UPLOAD_BYTES ? failure("The backup is too large.", 413) : null, chunk);
            } });
            await pipeline(req.iterator({ destroyOnReturn: false }), limit, createWriteStream(file, { flags: "wx", mode: 0o600 }));
            if (bytes !== length) throw failure("The upload was incomplete. Select the file again.");
            check(req, auth);
            artifacts.set(id, { owner: owner(auth), kind: "upload", path: file, expires: Date.now() + EXPIRES_MS });
            json(res, 200, { id });
          } catch (error) { try { unlinkSync(file); } catch {} throw error; }
        });
        return true;
      }
      if (method === "POST" && path === `${PREFIX}/preview`) {
        const body = z.object({ id: z.string().uuid(), password: passwordSchema }).parse(await options.readBody(req));
        json(res, 200, await stagePreview(req, auth, body));
        return true;
      }
      // The same, as a job asked after: opening a large backup takes longer than a request is left open on the way here.
      const previewJob = /^\/api\/workspace-backup\/preview-jobs\/([\w-]+)$/.exec(path);
      if (previewJob && (method === "GET" || method === "POST")) {
        const key = `${owner(auth)}/${z.string().uuid().parse(previewJob[1]).toLowerCase()}`;
        const body = method === "POST" ? z.object({ id: z.string().uuid(), password: passwordSchema }).parse(await options.readBody(req)) : null;
        check(req, auth);
        const existing = previewJobs.get(key);
        if (existing) { json(res, body ? 202 : 200, existing); return true; }
        if (!body) throw failure("This backup check is no longer available. Validate the backup again.", 404);
        get(body.id, auth, "upload");
        if (operating) throw failure("Another backup operation is in progress. Wait for it to finish.", 409);
        const running = { state: "running" } as const;
        previewJobs.set(key, running);
        const finish = (status: WorkspaceBackupPreviewStatus) => { previewJobs.set(key, status); setTimeout(() => previewJobs.delete(key), EXPIRES_MS).unref(); };
        void stagePreview(req, auth, body).then((staged) => finish({ state: "ready", ...staged }), (error: unknown) => finish({ state: "failed", ...backupError(error) }));
        json(res, 202, running);
        return true;
      }
      if (method === "POST" && path === `${PREFIX}/restore`) {
        const body = z.object({ id: z.string().uuid(), confirmation: z.literal("REPLACE") }).parse(await options.readBody(req));
        get(body.id, auth, "staged");
        const result = await operate(() => options.exclusive(async () => {
          check(req, auth);
          return commitPendingWorkspaceRestore(options.dataDir, body.id);
        }, true));
        artifacts.delete(body.id);
        const restart = options.restart;
        json(res, 200, { ...result, restoreId: body.id, ...(restart ? { restarting: true } : {}) });
        // Answer first, so the browser knows to wait for the server to come back; restart even if it hung up.
        if (restart) { if (res.closed) restart(); else res.once("close", restart); }
        return true;
      }
      json(res, 404, { error: "Unknown backup operation." });
    } catch (error) {
      if (res.headersSent) { res.destroy(); return true; }
      json(res, error instanceof z.ZodError ? 400 : (error as { status?: number }).status ?? 400, backupError(error));
    }
    return true;
  };
}
