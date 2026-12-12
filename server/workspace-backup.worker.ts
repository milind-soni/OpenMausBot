import { parentPort, workerData } from "node:worker_threads";
import { userErrorFields } from "./user-errors.ts";
import { createWorkspaceBackupSnapshot, stageWorkspaceBackup, type CreateWorkspaceBackupOptions } from "./workspace-backup.ts";

type Work =
  | { task?: undefined; dataDir: string; options: CreateWorkspaceBackupOptions; jobId: string }
  | { task: "stage"; dataDir: string; archivePath: string; options: { password: string; currentAppVersion?: string } };
const work = workerData as Work;
try {
  // Never send the password or options back.
  parentPort!.postMessage({ result: work.task === "stage"
    ? await stageWorkspaceBackup(work.dataDir, work.archivePath, work.options)
    : await createWorkspaceBackupSnapshot(work.dataDir, work.options, work.jobId) });
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.message : "The workspace backup could not finish.", ...userErrorFields(error) });
}
