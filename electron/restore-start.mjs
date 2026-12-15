// A server child started on a folder with a restore waiting installs it before it answers (the server decides, from its
// own record of earlier starts, whether to install it or set it aside). The desktop only reads that folder: it says where
// the person looks that the place is restoring, lets a second click wait for the same start, and says what happened when
// the place opened without the restore or did not open.
import nodeFs from "node:fs";
import path from "node:path";

import { profilesDir } from "./clean-workspace.mjs";
import { PROFILE_PLACE } from "./cloud-rail.mjs";
import environments from "./environments.cjs";

const PENDING = path.join(".backups", "pending-restore.json");
const SET_ASIDE = path.join(".backups", "restore-set-aside.json");
/** Windows folders are the same however their letters are cased (a drive letter included). */
const folderKey = (dir) => (process.platform === "win32" ? path.resolve(dir).toLowerCase() : path.resolve(dir));
const same = (a, b) => typeof a === "string" && typeof b === "string" && folderKey(a) === folderKey(b);
const readJson = (file, fs) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; } };

/** The id of the restore waiting in `dir` for its server's next start: null when its request can't be read, undefined when
 * none waits. */
export function pendingRestoreId(dir, fs = nodeFs) {
  try { if (!fs.existsSync(path.join(dir, PENDING))) return undefined; } catch { return undefined; }
  const saved = readJson(path.join(dir, PENDING), fs);
  return typeof saved?.id === "string" ? saved.id : null;
}

/** The server's note that the restore a start began with (`id`, at `startedAt` ms) was not installed, else null. */
export function setAsideNote(dir, { id, startedAt }, fs = nodeFs) {
  const note = readJson(path.join(dir, SET_ASIDE), fs);
  if (!note || (note.reason !== "unfinished" && note.reason !== "failed")) return null;
  if ((note.id ?? null) !== id || !(Date.parse(note.at) >= startedAt)) return null;
  return note;
}

/** The rail circle and the name of the place whose folder is `dir`: This computer's data folder, one of its workspaces
 * (`profileName(id)`, null for an unnamed one) or a named local environment. */
export function restorePlace({ dir, dataDir, saved = [], profileName = () => null, t }) {
  const computer = t("rail.thisComputer");
  if (same(dir, dataDir)) return { tile: environments.LOCAL_ID, name: computer };
  if (same(path.dirname(dir), profilesDir(dataDir))) { const id = path.basename(dir); return { tile: `${PROFILE_PLACE}${id}`, name: profileName(id) || computer }; }
  const entry = saved.find((candidate) => candidate?.kind === "local" && same(candidate.dataDir, dir));
  return entry ? { tile: entry.id, name: entry.name || computer } : { tile: null, name: computer };
}

/** What to say: `restoring` (a click while the restore is installing), `unfinished` (the start ended before it answered),
 * or the server's note of a restore it did not install. */
export function restoreWords(t, said, { place, app }) {
  if (said === "restoring") return t("native.places.restoring", { place, app });
  if (said === "unfinished") return t("native.places.restoreUnfinished", { place, app });
  return said.reason === "failed" && said.error ? t("native.places.restoreFailed", { reason: said.error }) : t("native.places.restoreSetAside", { place });
}

/**
 * @param {{ t(key: string, params?: object): string, app(): string, place(dir: string): { tile: string | null, name: string },
 *   tell(text: string): void, changed?(): void, log?(line: string): void, fs?: typeof nodeFs, now?(): number }} deps
 * `tell`: says something the person should know without waiting for an answer. `changed`: the rail's circles look again.
 */
export function createRestoreStarts({ t, app, place, tell, changed = () => {}, log = () => {}, fs = nodeFs, now = Date.now }) {
  /** The start installing a restore now. */
  let current = null;
  /** Folders whose last start installing a restore ended before it answered: the outcome. */
  const failed = new Map();
  /** Those folders' restores, still to be explained once a start there answers (`{ id, startedAt }`). */
  const unsettled = new Map();
  const words = (said, dir) => restoreWords(t, said, { place: place(dir).name, app: app() });
  const notify = () => { try { changed(); } catch {} };

  return {
    /** A server child is about to start on `dir`; null when there is nothing of a restore to watch. */
    begin(dir) {
      const id = pendingRestoreId(dir, fs), earlier = unsettled.get(folderKey(dir));
      if (id === undefined && !earlier) { failed.delete(folderKey(dir)); return null; }
      let settle;
      const done = new Promise((resolve) => { settle = resolve; });
      const start = id === undefined ? { dir, ...earlier, installing: false } : { dir, id, startedAt: now(), installing: true };
      Object.assign(start, { done, settle, told: false });
      if (start.installing) { current = start; notify(); }
      return start;
    },
    /** The start ended: `outcome` is the health probe's ("ready" once it answered). */
    end(start, outcome) {
      if (!start) return;
      if (current === start) { current = null; notify(); }
      const ready = outcome === "ready", dir = folderKey(start.dir), name = start.id ?? "(unreadable)";
      start.settle(ready);
      if (!ready) {
        if (!start.installing) return;
        failed.set(dir, outcome);
        unsettled.set(dir, { id: start.id, startedAt: start.startedAt });
        log(`restore at start: ${start.dir} did not open while installing restore ${name} (${outcome} after ${Math.round((now() - start.startedAt) / 1000)}s); its next start tries again, and sets the restore aside once its starts run out`);
        return;
      }
      failed.delete(dir);
      unsettled.delete(dir);
      const note = setAsideNote(start.dir, start, fs);
      if (!note) {
        if (start.installing) log(`restore at start: ${start.dir} opened, restore ${name} ${pendingRestoreId(start.dir, fs) === undefined ? "installed" : "still waiting"}`);
        return;
      }
      log(`restore at start: ${start.dir} opened as it was; restore ${name} was not installed (${note.reason === "failed" ? note.error ?? "failed" : `${note.starts} starts did not finish it`})`);
      tell(words(note, start.dir));
    },
    /** Another click for `dir` while its start installs a restore: said once, and the click waits for that same start.
     * Settles true once it answered; null when no such start runs. */
    join(dir) {
      if (!current || !same(current.dir, dir)) return null;
      if (!current.told) { current.told = true; tell(words("restoring", dir)); }
      return current.done;
    },
    /** Why the last start on `dir` did not open, when it was installing a restore; else null. */
    failureText(dir) {
      return failed.has(folderKey(dir)) ? words("unfinished", dir) : null;
    },
    /** The rail circle of the place whose start installs a restore now, else null. */
    running() {
      return current ? place(current.dir).tile : null;
    },
  };
}
