import { randomUUID } from "node:crypto";
import { closeSync, constants, createWriteStream, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { WORKSPACE_BUSY_CODE, type WorkspaceBackupExportStatus, type WorkspaceBackupPreviewProgress, type WorkspaceBackupPreviewStatus, type WorkspaceBackupSummary, type WorkspaceBusyReason } from "../shared/workspace-backup.ts";
import { WORKSPACE_BACKUP_CLIENT_KEYS } from "../shared/workspace-backup-client.ts";
import { writeFileAtomic } from "./atomic.ts";
import {
  createWorkspaceBackup, commitPendingWorkspaceRestore,
  MAX_WORKSPACE_BACKUP_UPLOAD_BYTES,
  removeWorkspaceBackupJob,
} from "./workspace-backup.ts";
import { backupRoot, folder, privateJson, UUID_V4 } from "./workspace-backup-common.ts";
import { WorkspaceBackupJobManager } from "./workspace-backup-jobs.ts";
import { sendVirtualArchive } from "./workspace-backup-v2-format.ts";
import type { RequestAuth } from "./request-auth.ts";
import { diskErrorText, freeBytes, NO_ROOM_TEXT, noRoomText, sendFile, stageWorkspaceBackupInWorker, UPLOAD_ROOM_FACTOR, uploadPartOf, writeUploadPart } from "./workspace-backup-transfer.ts";
import { userErrorFields } from "./user-errors.ts";
import { busyReasonsSeenBy } from "./workspace-busy.ts";

/** For the gate's flush (server/index.ts): each bot's Data tables written into their files and let go. */
export { releaseDataForBackup } from "./workspace-backup-databases.ts";
/** For the gate's quiet check (server/index.ts): what keeps the workspace from being quiet. */
export { workspaceBusyReasons } from "./workspace-busy.ts";

const PREFIX = "/api/workspace-backup";
const MAX_UPLOAD_BYTES = MAX_WORKSPACE_BACKUP_UPLOAD_BYTES;
const MAX_CLIENT_STATE_BYTES = 2 * 1024 ** 2;
const EXPIRES_MS = 60 * 60_000;
/** How long an upload in parts is kept after its last part while it is not whole: the page gives one up within minutes
 * of its last part, and what is left of it is gigabytes nobody can use. */
const UPLOAD_IDLE_MS = 15 * 60_000;
/** An upload that took a part this lately is still under way: another from the same owner waits for it. One quiet for
 * longer was left behind (a closed tab, a crash) or waits for its password to be typed again, and gives way as before. */
const UPLOAD_ACTIVE_MS = 2 * 60_000;
/** How often what has expired is removed, with any upload file nothing here holds. */
const SWEEP_MS = 60_000;
/** The longest an export may run: one that never ends would hold the workspace's gate (every request refused, schedules
 * paused) for good. */
export const EXPORT_MAX_MS = 6 * 60 * 60_000;
/** How often an export job looks whether the session that started it is still signed in. */
const SESSION_CHECK_MS = 30_000;
const passwordSchema = z.string().min(12, "Use a password of at least 12 characters.").max(1024);
const exportSchema = z.object({ password: passwordSchema, clientState: z.record(z.string(), z.string()).default({}), coreOnly: z.boolean().optional(), strictQuiesce: z.boolean().optional() });
const resumeSchema = z.object({ password: passwordSchema.optional(), automatic: z.boolean().optional() }).default({});
const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
/** `uploading`: a backup file arriving in parts (`received` of `total` bytes so far); it is an `upload` once whole. */
/** `writing`: a part is being written into its file; `opening`: the check is reading its file. While either goes on the
 * file is not taken away under it: `gone` says to remove it when that ends, and `stop` ends a part's writing. */
type Artifact = { owner: string; kind: "download" | "uploading" | "upload" | "staged"; path?: string; expires: number; summary?: WorkspaceBackupSummary; keepUntilExpiry?: boolean; received?: number; total?: number; writing?: boolean; opening?: boolean; gone?: boolean; stop?: AbortController; active?: number };
type RestoreResult = { id?: string; restored?: boolean; safetyCopyPath?: string; clientState?: Record<string, string> };
type ExportJob =
  | Exclude<WorkspaceBackupExportStatus, { state: "ready" }>
  | { state: "ready"; id: string; filename: string; expiresAt: number };

/** Who may be named to a person: the bots and groups their sidebar shows. */
type Sees = { bot: (id: string) => boolean; group: (id: string) => boolean };
/** Nobody named: where the server gives no way to tell who sees what, every bot and group is only counted. */
const SEES_NONE: Sees = { bot: () => false, group: () => false };

/** `sees`: whom the person told may be named, when the workspace was too busy. */
function backupError(error: unknown, sees: Sees = SEES_NONE) {
  const { code, reasons } = Object(error) as { code?: unknown; reasons?: unknown };
  return {
    error: error instanceof z.ZodError ? error.issues[0]?.message ?? "Invalid backup request." : noRoomText(error) ?? diskErrorText(error) ?? (error instanceof Error ? error.message : "Backup failed."),
    ...userErrorFields(error),
    ...(code === WORKSPACE_BUSY_CODE && Array.isArray(reasons) ? { code: WORKSPACE_BUSY_CODE as typeof WORKSPACE_BUSY_CODE, reasons: busyReasonsSeenBy(reasons as WorkspaceBusyReason[], sees) } : {}),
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
  /** What keeps the workspace from being quiet now, and whom a person may be told of (as their sidebar shows). Without it
   * status says nothing of it and a refusal names nobody. */
  busy?: { reasons: () => WorkspaceBusyReason[]; sees: (auth: RequestAuth) => Sees };
  restored: RestoreResult;
  /** Starts this server again so startup installs a committed restore. Given only where a launcher always starts it
   * again (My Cloud), since the person there has no app to quit or process to restart. */
  restart?: () => void;
  /** EXPORT_MAX_MS unless given. */
  exportMaxMs?: number;
  /** SESSION_CHECK_MS unless given. */
  sessionCheckMs?: number;
  /** UPLOAD_IDLE_MS unless given. */
  uploadIdleMs?: number;
  /** SWEEP_MS unless given. */
  sweepMs?: number;
  /** The bytes free on the disk that holds a folder, unless given; null where that can't be told. */
  freeBytes?: (directory: string) => number | null;
  /** Writes one part of an upload, unless given. */
  writeUploadPart?: typeof writeUploadPart;
  /** Use the persistent, batched, background V2 export job engine (default true). */
  resumableExports?: boolean;
  /** Chunk sizing and TTL overrides for V2 background jobs (tests). */
  chunkMaxEntries?: number;
  chunkMaxBytes?: number;
  pausedTtlMs?: number;
}) {
  const artifacts = new Map<string, Artifact>();
  const exportJobs = new Map<string, ExportJob>();
  const previewJobs = new Map<string, WorkspaceBackupPreviewStatus>();
  const previewControllers = new Map<string, AbortController>();
  const jobs = options.resumableExports === false ? null : new WorkspaceBackupJobManager({
    dataDir: options.dataDir,
    appVersion: options.appVersion,
    exportMaxMs: options.exportMaxMs,
    sessionCheckMs: options.sessionCheckMs,
    chunkMaxEntries: options.chunkMaxEntries,
    chunkMaxBytes: options.chunkMaxBytes,
    pausedTtlMs: options.pausedTtlMs,
    freeBytes: options.freeBytes ?? freeBytes,
  });
  let operating = false;
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const owner = (auth: RequestAuth) => auth.kind === "session" ? auth.session.id : "local-owner";
  const seesFor = (auth: RequestAuth) => options.busy?.sees(auth) ?? SEES_NONE;
  const check = (req: IncomingMessage, auth: RequestAuth) => {
    if (!options.authorized(req, auth)) throw failure("Your session changed. Reopen Backups and try again.", 403);
  };
  /** Files of the single-request upload still arriving: held by no artifact yet. */
  const arriving = new Set<string>();
  const uploadStateFile = (id: string) => join(options.dataDir, ".backups", "upload-state", `${id}.json`);
  function saveUploadState(id: string, artifact: Artifact) {
    if (artifact.kind !== "uploading" && artifact.kind !== "upload") return;
    folder(join(backupRoot(options.dataDir), "upload-state"));
    writeFileAtomic(uploadStateFile(id), JSON.stringify({
      id, owner: artifact.owner, kind: artifact.kind, received: artifact.received ?? 0,
      total: artifact.total ?? 0, expires: artifact.expires, active: artifact.active ?? Date.now(),
    }), { mode: 0o600 });
  }
  function dropUploadState(id: string) {
    try { unlinkSync(uploadStateFile(id)); } catch {}
  }
  function recoverUploads() {
    const dir = join(options.dataDir, ".backups", "upload-state");
    const uploads = join(options.dataDir, ".backups", "uploads");
    if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) return;
    const now = Date.now();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const metaPath = join(dir, entry.name);
      const id = entry.name.slice(0, -".json".length);
      if (!UUID_V4.test(id)) continue;
      const file = join(uploads, `${id}.ombbackup`);
      let restored = false;
      try {
        const meta = privateJson(metaPath, 16 * 1024) as {
          id?: string; owner?: string; kind?: string; received?: number; total?: number; expires?: number; active?: number;
        };
        if (meta.id === id && typeof meta.owner === "string" && (meta.kind === "uploading" || meta.kind === "upload") &&
          Number.isSafeInteger(meta.received) && Number.isSafeInteger(meta.total) && meta.received! >= 0 && meta.total! > 0 &&
          meta.total! <= MAX_UPLOAD_BYTES && meta.received! <= meta.total! && typeof meta.expires === "number" && meta.expires > now && existsSync(file)) {
          const stat = lstatSync(file);
          const sizeOk = meta.kind === "upload" ? stat.size === meta.total! : stat.size >= meta.received!;
          if (stat.isFile() && !stat.isSymbolicLink() && sizeOk) {
            if (meta.kind === "uploading" && stat.size > meta.received!) {
              const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
              try {
                if (fstatSync(fd).isFile()) ftruncateSync(fd, meta.received!);
              } finally { closeSync(fd); }
            }
            artifacts.set(id, {
              owner: meta.owner, kind: meta.kind, path: file, expires: meta.expires,
              received: meta.received, total: meta.total, active: meta.active ?? now,
            });
            restored = true;
          }
        }
      } catch {}
      if (!restored) { try { unlinkSync(metaPath); } catch {} }
    }
  }
  function remove(id: string, artifact: Artifact) {
    if (artifacts.get(id) === artifact) artifacts.delete(id);
    // A file being written or read is removed by whoever is doing that, once done (`settle`).
    if (artifact.writing || artifact.opening) { artifact.gone = true; artifact.stop?.abort(); return; }
    // Unless an upload begun since under the same id holds the file now.
    if (artifact.path && ![...artifacts.values()].some((held) => held.path === artifact.path)) { try { unlinkSync(artifact.path); } catch {} }
    if (artifact.kind === "upload" || artifact.kind === "uploading") dropUploadState(id);
    if (artifact.kind !== "upload" && artifact.kind !== "uploading") { try { removeWorkspaceBackupJob(options.dataDir, id); } catch {} }
  }
  /** The writing or reading of an upload's file has ended: it is removed now if that was asked meanwhile. */
  function settle(id: string, artifact: Artifact) {
    artifact.writing = artifact.opening = false;
    artifact.stop = undefined;
    if (artifact.gone) remove(id, artifact);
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
  }
  /** Upload files nothing here holds: what a server before this one was sent (an upload does not go on across a
   * restart), or a file that could not be removed when its upload ended. */
  function reclaimUploads() {
    const uploads = join(options.dataDir, ".backups", "uploads");
    if (!existsSync(uploads) || lstatSync(uploads).isSymbolicLink()) return;
    const held = new Set([...arriving, ...[...artifacts.values()].map((artifact) => artifact.path)]);
    for (const entry of readdirSync(uploads, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9-]{36}\.ombbackup$/.test(entry.name)) continue;
      const file = join(uploads, entry.name);
      if (!held.has(file)) { try { unlinkSync(file); } catch {} }
    }
  }
  try { reclaimAbandoned(); recoverUploads(); } catch {}
  function expire() {
    for (const [id, artifact] of artifacts) {
      if (artifact.expires > Date.now() || artifact.writing || artifact.opening) continue;
      remove(id, artifact);
    }
  }
  // On a timer, not only when a later request happens to arrive: what is left of an upload holds the disk meanwhile.
  const sweep = () => { try { expire(); reclaimUploads(); jobs?.sweep(); } catch {} };
  sweep();
  setInterval(sweep, options.sweepMs ?? SWEEP_MS).unref();
  function replacePrevious(auth: RequestAuth, kinds: Artifact["kind"][]) {
    expire();
    for (const [id, artifact] of artifacts) {
      if (artifact.owner === owner(auth) && kinds.includes(artifact.kind) && !artifact.keepUntilExpiry) remove(id, artifact);
    }
  }
  /** Before an upload begins: one of the same owner's still under way (this computer's windows and the app itself are
   * one owner) is not taken from under it, and the newcomer is told to wait. Any other of theirs gives way to it. */
  function beginUpload(auth: RequestAuth) {
    expire();
    for (const artifact of artifacts.values()) {
      if (artifact.owner !== owner(auth)) continue;
      // Whole a moment ago is still under way: its check is about to be asked for.
      const underWay = (artifact.kind === "uploading" || artifact.kind === "upload") && (artifact.writing || Date.now() - (artifact.active ?? 0) < UPLOAD_ACTIVE_MS);
      if (underWay || artifact.opening) throw failure("Another backup is being uploaded here. Wait for it to finish, then try again.", 409);
    }
    replacePrevious(auth, ["uploading", "upload", "staged"]);
    if (artifacts.size >= 4) throw failure("There are already four backup files in progress. Restart or wait an hour before uploading another.", 409);
  }
  /** Refuses an upload of `total` bytes the disk has no room to keep and open, before a byte of it is kept. */
  function roomFor(directory: string, total: number) {
    const free = (options.freeBytes ?? freeBytes)(directory);
    if (free !== null && free < total * UPLOAD_ROOM_FACTOR) throw failure(NO_ROOM_TEXT, 413);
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
    if (operating || jobs?.hasActiveWork()) throw failure("Another backup operation is in progress. Wait for it to finish.", 409);
    operating = true;
    try { return await work(); } finally { operating = false; }
  }
  async function readExport(req: IncomingMessage) {
    const body = exportSchema.parse(await options.readBody(req, MAX_CLIENT_STATE_BYTES + 8 * 1024));
    if (Buffer.byteLength(JSON.stringify(body.clientState)) > MAX_CLIENT_STATE_BYTES) throw failure("Saved drafts exceed the 2 MB backup preference limit.", 413);
    const clientState = Object.fromEntries(Object.entries(body.clientState).filter(([key]) => WORKSPACE_BACKUP_CLIENT_KEYS.includes(key as typeof WORKSPACE_BACKUP_CLIENT_KEYS[number])));
    return { password: body.password, clientState, ...(body.coreOnly ? { coreOnly: true } : {}), strictQuiesce: body.strictQuiesce };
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
  async function stagePreview(
    req: IncomingMessage,
    auth: RequestAuth,
    body: { id: string; password: string },
    onProgress?: (progress: WorkspaceBackupPreviewProgress) => void,
    signal?: AbortSignal,
  ) {
    const artifact = get(body.id, auth, "upload");
    if (artifact.opening) throw failure("Another backup operation is in progress. Wait for it to finish.", 409);
    let result: { id: string; summary: WorkspaceBackupSummary };
    try {
      result = await operate(() => {
        artifact.opening = true;
        return stageWorkspaceBackupInWorker(options.dataDir, artifact.path!, {
          password: body.password, currentAppVersion: options.appVersion,
          ...(onProgress ? { onProgress } : {}),
          ...(signal ? { signal } : {}),
        });
      });
    } catch (error) {
      // No room to open it: its file is not left holding what room there was.
      if (noRoomText(error)) artifact.gone = true;
      throw error;
    } finally { settle(body.id, artifact); }
    try {
      check(req, auth);
      // Cancelled while it was being opened.
      if (artifacts.get(body.id) !== artifact) throw failure("This backup has expired or belongs to another session. Select the file again.", 404);
    } catch (error) { removeWorkspaceBackupJob(options.dataDir, result.id); throw error; }
    try { unlinkSync(artifact.path!); } catch {}
    dropUploadState(body.id);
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
  const handler = async (req: IncomingMessage, res: ServerResponse, path: string, auth: RequestAuth): Promise<boolean> => {
    if (!path.startsWith(`${PREFIX}/`)) return false;
    res.setHeader("cache-control", "no-store");
    const method = req.method;
    try {
      check(req, auth);
      if (method === "GET" && path === `${PREFIX}/status`) {
        const activeExport = jobs?.getActiveForOwner(owner(auth), seesFor(auth)) ?? null;
        const baseStatus = options.status();
        json(res, 200, {
          ...baseStatus,
          busy: baseStatus.busy || (Boolean(jobs?.hasActiveWork()) && !activeExport),
          // A field of its own: older clients read `busy` as a backup already running.
          ...(options.busy ? { reasons: busyReasonsSeenBy(options.busy.reasons(), seesFor(auth)) } : {}),
          ...(options.restart ? { restarts: true } : {}),
          ...(activeExport ? { activeExport } : {}),
          lastRestoreId: options.restored.restored ? options.restored.id : null,
          safetyCopyPath: options.restored.safetyCopyPath ?? null,
        });
        return true;
      }
      if (method === "GET" && path === `${PREFIX}/export-jobs`) {
        json(res, 200, { active: jobs?.getActiveForOwner(owner(auth), seesFor(auth)) ?? null });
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
      const exportAction = /^\/api\/workspace-backup\/export-jobs\/([\w-]+)\/(pause|resume)$/.exec(path);
      if (exportAction && method === "POST" && jobs) {
        const id = z.string().uuid().parse(exportAction[1]).toLowerCase();
        const action = exportAction[2];
        if (action === "pause") {
          json(res, 200, await jobs.pause(owner(auth), id, seesFor(auth)));
          return true;
        }
        const body = resumeSchema.parse(await options.readBody(req));
        check(req, auth);
        const { busy, pendingRestore } = options.status();
        if (operating || busy || pendingRestore || jobs?.hasActiveWork()) {
          throw failure("Another backup operation is in progress. Wait for it to finish.", 409);
        }
        const stillAuthorized = auth.kind === "session" ? () => options.authorized(req, auth) : undefined;
        json(res, 202, await jobs.resume({
          owner: owner(auth),
          requestId: id,
          password: body.password,
          automatic: body.automatic === true,
          exclusive: (work) => options.exclusive(async () => { check(req, auth); return work(); }),
          stillAuthorized,
          sees: seesFor(auth),
        }));
        return true;
      }
      const exportJob = /^\/api\/workspace-backup\/export-jobs\/([\w-]+)$/.exec(path);
      if (exportJob && (method === "GET" || method === "POST" || method === "DELETE")) {
        const id = z.string().uuid().parse(exportJob[1]).toLowerCase();
        const key = `${owner(auth)}/${id}`;
        if (method === "DELETE") {
          if (jobs) await jobs.cancel(owner(auth), id);
          exportJobs.delete(key);
          json(res, 200, { state: "cancelled" });
          return true;
        }
        const input = method === "POST" ? await readExport(req) : null;
        check(req, auth);
        if (jobs && !input?.coreOnly) {
          const persisted = jobs.getStatus(owner(auth), id, seesFor(auth));
          if (persisted) {
            json(res, input ? 202 : 200, persisted);
            return true;
          }
          const transient = exportJobs.get(key);
          if (transient) {
            json(res, input ? 202 : 200, transient);
            return true;
          }
          if (!input) throw failure("This backup export is no longer available. Start another export.", 404);
          const { busy, pendingRestore } = options.status();
          if (operating || busy || pendingRestore || jobs.hasActiveWork()) {
            throw failure("Another backup operation is in progress. Wait for it to finish.", 409);
          }
          const running: WorkspaceBackupExportStatus = { state: "running", resumable: true };
          exportJobs.set(key, running);
          const stillAuthorized = auth.kind === "session" ? () => options.authorized(req, auth) : undefined;
          void jobs.start({
            requestId: id,
            owner: owner(auth),
            password: input.password,
            clientState: input.clientState,
            strictQuiesce: input.strictQuiesce,
            exclusive: (work) => options.exclusive(async () => { check(req, auth); return work(); }),
            stillAuthorized,
            sees: seesFor(auth),
          }).then(
            () => { exportJobs.delete(key); },
            (error: unknown) => finishExport(key, { state: "failed", ...backupError(error, seesFor(auth)) }),
          );
          json(res, 202, running);
          return true;
        }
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
        if (operating || busy || pendingRestore || jobs?.hasActiveWork()) {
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
          (error: unknown) => finishExport(key, { state: "failed", ...backupError(error, seesFor(auth)) }),
        ).finally(() => clearInterval(watch));
        json(res, 202, running);
        return true;
      }
      const download = /^\/api\/workspace-backup\/download\/([\w-]+)$/.exec(path);
      if (method === "GET" && download) {
        const v2Download = jobs?.getDownload(download[1], owner(auth)) ?? null;
        if (v2Download) {
          v2Download.touchExpiry();
          const holding = setInterval(() => v2Download.touchExpiry(), 60_000);
          holding.unref();
          try {
            await sendVirtualArchive(req, res, v2Download.segments, v2Download.etag, {
              "content-type": "application/octet-stream",
              "content-disposition": `attachment; filename="${v2Download.filename}"`,
              "x-content-type-options": "nosniff",
            });
          } finally {
            clearInterval(holding);
            v2Download.release();
          }
          return true;
        }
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
      if (part && (method === "GET" || method === "PUT" || method === "DELETE")) {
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
        // Cancelled by whoever was sending it (a closed dialog, a failure it gave up on): nothing of it is kept.
        if (method === "DELETE") {
          if (artifact) remove(id, artifact);
          json(res, 200, { id });
          return true;
        }
        const { offset, total, length } = uploadPartOf(req, MAX_UPLOAD_BYTES);
        if (!artifact) {
          // Nothing of this session's under the id; one held for another session is never written over.
          if (offset !== 0 || artifacts.has(id)) throw failure("This upload is no longer held. Select the file again.", 404);
          beginUpload(auth);
          const directory = uploadsFolder(), file = join(directory, `${id}.ombbackup`);
          roomFor(directory, total);
          // What an upload under this id left before is not continued: it starts over.
          try { unlinkSync(file); } catch {}
          writeFileSync(file, "", { flag: "wx", mode: 0o600 });
          artifact = { owner: owner(auth), kind: "uploading", path: file, expires: Date.now() + (options.uploadIdleMs ?? UPLOAD_IDLE_MS), received: 0, total, active: Date.now() };
          artifacts.set(id, artifact);
        }
        // A part sent again after its answer was lost, or sent out of turn: told where the upload stands.
        if (artifact.kind === "upload" || artifact.total !== total || artifact.received !== offset || artifact.writing) {
          req.resume();
          json(res, artifact.kind === "upload" && artifact.total === total ? 200 : 409, { ...progress(artifact), ...(artifact.kind === "upload" ? {} : { error: "This part of the upload was not the next one." }) });
          return true;
        }
        artifact.writing = true;
        artifact.stop = new AbortController();
        try {
          await (options.writeUploadPart ?? writeUploadPart)(req, artifact.path!, offset, length, artifact.stop.signal);
          check(req, auth);
          if (artifact.gone) throw failure("This upload is no longer held. Select the file again.", 404);
          artifact.received = offset + length;
          artifact.active = Date.now();
          if (artifact.received === total) artifact.kind = "upload";
          artifact.expires = Date.now() + (artifact.kind === "upload" ? EXPIRES_MS : options.uploadIdleMs ?? UPLOAD_IDLE_MS);
          saveUploadState(id, artifact);
        } catch (error) {
          // Kept for another try only when the part just stopped arriving. A full disk, a file that is gone, a session
          // that ended: sending it again cures none of them, and what was kept would hold the disk for nothing.
          if (!(error as { cut?: boolean } | null)?.cut) artifact.gone = true;
          throw error;
        } finally { settle(id, artifact); }
        json(res, 200, progress(artifact));
        return true;
      }
      if (method === "POST" && path === `${PREFIX}/upload`) {
        await operate(async () => {
          const length = Number(req.headers["content-length"]);
          if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_UPLOAD_BYTES) throw failure("Select a backup containing no more than 50 GB of workspace data.", 413);
          beginUpload(auth);
          const directory = uploadsFolder();
          roomFor(directory, length);
          const id = randomUUID();
          const file = join(directory, `${id}.ombbackup`);
          let bytes = 0;
          arriving.add(file);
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
          finally { arriving.delete(file); }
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
      if (previewJob && (method === "GET" || method === "POST" || method === "DELETE")) {
        const key = `${owner(auth)}/${z.string().uuid().parse(previewJob[1]).toLowerCase()}`;
        if (method === "DELETE") {
          previewControllers.get(key)?.abort();
          previewControllers.delete(key);
          previewJobs.delete(key);
          json(res, 200, { cancelled: true });
          return true;
        }
        const body = method === "POST" ? z.object({ id: z.string().uuid(), password: passwordSchema }).parse(await options.readBody(req)) : null;
        check(req, auth);
        const existing = previewJobs.get(key);
        if (existing) { json(res, body ? 202 : 200, existing); return true; }
        if (!body) throw failure("This backup check is no longer available. Validate the backup again.", 404);
        get(body.id, auth, "upload");
        if (operating || jobs?.hasActiveWork()) throw failure("Another backup operation is in progress. Wait for it to finish.", 409);
        const running: WorkspaceBackupPreviewStatus = { state: "running" };
        previewJobs.set(key, running);
        const controller = new AbortController();
        previewControllers.set(key, controller);
        const finish = (status: WorkspaceBackupPreviewStatus) => {
          previewControllers.delete(key);
          if (controller.signal.aborted) return;
          previewJobs.set(key, status);
          setTimeout(() => previewJobs.delete(key), EXPIRES_MS).unref();
        };
        const onProgress = (progress: WorkspaceBackupPreviewProgress) => {
          if (previewJobs.get(key)?.state === "running") previewJobs.set(key, { state: "running", progress });
        };
        void stagePreview(req, auth, body, onProgress, controller.signal).then(
          (staged) => finish({ state: "ready", ...staged }),
          (error: unknown) => finish({ state: "failed", ...backupError(error) }),
        );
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
      const userPaused = (error as { code?: unknown }).code === "user-paused" ? { code: "user-paused" as const, pauseReason: "user" as const } : {};
      json(res, error instanceof z.ZodError ? 400 : (error as { status?: number }).status ?? 400, { ...backupError(error, seesFor(auth)), ...userPaused });
    }
    return true;
  };
  return Object.assign(handler, {
    hasActiveWork: () => Boolean(jobs?.hasActiveWork()),
    shutdown: () => jobs?.shutdown() ?? Promise.resolve(),
  });
}
