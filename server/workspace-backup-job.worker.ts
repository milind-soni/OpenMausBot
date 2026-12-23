import { existsSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { WorkspaceBackupClientState, WorkspaceBackupProgress, WorkspaceBackupSummary } from "../shared/workspace-backup.ts";
import { userErrorFields } from "./user-errors.ts";
import { MAX_WORKSPACE_BACKUP_BYTES, MAX_WORKSPACE_BACKUP_UPLOAD_BYTES } from "./workspace-backup-common.ts";
import { tooLargeError } from "./workspace-backup-databases.ts";
import {
  BackupInterruptedError, ConcurrentFileChangeError, encodeV2Footer, encodeV2Header,
  FOOTER_V2_BYTES, HEADER_V2_BYTES, writeV2DataChunk, writeV2IndexChunk,
  type ChunkFileInput, type V2ChunkRecord, type V2Index,
} from "./workspace-backup-v2-format.ts";
import {
  buildWarnings, deserializePrivacy, EXCLUSION_NOTES, planBulkChunks,
  scanNextBatch, type ScanCounters, type SerializedPrivacy,
} from "./workspace-backup-scanner.ts";

interface WorkerInput {
  dataDir: string;
  jobDir: string;
  jobId: string;
  masterKey: Uint8Array;
  controlBuffer: SharedArrayBuffer;
  strictQuiesce: boolean;
  chunkMaxEntries: number;
  chunkMaxBytes: number;
}

const CONTROL_PAUSE = 1;
const CONTROL_CANCEL = 2;

const input = workerData as WorkerInput;
const masterKey = Buffer.from(input.masterKey);
input.masterKey.fill(0);
const control = new Int32Array(input.controlBuffer);

const shouldStop = (): "pause" | "cancel" | null => {
  const value = Atomics.load(control, 0);
  if (value === CONTROL_CANCEL) return "cancel";
  if (value === CONTROL_PAUSE) return "pause";
  return null;
};

let lastProgressAt = 0;
function reportProgress(progress: WorkspaceBackupProgress, force = false): void {
  const now = Date.now();
  if (!force && now - lastProgressAt < 150) return;
  lastProgressAt = now;
  parentPort!.postMessage({ type: "progress", progress });
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function run(): Promise<void> {
  const dbPath = join(input.jobDir, "state.db");
  const chunksDir = join(input.jobDir, "chunks");
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  let completion: Record<string, unknown> | undefined;
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const jobRow = db.prepare("SELECT * FROM job WHERE id = ?").get(input.jobId) as Record<string, unknown> | undefined;
    if (!jobRow) throw new Error("Backup job state is missing.");

    const salt = Buffer.from(String(jobRow.salt_hex), "hex");
    const appVersion = String(jobRow.app_version);
    const sourceDataDir = String(jobRow.source_data_dir);
    const clientState = JSON.parse(String(jobRow.client_state_json)) as WorkspaceBackupClientState;
    const privacy = deserializePrivacy(jobRow.privacy_json ? JSON.parse(String(jobRow.privacy_json)) as SerializedPrivacy : null);
    const counters = JSON.parse(String(jobRow.counters_json)) as ScanCounters;
    const root = realpathSync(input.dataDir);

    const saveMeta = (status: string, phase: string) => {
      db.prepare("UPDATE job SET status = ?, phase = ?, counters_json = ?, updated_at = ? WHERE id = ?")
        .run(status, phase, JSON.stringify(counters), Date.now(), input.jobId);
    };

    const loadCounts = () => {
      const scanned = Number((db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number }).n);
      const committed = db.prepare("SELECT COUNT(*) AS chunks, COALESCE(SUM(entries_count), 0) AS entries, COALESCE(SUM(plain_bytes), 0) AS bytes FROM chunks WHERE status = 'committed'").get() as {
        chunks: number; entries: number; bytes: number;
      };
      const planned = db.prepare("SELECT COUNT(*) AS chunks, COALESCE(SUM(entries_count), 0) AS entries, COALESCE(SUM(plain_bytes), 0) AS bytes FROM chunks").get() as {
        chunks: number; entries: number; bytes: number;
      };
      return {
        scannedEntries: scanned,
        completedChunks: Number(committed.chunks),
        packedEntries: Number(committed.entries),
        bytesProcessed: Number(committed.bytes),
        plannedChunks: Number(planned.chunks),
        plannedEntries: Number(planned.entries),
        plannedBytes: Number(planned.bytes),
      };
    };

    const counts = loadCounts();
    const warningsCount = () => counters.concurrentSkipped + (counters.leftLinksTotal ?? counters.leftLinks.length) + (counters.leftProfilesTotal ?? counters.leftProfiles.length);

    const emitState = (phase: WorkspaceBackupProgress["phase"], hasPlan: boolean, force = false) => {
      reportProgress({
        phase,
        scannedEntries: counts.scannedEntries,
        packedEntries: counts.packedEntries,
        totalEntries: hasPlan ? counts.plannedEntries : null,
        completedChunks: counts.completedChunks,
        totalChunks: hasPlan ? counts.plannedChunks : null,
        bytesProcessed: counts.bytesProcessed,
        totalBytes: hasPlan ? counts.plannedBytes : null,
        warningsCount: warningsCount(),
      }, force);
    };

    const pendingScan = db.prepare("SELECT 1 FROM scan_queue LIMIT 1").get();
    if (pendingScan !== undefined || String(jobRow.phase) === "scanning") {
      saveMeta("running", "scanning");
      emitState("scanning", false, true);
      const updateCounters = db.prepare("UPDATE job SET counters_json = ?, updated_at = ? WHERE id = ?");
      let lastCountersJson = JSON.stringify(counters);
      let lastMetaWrite = Date.now();
      for (;;) {
        const stop = shouldStop();
        if (stop) {
          updateCounters.run(JSON.stringify(counters), Date.now(), input.jobId);
          throw new BackupInterruptedError(stop);
        }
        const { done, addedEntries } = scanNextBatch({ db, dataDir: input.dataDir, root, counters, privacy, jobId: input.jobId, maxDirs: 64, shouldStop });
        counts.scannedEntries += addedEntries;
        const now = Date.now();
        const nextJson = JSON.stringify(counters);
        if (done || nextJson !== lastCountersJson || now - lastMetaWrite >= 1_000) {
          updateCounters.run(nextJson, now, input.jobId);
          lastCountersJson = nextJson;
          lastMetaWrite = now;
        }
        emitState("scanning", false);
        if (done) break;
        await delay(0);
      }
      const plan = planBulkChunks(db, input.chunkMaxEntries, input.chunkMaxBytes);
      counts.plannedChunks = plan.totalChunks;
      counts.plannedEntries = plan.totalEntries;
      counts.plannedBytes = plan.totalBytes;
    }

    saveMeta("running", "packing");
    emitState("packing", true, true);

    const allowedRoots = [root, ...counters.moved.map((link) => link.target)];
    const pendingChunks = db.prepare("SELECT chunk_index, file_name, entries_count, plain_bytes FROM chunks WHERE status = 'pending' ORDER BY chunk_index").all() as Array<{
      chunk_index: number; file_name: string; entries_count: number; plain_bytes: number;
    }>;

    for (const chunk of pendingChunks) {
      const stop = shouldStop();
      if (stop) throw new BackupInterruptedError(stop);

      const entryRows = db.prepare("SELECT path, fs_path, type, mode FROM entries WHERE chunk_index = ? ORDER BY id").all(chunk.chunk_index) as Array<{
        path: string; fs_path: string; type: "file" | "directory"; mode: number;
      }>;
      let items: ChunkFileInput[] = entryRows.map((entry) => ({
        path: entry.path,
        type: entry.type,
        mode: entry.mode,
        ...(entry.type === "file" ? { sourcePath: entry.fs_path } : {}),
      }));

      const destination = join(chunksDir, chunk.file_name);
      const retryCounts = new Map<string, number>();
      let chunkRetries = 0;
      let chunkRebuilds = 0;
      let packedRecord: V2ChunkRecord | undefined;

      for (;;) {
        try {
          let chunkBytes = 0;
          let chunkFiles = 0;
          const result = writeV2DataChunk({
            destination,
            masterKey,
            jobId: input.jobId,
            salt,
            chunkIndex: chunk.chunk_index,
            kind: "bulk",
            items,
            allowedRoots,
            checkExcludedUnderRoot: root,
            followed: counters.moved,
            privacy,
            callbacks: {
              shouldStop,
              onFileDone: (bytes) => {
                chunkBytes += bytes;
                chunkFiles++;
                reportProgress({
                  phase: "packing",
                  scannedEntries: counts.scannedEntries,
                  packedEntries: counts.packedEntries + chunkFiles,
                  totalEntries: counts.plannedEntries,
                  completedChunks: counts.completedChunks,
                  totalChunks: counts.plannedChunks,
                  bytesProcessed: counts.bytesProcessed + chunkBytes,
                  totalBytes: counts.plannedBytes,
                  warningsCount: warningsCount(),
                });
              },
            },
          });
          packedRecord = result.record;
          break;
        } catch (error) {
          if (error instanceof ConcurrentFileChangeError && !input.strictQuiesce) {
            const tries = (retryCounts.get(error.relativePath) ?? 0) + 1;
            retryCounts.set(error.relativePath, tries);
            if (!error.vanished && tries <= 2 && chunkRetries < 5) {
              chunkRetries++;
              const stopNow = shouldStop();
              if (stopNow) throw new BackupInterruptedError(stopNow);
              await delay(150);
              continue;
            }
            const noteSkipped = (relPath: string) => {
              counters.concurrentSkipped++;
              if (counters.concurrentExamples.length < 5) counters.concurrentExamples.push(relPath);
            };
            items = items.filter((item) => {
              if (item.path === error.relativePath) { noteSkipped(item.path); return false; }
              if (error.vanished && item.type === "file" && item.sourcePath && !existsSync(item.sourcePath)) {
                noteSkipped(item.path);
                return false;
              }
              return true;
            });
            chunkRebuilds++;
            if (chunkRebuilds > 16) throw new Error("Too many workspace files changed concurrently while packing a backup batch. Pause background writers and retry.");
            continue;
          }
          if (error instanceof ConcurrentFileChangeError && input.strictQuiesce) {
            throw new Error("A workspace file changed during backup. Stop its writer and retry.");
          }
          throw error;
        }
      }

      db.prepare("UPDATE chunks SET status = 'committed', entries_count = ?, files_count = ?, dirs_count = ?, plain_bytes = ?, cipher_bytes = ?, cipher_sha256 = ?, committed_at = ? WHERE chunk_index = ?")
        .run(packedRecord.entries, packedRecord.files, packedRecord.directories, packedRecord.plainBytes, packedRecord.cipherBytes, packedRecord.cipherSha256, Date.now(), chunk.chunk_index);
      db.prepare("UPDATE job SET counters_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(counters), Date.now(), input.jobId);
      counts.completedChunks++;
      counts.packedEntries += packedRecord.entries;
      counts.bytesProcessed += packedRecord.plainBytes;
      counts.plannedEntries += packedRecord.entries - chunk.entries_count;
      counts.plannedBytes += packedRecord.plainBytes - chunk.plain_bytes;
      emitState("packing", true, true);
      await delay(0);
    }

    const stopBeforeFinal = shouldStop();
    if (stopBeforeFinal) throw new BackupInterruptedError(stopBeforeFinal);
    saveMeta("running", "finalizing");
    emitState("finalizing", true, true);

    const committedRows = db.prepare("SELECT chunk_index, kind, entries_count, files_count, dirs_count, plain_bytes, cipher_bytes, cipher_sha256 FROM chunks WHERE status = 'committed' ORDER BY chunk_index").all() as Array<{
      chunk_index: number; kind: "core" | "bulk"; entries_count: number; files_count: number; dirs_count: number; plain_bytes: number; cipher_bytes: number; cipher_sha256: string;
    }>;
    const chunkRecords: V2ChunkRecord[] = committedRows.map((row) => ({
      index: row.chunk_index,
      kind: row.kind,
      entries: row.entries_count,
      files: row.files_count,
      directories: row.dirs_count,
      plainBytes: row.plain_bytes,
      cipherBytes: row.cipher_bytes,
      cipherSha256: row.cipher_sha256,
    }));

    const totalFiles = chunkRecords.reduce((sum, c) => sum + c.files, 0);
    const totalDirs = chunkRecords.reduce((sum, c) => sum + c.directories, 0);
    const totalPlainBytes = chunkRecords.reduce((sum, c) => sum + c.plainBytes, 0);
    if (totalPlainBytes > MAX_WORKSPACE_BACKUP_BYTES) {
      const dataRow = db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM entries WHERE type = 'file' AND (path LIKE 'bots/%/data.duckdb' OR path LIKE 'bots/%/data.duckdb.wal')").get() as { n: number };
      throw tooLargeError(totalPlainBytes, Number(dataRow.n));
    }
    const warnings = buildWarnings(counters, privacy !== null);
    const createdAt = String(jobRow.created_at_iso);

    const summary: WorkspaceBackupSummary = {
      format: "openmaus.workspace-backup",
      version: 1,
      id: input.jobId,
      createdAt,
      appVersion,
      files: totalFiles,
      directories: totalDirs,
      bytes: totalPlainBytes,
      bots: counters.bots,
      groups: counters.groups,
      threads: counters.threads,
      messages: counters.messages,
      exclusions: EXCLUSION_NOTES,
      warnings,
    };

    const index: V2Index = {
      format: "openmaus.workspace-backup",
      archiveVersion: 2,
      summary,
      sourceDataDir,
      clientState,
      chunks: chunkRecords,
    };

    const indexDest = join(chunksDir, "index.ombpart");
    const { cipherBytes: indexLength, cipherSha256: indexSha } = writeV2IndexChunk({
      destination: indexDest,
      masterKey,
      jobId: input.jobId,
      salt,
      index,
    });

    const dataCipherBytes = chunkRecords.reduce((sum, c) => sum + c.cipherBytes, 0);
    const indexOffset = HEADER_V2_BYTES + dataCipherBytes;
    const totalArchiveBytes = indexOffset + indexLength + FOOTER_V2_BYTES;
    if (totalArchiveBytes > MAX_WORKSPACE_BACKUP_UPLOAD_BYTES) {
      const dataRow = db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM entries WHERE type = 'file' AND (path LIKE 'bots/%/data.duckdb' OR path LIKE 'bots/%/data.duckdb.wal')").get() as { n: number };
      throw tooLargeError(totalArchiveBytes, Number(dataRow.n));
    }
    const headerBuf = encodeV2Header(input.jobId, salt);
    const footerBuf = encodeV2Footer({
      indexOffset,
      indexLength,
      chunkCount: chunkRecords.length,
      formatVersion: 2,
      jobId: input.jobId,
    });
    const etag = `"${totalArchiveBytes.toString(16)}-${indexSha.slice(0, 16)}"`;

    db.prepare("UPDATE job SET status = 'ready', phase = 'finalizing', summary_json = ?, counters_json = ?, total_archive_bytes = ?, header_hex = ?, footer_hex = ?, index_bytes = ?, etag = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(summary), JSON.stringify(counters), totalArchiveBytes, headerBuf.toString("hex"), footerBuf.toString("hex"), indexLength, etag, Date.now(), input.jobId);

    completion = { type: "done", outcome: "ready", summary, totalArchiveBytes, etag };
  } catch (error) {
    if (error instanceof BackupInterruptedError) {
      if (error.reason === "pause") {
        try {
          db.prepare("UPDATE job SET status = 'paused', updated_at = ? WHERE id = ?").run(Date.now(), input.jobId);
        } catch {}
        completion = { type: "done", outcome: "paused" };
      } else {
        try {
          db.prepare("UPDATE job SET status = 'cancelled', updated_at = ? WHERE id = ?").run(Date.now(), input.jobId);
        } catch {}
        completion = { type: "done", outcome: "cancelled" };
      }
    } else {
      const message = error instanceof Error ? error.message : "The workspace backup could not finish.";
      const fields = userErrorFields(error);
      try {
        db.prepare("UPDATE job SET status = 'failed', error = ?, error_key = ?, error_params_json = ?, updated_at = ? WHERE id = ?")
          .run(message, fields.errorKey ?? null, fields.errorParams ? JSON.stringify(fields.errorParams) : null, Date.now(), input.jobId);
      } catch {}
      completion = { type: "done", outcome: "failed", error: message, ...fields };
    }
  } finally {
    masterKey.fill(0);
    try { db.close(); } catch {}
    try { rmSync(join(input.jobDir, "core-stage"), { recursive: true, force: true }); } catch {}
  }
  if (completion) parentPort!.postMessage(completion);
}

void run();
