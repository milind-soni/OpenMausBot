// A bot folder on an external drive, card or network share. macOS asks the person before OpenMausBot opens files there, and
// it holds every process that touches the drive until they answer. Each git, engine and shell a turn starts there raised a
// prompt of its own, dozens stacked up, and a synchronous read froze the server meanwhile. So a turn asks first: one read
// of the drive per drive at a time, off the main thread, before anything else touches it.
import { opendir } from "node:fs/promises";
import { posix } from "node:path";

/** allowed: readable. denied: macOS said no (EPERM). gone: no such drive, or it failed for another reason. */
export type DriveAnswer = "allowed" | "denied" | "gone";

/** The mount point a macOS folder is on when it is not the startup disk: `/Volumes/<name>`. Null otherwise. */
export function driveOf(folder: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "darwin" || !posix.isAbsolute(folder)) return null;
  const [, top, name] = posix.normalize(folder).split("/");
  return top === "Volumes" && name ? `/Volumes/${name}` : null;
}

/** Opening the drive's root is what macOS asks about; the read blocks a worker thread, never the server's own. */
async function openDrive(drive: string): Promise<DriveAnswer> {
  try {
    await (await opendir(drive)).close();
    return "allowed";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM" || code === "EACCES" ? "denied" : "gone";
  }
}

const WAIT_MS = 120_000;

export function createDriveAccess({ platform = process.platform, probe = openDrive, waitMs = WAIT_MS }: {
  platform?: NodeJS.Platform;
  probe?: (drive: string) => Promise<DriveAnswer>;
  waitMs?: number;
} = {}) {
  const allowed = new Set<string>();
  /** The one question in flight for each drive; a later turn waits on it instead of asking again. */
  const asking = new Map<string, Promise<DriveAnswer>>();

  const ask = (drive: string): Promise<DriveAnswer> => {
    let question = asking.get(drive);
    if (!question) {
      question = probe(drive).then((answer) => {
        if (answer === "allowed") allowed.add(drive);
        asking.delete(drive);
        return answer;
      });
      asking.set(drive, question);
    }
    return question;
  };

  const name = (drive: string) => posix.basename(drive);

  return {
    /** Whether the folder can be read now without macOS asking: off a drive, or on one allowed since start-up. */
    ready(folder: string): boolean {
      const drive = driveOf(folder, platform);
      return drive === null || allowed.has(drive);
    },
    /** Asks for each drive the folders are on, one question per drive. Null when the turn may go on; otherwise why not. */
    async reach(folders: ReadonlyArray<string | null | undefined>): Promise<string | null> {
      const drives = new Set(folders.flatMap((folder) => {
        const drive = folder ? driveOf(folder, platform) : null;
        return drive && !allowed.has(drive) ? [drive] : [];
      }));
      for (const drive of drives) {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<"late">((done) => { timer = setTimeout(() => done("late"), waitMs); timer.unref?.(); });
        const answer = await Promise.race([ask(drive), late]).finally(() => clearTimeout(timer));
        if (answer === "late") return `macOS is waiting for your answer before OpenMausBot can open files on "${name(drive)}". Click Allow on its prompt, then send again.`;
        if (answer === "denied") return `macOS doesn't let OpenMausBot open files on "${name(drive)}". Turn on OpenMausBot under Removable Volumes (or Network Volumes) in System Settings › Privacy & Security › Files & Folders, then send again.`;
      }
      return null;
    },
  };
}

export type DriveAccess = ReturnType<typeof createDriveAccess>;
