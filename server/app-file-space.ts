// How much room files saved from connected apps (app-file-save.ts) may take. Three limits, checked before every fetch
// and counting the fetches still running at their largest size, so calls at the same time cannot pass them together:
// - the conversation's own `inbox/apps` (bytes and files);
// - all conversations' `inbox/apps` together: a share of the disk, so new conversations cannot add up to all of it;
// - the disk's free space, which never goes below what the server keeps free for itself (cloudReserveBytes, as Files
//   does on My Cloud).
// Who cleans up: a conversation's inbox, app files included, goes when the conversation or its bot is deleted
// (host/handoff-files.ts). Nothing removes them by age: the conversation's folder may also be the person's own copy.
import { lstatSync, readdirSync, statfsSync } from "node:fs";
import { join } from "node:path";

import { cloudReserveBytes } from "../electron/cloud-sync-rules.mjs";
import { INBOX_FOLDER } from "./host/handoff-inbox.ts";

export const APP_FILES_PART = "apps";

export interface DiskReading { totalBytes: number; freeBytes: number }
export type SpaceRefusal = "folder-full" | "cloud-full" | "disk-low";

export interface SpaceLimits {
  /** One file's most bytes: what a running fetch is counted at. */
  fileBytes: number;
  folderBytes: number;
  folderFiles: number;
  /** All conversations' app files together: this share of the disk, and at least `totalMinBytes`. */
  totalShare: number;
  totalMinBytes: number;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const realFolder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const readDisk = (path: string): DiskReading => { const disk = statfsSync(path); return { totalBytes: Number(disk.blocks) * Number(disk.bsize), freeBytes: Number(disk.bavail) * Number(disk.bsize) }; };

/** What a conversation folder's `inbox/apps` holds, without following a link. */
export function heldInApps(conversationFolder: string): { bytes: number; files: number } {
  const held = { bytes: 0, files: 0 };
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || !realFolder(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.isFile()) {
        held.files += 1;
        held.bytes += lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
      }
    }
  };
  walk(join(conversationFolder, INBOX_FOLDER, APP_FILES_PART), 0);
  return held;
}

/** A test server's stand-in disk (`OMB_TEST_APP_FILES_DISK`, JSON `{ totalBytes, freeBytes }`), honoured only beside the
 * test capability key, so the limits are checked the same on any machine the tests run on. */
export function testDisk(env: NodeJS.ProcessEnv = process.env): ((path: string) => DiskReading) | undefined {
  if (!env.OMB_TEST_INTERNAL_CAPABILITY_KEY || !env.OMB_TEST_APP_FILES_DISK) return undefined;
  try {
    const { totalBytes, freeBytes } = JSON.parse(env.OMB_TEST_APP_FILES_DISK) as DiskReading;
    return Number.isFinite(totalBytes) && Number.isFinite(freeBytes) ? () => ({ totalBytes, freeBytes }) : undefined;
  } catch {
    return undefined;
  }
}

export interface AppFileSpaceDeps {
  taskWorkspaces: string;
  limits: SpaceLimits;
  disk?: (path: string) => DiskReading;
  now?: () => number;
}

/** How long the count across all conversations is kept before it is walked again. */
const TOTAL_FRESH_MS = 60_000;

export function createAppFileSpace(deps: AppFileSpaceDeps) {
  const disk = deps.disk ?? readDisk;
  const now = deps.now ?? Date.now;
  const running = new Map<string, number>();
  let total: { bytes: number; at: number } | null = null;

  function totalHeld(): number {
    if (total && now() - total.at < TOTAL_FRESH_MS) return total.bytes;
    let bytes = 0;
    try {
      for (const bot of readdirSync(deps.taskWorkspaces)) {
        if (!ID.test(bot) || !realFolder(join(deps.taskWorkspaces, bot))) continue;
        for (const thread of readdirSync(join(deps.taskWorkspaces, bot))) if (ID.test(thread)) bytes += heldInApps(join(deps.taskWorkspaces, bot, thread)).bytes;
      }
    } catch { /* no conversations yet */ }
    total = { bytes, at: now() };
    return bytes;
  }

  const runningIn = (folder: string) => running.get(folder) ?? 0;
  const runningAll = () => [...running.values()].reduce((sum, count) => sum + count, 0);

  return {
    /** Room for one more file in `folder`, or why there is none. A claim is given back with `done`. */
    claim(folder: string): { ok: true; done(savedBytes: number): void } | { ok: false; why: SpaceRefusal } {
      const { fileBytes, folderBytes, folderFiles, totalShare, totalMinBytes } = deps.limits;
      const held = heldInApps(folder), here = runningIn(folder);
      if (held.bytes + here * fileBytes >= folderBytes || held.files + here >= folderFiles) return { ok: false, why: "folder-full" };
      const reading = disk(folder);
      if (totalHeld() + runningAll() * fileBytes >= Math.max(totalMinBytes, reading.totalBytes * totalShare)) return { ok: false, why: "cloud-full" };
      if (reading.freeBytes - (runningAll() + 1) * fileBytes < cloudReserveBytes(reading.totalBytes)) return { ok: false, why: "disk-low" };
      running.set(folder, here + 1);
      let given = false;
      return {
        ok: true,
        done(savedBytes: number) {
          if (given) return;
          given = true;
          const left = runningIn(folder) - 1;
          if (left > 0) running.set(folder, left); else running.delete(folder);
          if (total) total.bytes += savedBytes;
        },
      };
    },
    /** The disk's reserve, for the refusal's words. */
    reserveBytes(folder: string): number {
      try { return cloudReserveBytes(disk(folder).totalBytes); } catch { return cloudReserveBytes(0); }
    },
  };
}

export type AppFileSpace = ReturnType<typeof createAppFileSpace>;
