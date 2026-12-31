import { renameSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export { sleep };

/** Windows can refuse to open, rename or remove a path until another handle finishes closing. */
export function isWindowsSharingRace(code: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
}

function backoffMs(attempt: number): number {
  return Math.min(5 * 2 ** (attempt - 1), 80);
}

export async function retryWindowsSharing(attempts: number, operation: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !isWindowsSharingRace((error as NodeJS.ErrnoException).code)) throw error;
      await sleep(backoffMs(attempt));
    }
  }
}

function retryWindowsSharingSync(operation: () => void, platform: NodeJS.Platform = process.platform): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      operation();
      return;
    } catch (error) {
      if (attempt >= 6 || !isWindowsSharingRace((error as NodeJS.ErrnoException).code, platform)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, backoffMs(attempt));
    }
  }
}

export function renameSyncWithRetry(
  from: string,
  to: string,
  rename: (from: string, to: string) => void = renameSync,
  platform: NodeJS.Platform = process.platform,
): void {
  retryWindowsSharingSync(() => rename(from, to), platform);
}

// Node <= 24.20's native rmSync retry divides retryDelay by 1000 as an integer and skips Windows sharing violations.
export function rmSyncWithRetry(
  path: string,
  options?: { recursive?: boolean },
  remove: (path: string, options: { force: true; recursive?: boolean }) => void = rmSync,
  platform: NodeJS.Platform = process.platform,
): void {
  retryWindowsSharingSync(() => remove(path, { force: true, ...options }), platform);
}
