import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { WORKSPACE_BUSY_CODE, type WorkspaceBackupExportStatus, type WorkspaceBackupProgress, type WorkspaceBackupSummary, type WorkspaceBusyReason } from "../../shared/workspace-backup";
import { api } from "@/state/store";
import { intlLocale, t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { serverErrorText } from "@/lib/server-error";
import { collectWorkspaceClientState, WORKSPACE_RESTORE_MARKER } from "@/lib/workspace-backup-client";
import { cancelBackupUpload, previewUploadedBackup, uploadBackupFile } from "@/lib/workspace-backup-upload";
import { busyLine, type BusyRoster } from "@/lib/workspace-busy-line";
import { createExportWhenIdle, EXPORT_WAIT_POLL_MS, type ExportWaitState, type ExportWhenIdle } from "@/lib/export-when-idle";
import type { SettingsPlace } from "./settings/settings-place";
import { LearnMore, SETTINGS_INPUT, SettingRow, SettingsField, SettingsRows } from "./SettingsPrimitives";
import { SettingsDialog } from "./settings/SettingsDialog";
import { WorkspaceBackupRestartNotice, type BackupStatus } from "./WorkspaceBackupRecovery";

export { WorkspaceBackupRecovery, WorkspaceBackupRestartNotice } from "./WorkspaceBackupRecovery";

function exportProgressText(progress?: WorkspaceBackupProgress): string {
  if (!progress) return t("backup.exporting");
  if (progress.phase === "snapshotting_core" || progress.phase === "queued") return t("backup.phase.core");
  if (progress.phase === "scanning") return t("backup.phase.scanning", { scanned: progress.scannedEntries.toLocaleString(intlLocale()) });
  if (progress.phase === "finalizing") return t("backup.phase.finalizing");
  const total = progress.totalChunks ?? 0;
  const completed = progress.completedChunks;
  const percent = total > 0 ? Math.min(99, Math.floor((completed / total) * 100)) : 0;
  return t("backup.phase.packing", { percent, completed, total });
}

function pausedExportText(state: "paused" | "paused_needs_key", progress?: WorkspaceBackupProgress): string {
  const total = progress?.totalChunks ?? 0;
  const completed = progress?.completedChunks ?? 0;
  if (total > 0) {
    return t(state === "paused" ? "backup.paused" : "backup.pausedNeedsKey", { completed, total });
  }
  return t(state === "paused" ? "backup.pausedScanning" : "backup.pausedNeedsKeyScanning", {
    scanned: (progress?.scannedEntries ?? 0).toLocaleString(intlLocale()),
  });
}

function exportPercent(progress?: WorkspaceBackupProgress): number | null {
  if (!progress || !progress.totalChunks || progress.totalChunks <= 0) return null;
  return Math.min(100, Math.round((progress.completedChunks / progress.totalChunks) * 100));
}
const validPassword = (value: string) => value.length >= 12 && value.length <= 1024;
const EXPORT_REQUEST = "omb-backup-export-request";
const exportJobPath = (id: string) => `/api/workspace-backup/export-jobs/${encodeURIComponent(id)}`;
const exportActionPath = (id: string, action: "pause" | "resume") => `${exportJobPath(id)}/${action}`;
const downloadPath = (id: string) => `/api/workspace-backup/download/${encodeURIComponent(id)}`;

function savedExportRequest(): string | null {
  try { return sessionStorage.getItem(EXPORT_REQUEST); } catch { return null; }
}

function rememberExportRequest(id: string | null): void {
  try {
    if (id === null) sessionStorage.removeItem(EXPORT_REQUEST);
    else sessionStorage.setItem(EXPORT_REQUEST, id);
  } catch {}
}

function retryableExportRequest(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

/** What went wrong, as a sentence: a request cut on the way (a proxy's or the server's time limit) arrives as a status
 * with no words of its own, and a bare "408" tells a person nothing. */
function backupErrorText(cause: unknown): string {
  const { status, body, failed } = (cause ?? {}) as { status?: number; body?: { error?: unknown }; failed?: unknown };
  if (failed && typeof failed === "object" && typeof (failed as { error?: unknown }).error === "string") return serverErrorText(failed, (failed as { error: string }).error);
  // `api` gives an answer that was not JSON an empty body: nothing from this server, which words every refusal.
  if (typeof status === "number" && body && typeof body === "object" && !body.error) return t("backup.requestCut", { status });
  // No answer at all (the network, a time limit): the browser's own words for it ("Failed to fetch") say less.
  if (status === undefined && (cause instanceof TypeError || (cause as { name?: string } | null)?.name === "TimeoutError")) return t("serverError.request.bodyTimeout");
  return cause instanceof Error ? cause.message : String(cause);
}

export function WorkspaceBackupSummaryView({ summary }: { summary: WorkspaceBackupSummary }) {
  return <div className="rounded-[12px] border-[0.5px] border-(--settings-edge) bg-menu p-3">
    <h3 className="text-[14px] font-medium text-ink">{t("backup.preview")}</h3>
    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-[13px]">
      <dt className="text-ink-secondary">{t("backup.date")}</dt><dd className="break-words text-ink">{new Date(summary.createdAt).toLocaleString(intlLocale())}</dd>
      <dt className="text-ink-secondary">{t("backup.version")}</dt><dd className="text-ink">{summary.appVersion}</dd>
      <dt className="text-ink-secondary">{t("backup.bots")}</dt><dd className="text-ink">{summary.bots}</dd>
      <dt className="text-ink-secondary">{t("backup.groups")}</dt><dd className="text-ink">{summary.groups}</dd>
      <dt className="text-ink-secondary">{t("backup.threads")}</dt><dd className="text-ink">{summary.threads}</dd>
      <dt className="text-ink-secondary">{t("backup.messages")}</dt><dd className="text-ink">{summary.messages}</dd>
      <dt className="text-ink-secondary">{t("backup.files")}</dt><dd className="text-ink">{summary.files}</dd>
      <dt className="text-ink-secondary">{t("backup.bytes")}</dt><dd className="text-ink">{summary.bytes.toLocaleString(intlLocale())}</dd>
    </dl>
    {summary.scope === "core-only" && <p data-backup-scope="core-only" className="mt-3 text-[12px] font-medium text-ink">{t("backup.coreOnlyPreviewNotice")}</p>}
    {summary.warnings.length > 0 && <ul className="mt-3 list-disc space-y-1 pl-4 text-[12px] text-warning">{summary.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
    {summary.exclusions.length > 0 && <div className="mt-3 text-[12px] text-ink-secondary"><p className="font-medium">{t("backup.exclusions")}</p><ul className="mt-1 list-disc space-y-1 pl-4">{summary.exclusions.map((exclusion, index) => <li key={index}>{exclusion}</li>)}</ul></div>}
  </div>;
}

type BackupRows = { exportRow: ReactNode; importRow: ReactNode };
const BOTH_ROWS = ({ exportRow, importRow }: BackupRows) => <SettingsRows>{exportRow}{importRow}</SettingsRows>;
const NO_ROSTER: BusyRoster = { bots: new Map(), groups: new Map() };

/** Which place a backup is made of or restored onto, as the page's header names it ("For My Cloud"). */
export function backupPlaceLine(place: SettingsPlace, which: "export" | "import"): string {
  // Only where the header itself says This computer: a workspace or profile of this computer's is named as it is there.
  if (place.kind === "computer" && place.name === t("rail.thisComputer")) return t(which === "export" ? "backup.place.exportComputer" : "backup.place.importComputer");
  return t(which === "export" ? "backup.place.export" : "backup.place.import", { place: place.name });
}

/** How long before the next look at status, after `failures` looks in a row that failed. */
export function statusPollDelay(failures: number): number {
  return Math.min(EXPORT_WAIT_POLL_MS * 2 ** failures, 60_000);
}

/** A refusal because the workspace was not quiet: what it waits for, from a server that says. */
function busyRefusalOf(body: unknown): WorkspaceBusyReason[] | null {
  const { code, reasons } = Object(body) as { code?: unknown; reasons?: unknown };
  return code === WORKSPACE_BUSY_CODE && Array.isArray(reasons) ? reasons as WorkspaceBusyReason[] : null;
}

/** `layout` places the two rows (a page with a section for each); one instance still owns their state and dialogs.
 * `place` is the place the page is for, and `roster` the bots and groups it may name. */
export function WorkspaceBackupSettings({ layout = BOTH_ROWS, place, roster = NO_ROSTER }: { layout?: (rows: BackupRows) => ReactNode; place?: SettingsPlace; roster?: BusyRoster } = {}) {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [busy, setBusy] = useState<"export" | "preview" | "restore" | null>(null);
  const lock = useRef(false);
  const alive = useRef(true);
  const [error, setError] = useState<string | null>(null);
  const [exportPassword, setExportPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [coreOnly, setCoreOnly] = useState(false);
  const [importPassword, setImportPassword] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [uploadedId, setUploadedId] = useState<string | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const transfer = useRef<AbortController | null>(null);
  /** The upload the server holds whole for this dialog, until it is opened: cancelled when the dialog goes. */
  const held = useRef<string | null>(null);
  held.current = uploadedId;
  const dropUpload = () => { if (held.current) cancelBackupUpload(held.current, api); held.current = null; };
  const [preview, setPreview] = useState<{ id: string; summary: WorkspaceBackupSummary } | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [exportRequest, setExportRequest] = useState(savedExportRequest);
  const [exportPollNonce, setExportPollNonce] = useState(0);
  const [exportJob, setExportJob] = useState<WorkspaceBackupExportStatus | null>(null);
  const [exportReconnecting, setExportReconnecting] = useState(false);
  const currentExport = useRef(exportRequest);
  const exportPollAbort = useRef<AbortController | null>(null);
  const autoDownload = useRef<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumePassword, setResumePassword] = useState("");
  const [exportActionBusy, setExportActionBusy] = useState<"pause" | "resume" | "cancel" | null>(null);
  const [importing, setImporting] = useState(false);
  const [more, setMore] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  /** The person was just refused because the workspace was busy (by which action): its line is red until it is quiet. */
  const [refused, setRefused] = useState<"export" | "restore" | null>(null);
  const [waitState, setWaitState] = useState<ExportWaitState>("off");
  /** The export dialog was opened to export once the workspace is quiet. */
  const [waitDialog, setWaitDialog] = useState(false);
  /** Held in memory only, while an export waits, and dropped when the wait ends. */
  const waitPassword = useRef<string | null>(null);
  const waitCoreOnly = useRef(false);
  /** The export request the wait started, while it runs. */
  const waitRequest = useRef<string | null>(null);
  const startWaited = useRef<() => Promise<boolean>>(async () => false);
  const waiterRef = useRef<ExportWhenIdle | null>(null);
  const waiter = waiterRef.current ??= createExportWhenIdle({ now: () => Date.now(), start: () => startWaited.current(), changed: (next) => {
    if (next === "off" || next === "gaveUp") waitPassword.current = null;
    if (alive.current) setWaitState(next);
  } });

  const refresh = useCallback(async () => {
    try {
      const result: BackupStatus = await api("/api/workspace-backup/status");
      if (!alive.current) return;
      setStatus(result);
      setError(null);
      if (result.activeExport && !currentExport.current) {
        rememberExportRequest(result.activeExport.requestId);
        currentExport.current = result.activeExport.requestId;
        setExportRequest(result.activeExport.requestId);
        setExportJob(result.activeExport.status);
      }
    } catch (cause) {
      if (alive.current) { setStatus(null); setError(backupErrorText(cause)); }
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => { alive.current = false; transfer.current?.abort(); dropUpload(); };
  }, [refresh]);

  useEffect(() => {
    if (!exportRequest) return;
    const controller = new AbortController();
    exportPollAbort.current = controller;
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let retryMissing = true;
    const poll = async () => {
      try {
        const job = await api<WorkspaceBackupExportStatus>(exportJobPath(exportRequest), { background: true, timeoutMs: 10_000, signal });
        if (signal.aborted || currentExport.current !== exportRequest) return;
        if (job.state !== "running" && job.state !== "ready" && job.state !== "failed" && job.state !== "paused" && job.state !== "paused_needs_key" && job.state !== "cancelled") {
          throw new Error("Invalid backup export status.");
        }
        retryMissing = false;
        if (job.state === "cancelled") {
          if (savedExportRequest() === exportRequest) rememberExportRequest(null);
          currentExport.current = null;
          autoDownload.current = null;
          if (waitRequest.current === exportRequest) { waitRequest.current = null; waiter.finished("done"); }
          setExportRequest(null);
          setExportJob(null);
          setExportReconnecting(false);
          void refresh();
          return;
        }
        setExportJob(job);
        setExportReconnecting(false);
        if (job.state === "running") {
          timer = setTimeout(() => void poll(), 2_000);
          return;
        }
        if (job.state === "paused" || job.state === "paused_needs_key") {
          return;
        }
        const busyReasons = job.state === "failed" ? busyRefusalOf(job) : null;
        if (busyReasons) setStatus((current) => current && { ...current, reasons: busyReasons });
        if (waitRequest.current === exportRequest) {
          // Busy again before the gate: back to waiting, which says so instead of a refusal.
          waitRequest.current = null;
          if (busyReasons) {
            if (savedExportRequest() === exportRequest) rememberExportRequest(null);
            currentExport.current = null;
            autoDownload.current = null;
            setExportRequest(null);
            setExportJob(null);
          }
          waiter.finished(busyReasons ? "busy" : "done");
        } else if (busyReasons) setRefused("export");
        if (autoDownload.current === exportRequest) {
          autoDownload.current = null;
          if (job.state === "ready") {
            const link = document.createElement("a");
            link.href = downloadPath(job.id);
            link.download = job.filename;
            document.body.append(link);
            link.click();
            link.remove();
          }
        }
        if (job.state === "ready") timer = setTimeout(() => void poll(), Math.max(1_000, job.expiresInMs));
        void refresh();
      } catch (cause) {
        if (signal.aborted || currentExport.current !== exportRequest) return;
        const missing = (cause as { status?: number } | null)?.status === 404;
        if (retryableExportRequest(cause) || (missing && retryMissing)) {
          if (missing) retryMissing = false;
          setExportReconnecting(true);
          timer = setTimeout(() => void poll(), 3_000);
          return;
        }
        if (savedExportRequest() === exportRequest) rememberExportRequest(null);
        currentExport.current = null;
        setExportRequest(null);
        setExportReconnecting(false);
        if (autoDownload.current === exportRequest) autoDownload.current = null;
        // A waited export that can no longer be followed ends the wait, with its reason below.
        if (waitRequest.current === exportRequest) { waitRequest.current = null; waiter.finished("done"); }
        setExportJob({ state: "failed", error: missing
          ? t("backup.exportUnavailable")
          : cause instanceof Error ? cause.message : t("backup.exportUnavailable") });
        void refresh();
      }
    };
    void poll();
    return () => {
      controller.abort();
      if (exportPollAbort.current === controller) exportPollAbort.current = null;
      clearTimeout(timer);
    };
  }, [exportRequest, exportPollNonce, refresh, waiter]);

  const exportPaused = Boolean(exportRequest) && (exportJob?.state === "paused" || exportJob?.state === "paused_needs_key");
  const exportPending = Boolean(exportRequest) && (exportJob === null || exportJob.state === "running");

  const pauseActiveExport = async () => {
    if (!exportRequest || exportActionBusy) return;
    setExportActionBusy("pause");
    setError(null);
    exportPollAbort.current?.abort();
    try {
      const next = await api<WorkspaceBackupExportStatus>(exportActionPath(exportRequest, "pause"), { method: "POST", timeoutMs: 15_000 });
      if (!alive.current) return;
      setExportJob(next);
      if (next.state !== "paused" && next.state !== "paused_needs_key") setExportPollNonce((n) => n + 1);
    } catch (cause) {
      if (alive.current) {
        setError(backupErrorText(cause));
        setExportPollNonce((n) => n + 1);
      }
    } finally {
      if (alive.current) setExportActionBusy(null);
    }
  };

  const resumeActiveExport = async (password?: string) => {
    if (!exportRequest || exportActionBusy) return;
    setExportActionBusy("resume");
    setError(null);
    try {
      const next = await api<WorkspaceBackupExportStatus>(exportActionPath(exportRequest, "resume"), {
        method: "POST",
        timeoutMs: 15_000,
        body: JSON.stringify(password ? { password } : {}),
      });
      if (!alive.current) return;
      autoDownload.current = exportRequest;
      setResuming(false);
      setResumePassword("");
      setExportJob(next);
      setExportPollNonce((n) => n + 1);
    } catch (cause) {
      if (alive.current) {
        if (!password && (cause as { status?: number } | null)?.status === 400) {
          setExportJob((cur) => cur && cur.state === "paused" ? { ...cur, state: "paused_needs_key" } : cur);
          setResuming(true);
        } else {
          setError(backupErrorText(cause));
        }
      }
    } finally {
      if (alive.current) setExportActionBusy(null);
    }
  };

  const cancelActiveExport = async () => {
    if (!exportRequest || exportActionBusy) return;
    setExportActionBusy("cancel");
    setError(null);
    const id = exportRequest;
    try {
      await api(exportJobPath(id), { method: "DELETE", timeoutMs: 15_000 });
      if (!alive.current) return;
      if (savedExportRequest() === id) rememberExportRequest(null);
      currentExport.current = null;
      autoDownload.current = null;
      if (waitRequest.current === id) { waitRequest.current = null; waiter.finished("done"); }
      setExportRequest(null);
      setExportJob(null);
      setResuming(false);
      setResumePassword("");
      void refresh();
    } catch (cause) {
      if (alive.current) setError(backupErrorText(cause));
    } finally {
      if (alive.current) setExportActionBusy(null);
    }
  };
  const perform = async (operation: NonNullable<typeof busy>, work: () => Promise<void>) => {
    if (lock.current || exportPending || !status || status.busy || status.pendingRestore) return;
    lock.current = true;
    setBusy(operation);
    setError(null);
    try { await work(); }
    catch (cause) {
      const busyReasons = busyRefusalOf((cause as { body?: unknown } | null)?.body);
      if (alive.current && busyReasons) { setStatus((current) => current && { ...current, reasons: busyReasons }); setRefused(operation === "restore" ? "restore" : "export"); }
      else if (alive.current && (cause as { name?: string } | null)?.name !== "AbortError") setError(backupErrorText(cause));
    }
    finally { lock.current = false; if (alive.current) setBusy(null); }
  };

  /** Asks for an export under a fresh id (a refused one stays under its own for an hour); its id once taken. */
  const requestExport = async (password: string, coreOnlyScope = false): Promise<string | null> => {
    const id = randomUuid();
    rememberExportRequest(id);
    try {
      await api(exportJobPath(id), {
        method: "POST", timeoutMs: 10_000,
        body: JSON.stringify({
          password,
          clientState: collectWorkspaceClientState(),
          ...(coreOnlyScope ? { coreOnly: true } : {}),
        }),
      });
    } catch (cause) {
      if (!retryableExportRequest(cause)) {
        if (savedExportRequest() === id) rememberExportRequest(exportRequest);
        throw cause;
      }
    }
    if (!alive.current) return null;
    autoDownload.current = id;
    currentExport.current = id;
    setExportJob(null);
    setExportReconnecting(false);
    setExportRequest(id);
    return id;
  };

  const exportBackup = () => {
    if (!validPassword(exportPassword) || exportPassword !== confirmPassword) return;
    // Asked for up front; the export itself starts once the workspace is quiet, while this page stays open.
    if (waitDialog) { waitPassword.current = exportPassword; waitCoreOnly.current = coreOnly; closeExport(); setRefused(null); waiter.arm(); return; }
    return perform("export", async () => {
      setRefused(null);
      // Exported by hand: a wait for the same export ends, so it never makes a second.
      waiter.cancel();
      if (await requestExport(exportPassword, coreOnly)) closeExport();
    });
  };
  startWaited.current = async () => {
    const password = waitPassword.current;
    if (!password || lock.current || exportPending || !status || status.busy || status.pendingRestore) return false;
    let began = false;
    await perform("export", async () => { const id = await requestExport(password, waitCoreOnly.current); if (id) { waitRequest.current = id; began = true; } });
    return began;
  };

  const previewBackup = () => perform("preview", async () => {
    if (!file || !importPassword) return;
    setPreview(null);
    setConfirmation("");
    // In parts, then checked by a job asked after: a large file takes longer than any one request is left open.
    const { signal } = transfer.current = new AbortController();
    try {
      let id = uploadedId;
      if (!id) {
        id = await uploadBackupFile(file, (sent, total) => { if (alive.current && !signal.aborted) setUploadPercent(total > 0 ? Math.floor((sent / total) * 100) : 0); }, { api, signal });
        if (alive.current && !signal.aborted) { held.current = id; setUploadedId(id); }
        // Closed while its last part was on the way: nobody is left to open it.
        else cancelBackupUpload(id, api);
      }
      if (alive.current) setUploadPercent(null);
      const result = await previewUploadedBackup(id, importPassword, { api, signal }).catch((cause: unknown) => {
        if (cause instanceof Error && "status" in cause && cause.status === 404 && alive.current) setUploadedId(null);
        throw cause;
      });
      if (alive.current && !signal.aborted) { setPreview({ id: result.id, summary: result.summary }); setUploadedId(null); setImportPassword(""); }
    } finally { if (alive.current) setUploadPercent(null); }
  });

  const restoreBackup = () => perform("restore", async () => {
    if (!preview || confirmation !== "REPLACE") return;
    // The stage ID is the restore ID: persist it before the request so a lost response still lets this browser recover
    // its drafts at boot.
    localStorage.setItem(WORKSPACE_RESTORE_MARKER, preview.id);
    let restarting = false;
    try {
      ({ restarting = false } = await api("/api/workspace-backup/restore", {
        method: "POST", body: JSON.stringify({ id: preview.id, confirmation: "REPLACE" }),
      }) as { restarting?: boolean });
    } catch (cause) {
      if (cause instanceof Error && "status" in cause && cause.status === 404 && alive.current) {
        setPreview(null); setUploadedId(null); setConfirmation("");
      }
      throw cause;
    }
    if (alive.current) { setStatus({ busy: false, pendingRestore: true, restarts: restarting }); setPreview(null); setConfirmation(""); }
  });

  const disabled = busy !== null || exportPending || exportPaused || !status || status.busy || Boolean(status.pendingRestore);
  // Each dialog starts without the other's (or its own last) failure.
  const closeExport = () => { setExporting(false); setWaitDialog(false); setExportPassword(""); setConfirmPassword(""); setCoreOnly(false); setError(null); };
  const closeResume = () => { setResuming(false); setResumePassword(""); setError(null); };
  const closeImport = () => { transfer.current?.abort(); dropUpload(); setImporting(false); setFile(null); setUploadedId(null); setPreview(null); setConfirmation(""); setImportPassword(""); setError(null); };
  // What the workspace waits for, looked at again while it waits for something or an export waits for it. A page out of
  // sight asks nothing unless an export waits (api's `background`).
  const reasons = status?.reasons;
  const waiting = waitState === "waiting";
  const watching = Array.isArray(reasons) && (reasons.length > 0 || waiting);
  useEffect(() => {
    if (!watching) return;
    // One look at a time; after a look that failed, longer between looks (up to a minute), back to the usual once one works.
    let stopped = false, failures = 0, timer: ReturnType<typeof setTimeout>;
    const look = () => void api<BackupStatus>("/api/workspace-backup/status", { background: !waiting, timeoutMs: 10_000 }).then((next) => {
      failures = 0;
      if (stopped || !alive.current) return;
      setStatus(next);
      if (!next.reasons?.length) setRefused(null);
    // Unanswered, it is not quiet; a wait still gives up on time.
    }, () => { failures++; waiter.seen(false); }).finally(() => { if (!stopped) timer = setTimeout(look, statusPollDelay(failures)); });
    timer = setTimeout(look, EXPORT_WAIT_POLL_MS);
    return () => { stopped = true; clearTimeout(timer); };
  }, [watching, waiting, waiter]);
  // Each fresh look tells a waiting export whether the workspace is quiet now (and whether it has waited too long).
  const quiet = Boolean(status && Array.isArray(reasons) && !reasons.length && !status.busy && !status.pendingRestore) && !exportPending && busy === null;
  useEffect(() => { if (waiting) waiter.seen(quiet); }, [status, waiting, quiet, waiter]);
  // Closing the page ends a wait, and its password with it.
  useEffect(() => () => { waiter.cancel(); waitPassword.current = null; }, [waiter]);

  if (status?.pendingRestore) {
    return layout({ exportRow: null, importRow: <div className="px-4 py-3"><WorkspaceBackupRestartNotice serverRestarts={status.restarts === true} /></div> });
  }
  // Busy bots are not an error: the line is red only for the person just refused.
  const shown = status && !status.busy && !exportPending && reasons;
  // Refused, and by now nothing to name (requests still being answered, or done since): the refusal's plain words.
  const line = shown ? busyLine(reasons, roster, !place || place.kind === "computer" || place.kind === "cloud") ?? (refused ? busyLine([{ kind: "background" }], roster, true) : null) : null;
  const refusedLine = refused && line ? line : null;
  const canWait = Boolean(line) && !waiting && waitState !== "starting";
  const placeLine = (which: "export" | "import") => place ? <><span data-backup-place={which} className="text-ink">{backupPlaceLine(place, which)}</span>{" "}</> : null;
  return <>
    {layout({
      exportRow: <SettingRow title={t("backup.export")} subtitle={<>{placeLine("export")}{t("backup.exportShort")}{" "}<LearnMore onClick={() => setMore((open) => !open)} /></>}
        message={<>
          {more && <span data-backup-more="" className="flex flex-col gap-1"><span>{t("backup.scope")}</span><span>{t("backup.excluded")}</span><span>{t("backup.privacy")}</span></span>}
          {exportJob?.state === "ready" && <a href={downloadPath(exportJob.id)} download={exportJob.filename} className="break-all text-accent-text hover:underline">{t("backup.downloadAgain", { filename: exportJob.filename })}</a>}
          {exportReconnecting && <span role="status">{t("backup.exportReconnecting")}</span>}
          {exportPending && !exportReconnecting && (() => {
            const progress = exportJob?.state === "running" ? exportJob.progress : undefined;
            const percent = exportPercent(progress);
            const resumable = exportJob?.state === "running" && exportJob.resumable === true;
            return <span role="status" className="flex flex-col gap-1.5">
              <span>{exportProgressText(progress)}</span>
              {percent !== null && <span className="block h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-control"><span className="block h-full bg-accent" style={{ width: `${percent}%` }} /></span>}
              {resumable && <span className="flex items-center gap-3">
                <button type="button" data-backup-export-pause="" disabled={exportActionBusy !== null} onClick={() => void pauseActiveExport()} className="cursor-pointer text-accent-text hover:underline disabled:opacity-40">{t("backup.pauseAction")}</button>
                <button type="button" data-backup-export-cancel="" disabled={exportActionBusy !== null} onClick={() => void cancelActiveExport()} className="cursor-pointer text-danger hover:underline disabled:opacity-40">{t("common.cancel")}</button>
              </span>}
            </span>;
          })()}
          {(exportJob?.state === "paused" || exportJob?.state === "paused_needs_key") && (() => {
            const percent = exportPercent(exportJob.progress);
            return <span role="status" data-backup-export-paused={exportJob.state} className="flex flex-col gap-1.5">
              <span>{pausedExportText(exportJob.state, exportJob.progress)}</span>
              {percent !== null && <span className="block h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-control"><span className="block h-full bg-accent" style={{ width: `${percent}%` }} /></span>}
              <span className="flex items-center gap-3">
                <button type="button" data-backup-export-resume="" disabled={exportActionBusy !== null} onClick={() => {
                  if (exportJob.state === "paused_needs_key") { setError(null); setResuming(true); }
                  else void resumeActiveExport();
                }} className="cursor-pointer text-accent-text hover:underline disabled:opacity-40">{t("backup.resumeAction")}</button>
                <button type="button" data-backup-export-cancel="" disabled={exportActionBusy !== null} onClick={() => void cancelActiveExport()} className="cursor-pointer text-danger hover:underline disabled:opacity-40">{t("backup.discardAction")}</button>
              </span>
            </span>;
          })()}
          {exportJob?.state === "failed" && !busyRefusalOf(exportJob) && <span role="alert" className="block break-words text-danger">{serverErrorText(exportJob, exportJob.error)}</span>}
          {line && <span role={refusedLine ? "alert" : "status"} data-backup-busy={refusedLine ? "refused" : "waiting"} className={refusedLine ? "block break-words text-danger" : "block break-words"}>{line}</span>}
          {waiting && <span role="status" data-backup-wait="" className="block">{t("backup.waitExport.waiting")}{" "}<button type="button" data-backup-wait-cancel="" onClick={() => waiter.cancel()} className="cursor-pointer text-accent-text hover:underline">{t("common.cancel")}</button></span>}
          {waitState === "gaveUp" && <span role="status" data-backup-wait="gave-up" className="block">{t("backup.waitExport.gaveUp")}</span>}
          {!exportPending && (!status || status.busy) && <span role="status">{status?.busy ? t("backup.serverBusy") : t("backup.checkStatus")}{" "}<button type="button" onClick={() => void refresh()} className="cursor-pointer text-accent-text hover:underline">{t("connectors.action.retry")}</button></span>}
          {error && <span role="alert" className="block break-words text-danger">{error}</span>}
        </>}>
        {canWait && <button type="button" className="ui-button" disabled={disabled} data-backup-export-wait="" onClick={() => { setWaitDialog(true); setExporting(true); }}>{t("backup.waitExport.action")}</button>}
        <button type="button" className="ui-button" disabled={disabled} data-backup-export="" onClick={() => { setWaitDialog(false); setExporting(true); }}>{t("backup.exportAction")}</button>
      </SettingRow>,
      importRow: <SettingRow title={t("backup.import")} subtitle={<>{placeLine("import")}{t("backup.importShort")}</>}>
        <button type="button" className="ui-button" disabled={disabled} data-backup-import="" onClick={() => setImporting(true)}>{t("backup.chooseFile")}</button>
      </SettingRow>,
    })}
    {exporting && (
      <SettingsDialog title={t("backup.export")} onClose={closeExport}>
        <form id="backup-export" className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void exportBackup(); }}>
          {place && <p data-backup-place="export" className="text-[13px] font-medium leading-[18px] text-ink">{backupPlaceLine(place, "export")}</p>}
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("backup.passwordHint")}</p>
          <SettingsField label={t("backup.exportPassword")}>
            <input type="password" autoComplete="new-password" minLength={12} maxLength={1024} required disabled={disabled} value={exportPassword} onChange={(event) => setExportPassword(event.target.value)} className={SETTINGS_INPUT} />
          </SettingsField>
          <SettingsField label={t("backup.confirmPassword")}>
            <input type="password" autoComplete="new-password" minLength={12} maxLength={1024} required disabled={disabled} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} className={SETTINGS_INPUT} />
          </SettingsField>
          <label className="flex cursor-pointer items-start gap-2 text-[13px] leading-[18px] text-ink">
            <input
              type="checkbox"
              data-backup-core-only=""
              disabled={disabled}
              checked={coreOnly}
              onChange={(event) => setCoreOnly(event.target.checked)}
              className="mt-0.5 shrink-0 accent-accent"
            />
            <span>
              <span className="block font-medium">{t("backup.coreOnlyLabel")}</span>
              <span className="block text-[12px] leading-4 text-ink-secondary">{t("backup.coreOnlyHint")}</span>
            </span>
          </label>
          {error && <p role="alert" className="break-words text-[12px] leading-4 text-danger">{error}</p>}
          <div className="flex items-center justify-end gap-2">
            <button type="button" className="ui-button" onClick={closeExport}>{t("common.cancel")}</button>
            <button type="submit" className="ui-button ui-button-primary gap-1.5" disabled={disabled || !validPassword(exportPassword) || exportPassword !== confirmPassword}>
              {busy === "export" && <Loader2 aria-hidden="true" size={14} className="animate-spin" />}{busy === "export" ? t("backup.exporting") : waitDialog ? t("backup.waitExport.action") : t("backup.exportAction")}
            </button>
          </div>
        </form>
      </SettingsDialog>
    )}
    {resuming && (
      <SettingsDialog title={t("backup.resumeTitle")} onClose={closeResume}>
        <form id="backup-resume" className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void resumeActiveExport(resumePassword); }}>
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("backup.resumeHint")}</p>
          <SettingsField label={t("backup.exportPassword")}>
            <input type="password" autoComplete="current-password" minLength={12} maxLength={1024} required disabled={exportActionBusy !== null} value={resumePassword} onChange={(event) => setResumePassword(event.target.value)} className={SETTINGS_INPUT} />
          </SettingsField>
          {error && <p role="alert" className="break-words text-[12px] leading-4 text-danger">{error}</p>}
          <div className="flex items-center justify-end gap-2">
            <button type="button" className="ui-button" onClick={closeResume}>{t("common.cancel")}</button>
            <button type="submit" className="ui-button ui-button-primary gap-1.5" disabled={exportActionBusy !== null || !validPassword(resumePassword)}>
              {exportActionBusy === "resume" && <Loader2 aria-hidden="true" size={14} className="animate-spin" />}{t("backup.resumeAction")}
            </button>
          </div>
        </form>
      </SettingsDialog>
    )}
    {importing && (
      <SettingsDialog title={t("backup.import")} onClose={closeImport}>
        <form id="backup-import" className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void previewBackup(); }}>
          {place && <p data-backup-place="import" className="text-[13px] font-medium leading-[18px] text-ink">{backupPlaceLine(place, "import")}</p>}
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("backup.importHint")}</p>
          <SettingsField label={t("backup.file")}>
            <span className="flex items-center gap-3">
              <input ref={fileInput} type="file" accept=".ombbackup" className="sr-only" tabIndex={-1} disabled={disabled}
                onChange={(event) => { dropUpload(); setFile(event.target.files?.[0] ?? null); setUploadedId(null); setPreview(null); setConfirmation(""); setImportPassword(""); setError(null); }} />
              <button type="button" className="ui-button shrink-0" disabled={disabled} onClick={() => fileInput.current?.click()}>{t("backup.chooseFile")}</button>
              <span className="min-w-0 truncate text-[13px] leading-5 text-ink-secondary">{file?.name ?? t("backup.noFile")}</span>
            </span>
          </SettingsField>
          {!preview && (
            <SettingsField label={t("backup.importPassword")}>
              <input type="password" autoComplete="off" maxLength={1024} required disabled={disabled || !file} value={importPassword} onChange={(event) => setImportPassword(event.target.value)} className={SETTINGS_INPUT} />
            </SettingsField>
          )}
          {!preview && error && <p role="alert" className="break-words text-[12px] leading-4 text-danger">{error}</p>}
          {!preview && (
            <div className="flex items-center justify-end gap-2">
              <button type="button" className="ui-button" onClick={closeImport}>{t("common.cancel")}</button>
              <button type="submit" disabled={disabled || !file || !importPassword} className="ui-button ui-button-primary gap-1.5">
                {busy === "preview" && <Loader2 aria-hidden="true" size={14} className="animate-spin" />}{busy === "preview" ? (uploadPercent === null ? t("backup.validating") : t("backup.uploading", { percent: uploadPercent })) : t("backup.validate")}
              </button>
            </div>
          )}
        </form>
        {preview && <>
          <WorkspaceBackupSummaryView summary={preview.summary} />
          <p className="text-[13px] leading-[18px] text-danger">{t("backup.replaceWarning")} {t("backup.trustWarning")}</p>
          <SettingsField label={t("backup.confirmReplace")}>
            <input value={confirmation} autoComplete="off" spellCheck={false} disabled={disabled} onChange={(event) => setConfirmation(event.target.value)} className={SETTINGS_INPUT} />
          </SettingsField>
          {/* Only a restore's own refusal: an export refused earlier is the row's to say. */}
          {(error ?? (refused === "restore" ? refusedLine : null)) && <p role="alert" className="break-words text-[12px] leading-4 text-danger">{error ?? refusedLine}</p>}
          <div className="flex items-center justify-end gap-2">
            <button type="button" className="ui-button" onClick={closeImport}>{t("common.cancel")}</button>
            <button type="button" disabled={disabled || confirmation !== "REPLACE"} onClick={() => void restoreBackup()}
              className="ui-button !bg-danger !text-danger-ink disabled:opacity-40">{busy === "restore" ? t("backup.restoring") : t("backup.replace")}</button>
          </div>
        </>}
      </SettingsDialog>
    )}
  </>;
}
