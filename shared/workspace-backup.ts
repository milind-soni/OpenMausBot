/** Full, encrypted workspace snapshots are distinct from additive team copies. */
export interface WorkspaceBackupSummary {
  format: "openmaus.workspace-backup";
  version: 1;
  id: string;
  createdAt: string;
  appVersion: string;
  files: number;
  directories: number;
  bytes: number;
  bots: number;
  groups: number;
  threads: number;
  messages: number;
  scope?: "core-only";
  exclusions: string[];
  warnings: string[];
}

/** What a restore from another kind of computer (Windows to Linux, say) could not bring: folders and files outside
 * that computer's data folder. */
export interface WorkspaceLeftBehind {
  /** Bots whose working folder stayed there; they now start in their own folder. */
  bots: number;
  /** Up to 20 of those folders and of the files their instructions name, as written there. */
  paths: string[];
}

export type WorkspaceBackupClientState = Record<string, string>;

/** What keeps the workspace from being quiet enough to back up or restore, by id: never a word anyone said. A turn's
 * `waitingOnPerson` says a card in it waits for an answer. `unseen` counts bots and groups the asker may not see. */
export type WorkspaceBusyReason =
  | { kind: "turn"; botId: string; waitingOnPerson: boolean }
  | { kind: "automation"; botId: string }
  | { kind: "computer"; botId: string }
  | { kind: "group"; groupId: string }
  | { kind: "teamComputer" }
  | { kind: "signIn" }
  | { kind: "background" }
  | { kind: "unseen"; count: number };

/** The `code` of a refusal because the workspace is not quiet; its `reasons` say what it waits for. */
export const WORKSPACE_BUSY_CODE = "workspace-busy";

/** A refusal while the workspace is not quiet (older clients read only `error`). */
export interface WorkspaceBusyRefusal { code?: typeof WORKSPACE_BUSY_CODE; reasons?: WorkspaceBusyReason[] }

/** Phase of a background resumable workspace backup export job. */
export type WorkspaceBackupJobPhase =
  | "queued"
  | "snapshotting_core"
  | "scanning"
  | "packing"
  | "finalizing";

/** Live progress reported by a chunked, resumable workspace backup export job. */
export interface WorkspaceBackupProgress {
  phase: WorkspaceBackupJobPhase;
  scannedEntries: number;
  packedEntries: number;
  totalEntries: number | null;
  completedChunks: number;
  totalChunks: number | null;
  bytesProcessed: number;
  totalBytes: number | null;
  warningsCount: number;
}

export type WorkspaceBackupExportStatus =
  | { state: "running"; progress?: WorkspaceBackupProgress; resumable?: boolean }
  | { state: "paused"; progress?: WorkspaceBackupProgress; resumable: true; pauseReason?: "user" | "interrupted" }
  | { state: "paused_needs_key"; progress?: WorkspaceBackupProgress; resumable: true; pauseReason?: "user" | "interrupted" }
  | { state: "cancelled" }
  | { state: "ready"; id: string; filename: string; expiresInMs: number; summary?: WorkspaceBackupSummary; archiveFormat?: 1 | 2 }
  | ({ state: "failed"; error: string; errorKey?: string; errorParams?: Record<string, string | number> } & WorkspaceBusyRefusal);

export interface WorkspaceBackupPrivateMetadata {
  summary: WorkspaceBackupSummary;
  clientState: WorkspaceBackupClientState;
}

/** Live progress reported while validating and staging a chunked backup for restore. */
export interface WorkspaceBackupPreviewProgress {
  phase: "verifying" | "staging";
  completedChunks: number;
  totalChunks: number;
  entriesStaged: number;
  totalEntries: number;
}

/** An uploaded backup being opened and checked (`/api/workspace-backup/preview-jobs/<id>`): `ready` carries what a
 * restore of it would bring, under the id a restore names. */
export type WorkspaceBackupPreviewStatus =
  | { state: "running"; progress?: WorkspaceBackupPreviewProgress }
  | { state: "ready"; id: string; summary: WorkspaceBackupSummary }
  | { state: "failed"; error: string; errorKey?: string; errorParams?: Record<string, string | number> };

/** Active or resumable export job surfaced on `/api/workspace-backup/status` for the same admin owner. */
export interface WorkspaceBackupActiveExport {
  requestId: string;
  status: WorkspaceBackupExportStatus;
}
