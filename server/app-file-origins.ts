// Files the server saved from connected apps (app-file-save.ts) do not leave in a run nobody is watching. A routine's
// unattended run may fetch a file, which is what it is for; sending that file on (an app upload, a mail attachment) is a
// send that would need the person, so there it is refused at once, as a file fetch that needs a card is.
//
// A file is known as one an app gave by where it is (`inbox/apps/` of a conversation's folder) and by its bytes: the
// SHA-256 of every saved file is kept, so a copy moved or renamed elsewhere is still known. A copy whose bytes were
// changed is not; nor is anything the bot sends with its own shell, which no OpenMausBot tool carries.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { APP_FILES_PART } from "./app-file-space.ts";
import { INBOX_FOLDER } from "./host/handoff-inbox.ts";

/** What the bot is told when an unattended run would send on a file an app gave it. */
export const UNATTENDED_CANNOT_SEND_APP_FILE = "OpenMausBot did not send this: it includes a file a connected app gave this bot, "
  + "and nobody is watching this run to approve sending it on. Do not retry it in this run. Say which file is needed and where it "
  + "should go, so the person can send it from a chat.";

const KEPT = 5_000;
const KEPT_DAYS = 180;
const DAY_MS = 24 * 60 * 60_000;

export const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Whether a path, as written or as it really is, is a file a connected app gave a conversation: exactly
 * `<task-workspaces>/<bot>/<thread>/inbox/apps/<app>/<file>`, where app-file-save.ts puts them. A folder of the same name
 * deeper down (a project's `inbox/apps`) is not. */
export function underAppFiles(path: string, taskWorkspaces: string, platform: NodeJS.Platform = process.platform): boolean {
  const paths = platform === "win32" ? win32 : posix;
  const spell = (one: string) => { const out = [paths.resolve(one)]; try { out.push(realpathSync.native(one)); } catch { /* not there */ } return out; };
  const fold = (one: string) => (platform === "win32" ? one.toLowerCase() : one);
  for (const root of spell(taskWorkspaces)) {
    for (const file of spell(path)) {
      const rel = paths.relative(fold(root), fold(file));
      if (!rel || rel.startsWith("..") || paths.isAbsolute(rel)) continue;
      const parts = rel.split(paths.sep);
      if (parts.length === 6 && parts[2] === INBOX_FOLDER && parts[3] === APP_FILES_PART) return true;
    }
  }
  return false;
}

/** A run nobody is watching: a routine's script, a run marked unattended, or a scheduled routine nobody started. */
export function unattendedRun(turn: { script: boolean; unattended: boolean; run: { manual: boolean; byPerson?: boolean } | null }): boolean {
  return turn.script || turn.unattended || Boolean(turn.run && !turn.run.manual && !turn.run.byPerson);
}

export function createAppFileOrigins(options: { file: string; taskWorkspaces: string; now?: () => number }) {
  const now = options.now ?? Date.now;
  let known: Map<string, number> | undefined;

  function load(): Map<string, number> {
    if (known) return known;
    known = new Map();
    try {
      const saved = JSON.parse(readFileSync(options.file, "utf8")) as { hashes?: unknown };
      if (Array.isArray(saved.hashes)) {
        for (const entry of saved.hashes) {
          if (Array.isArray(entry) && typeof entry[0] === "string" && /^[0-9a-f]{64}$/.test(entry[0]) && typeof entry[1] === "number") known.set(entry[0], entry[1]);
        }
      }
    } catch { /* none yet */ }
    return known;
  }

  return {
    /** A file the server just saved from an app. */
    record(sha256: string): void {
      const hashes = load();
      hashes.delete(sha256);
      hashes.set(sha256, now());
      const cutoff = now() - KEPT_DAYS * DAY_MS;
      for (const [hash, at] of hashes) if (at < cutoff || hashes.size > KEPT) hashes.delete(hash);
      try { writeFileAtomic(options.file, JSON.stringify({ version: 1, hashes: [...hashes] }), { mode: 0o600 }); } catch { /* kept in memory */ }
    },
    /** Whether a file the bot names came from a connected app: by where it is, or by its bytes. */
    cameFromApp(path: string, sha256?: string): boolean {
      return underAppFiles(path, options.taskWorkspaces) || (sha256 !== undefined && load().has(sha256));
    },
  };
}

export type AppFileOrigins = ReturnType<typeof createAppFileOrigins>;
