// A server child started on a folder with a restore waiting installs it before it answers (the server decides, from its
// own record of earlier starts, whether to install it or set it aside). The desktop only reads that folder: it says where
// the person looks that the place is restoring and how many tries are left, lets a second click wait for the same start,
// and says what happened when the place opened without the restore or did not open.
import nodeFs from "node:fs";
import path from "node:path";

import { profilesDir } from "./clean-workspace.mjs";
import { PROFILE_PLACE } from "./cloud-rail.mjs";
import environments from "./environments.cjs";

const PENDING = path.join(".backups", "pending-restore.json");
const ATTEMPTS = path.join(".backups", "restore-attempts.json");
const SET_ASIDE = path.join(".backups", "restore-set-aside.json");
/** The notes said already that are kept, newest last. */
const SHOWN_KEPT = 50;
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

/** Which try of restore `id` the next start in `dir` is, as the server counted the starts before it: `{ try, limit }`,
 * or null for its first. */
export function restoreTry(dir, id, fs = nodeFs) {
  const saved = readJson(path.join(dir, ATTEMPTS), fs);
  if (!saved || (saved.id ?? null) !== id || !Number.isSafeInteger(saved.starts) || saved.starts < 1) return null;
  const limit = Number.isSafeInteger(saved.limit) && saved.limit >= 1 ? saved.limit : 2;
  return { try: Math.min(saved.starts + 1, limit), limit };
}

/** The server's note of the last restore in `dir` it did not install, with the key it is said once by; else null. */
export function setAsideNote(dir, fs = nodeFs) {
  const note = readJson(path.join(dir, SET_ASIDE), fs);
  if (!note || (note.reason !== "unfinished" && note.reason !== "failed") || typeof note.at !== "string") return null;
  return { ...note, key: `${note.id ?? "unreadable"}@${note.at}` };
}

/** The server said, at the start that began at `startedAt` (ms), that the restore's copy began and its recovery stops every
 * start until someone helps: the place will not open by trying again. */
export function needsAttention(dir, startedAt, fs = nodeFs) {
  const note = readJson(path.join(dir, SET_ASIDE), fs);
  return note?.reason === "attention" && Date.parse(note.at) >= startedAt;
}

/** The rail circle and the name of the place whose folder is `dir`: This computer's data folder, or the workspace that is
 * This computer's own copy now (`stayed`), one of its other workspaces (`profileName(id)`, null for an unnamed one) or a
 * named local environment. */
export function restorePlace({ dir, dataDir, saved = [], profileName = () => null, stayed = null, t }) {
  const computer = t("rail.thisComputer");
  if (same(dir, dataDir)) return { tile: environments.LOCAL_ID, name: computer };
  if (same(path.dirname(dir), profilesDir(dataDir))) {
    const id = path.basename(dir);
    return id === stayed ? { tile: environments.LOCAL_ID, name: computer } : { tile: `${PROFILE_PLACE}${id}`, name: profileName(id) || computer };
  }
  const entry = saved.find((candidate) => candidate?.kind === "local" && same(candidate.dataDir, dir));
  return entry ? { tile: entry.id, name: entry.name || computer } : { tile: null, name: computer };
}

/** What to say: `restoring` (a click while the restore is installing), `unfinished` (the start ended before it answered),
 * `attention` (it ended where only help opens the place), `waiting` (the line while it installs, with `again` for a try
 * after one that did not finish), or the server's note of a restore it did not install. */
export function restoreWords(t, said, { place, app, again = null }) {
  if (said === "restoring") return t("native.places.restoring", { place, app });
  if (said === "unfinished") return t("native.places.restoreUnfinished", { place, app });
  if (said === "attention") return t("native.places.restoreAttention", { place });
  if (said === "waiting") return again ? t("native.restore.again", { place, app, try: again.try, limit: again.limit }) : t("native.restore.waiting", { app });
  return said.reason === "failed" && said.error ? t("native.places.restoreFailed", { reason: said.error }) : t("native.places.restoreSetAside", { place });
}

/**
 * @param {{ t(key: string, params?: object): string, app(): string, place(dir: string): { tile: string | null, name: string },
 *   computer?(): string | null, tell(text: string): void, installing?(line: string): void, ended?(ready: boolean): void,
 *   shownFile?(): string | null, changed?(): void, log?(line: string): void, fs?: typeof nodeFs, now?(): number }} deps
 * `computer()`: the folder This computer opens. `tell`: says something the person should know without waiting for an
 * answer. `installing(line)`: a start began installing a restore, and `line` says so where the person looks; `ended`: it
 * ended. `shownFile()`: where the notes already said are kept, so each is said once. `changed`: the rail looks again.
 */
export function createRestoreStarts({ t, app, place, computer = () => null, tell, installing = () => {}, ended = () => {}, shownFile = () => null, changed = () => {}, log = () => {}, fs = nodeFs, now = Date.now }) {
  /** The start installing a restore now. */
  let current = null;
  /** Folders whose last start installing a restore ended before it answered: the outcome. */
  const failed = new Map();
  const words = (said, dir, again) => restoreWords(t, said, { place: place(dir).name, app: app(), again });
  const notify = () => { try { changed(); } catch {} };
  const shown = () => { const file = shownFile(); const list = file ? readJson(file, fs) : null; return Array.isArray(list) ? list.filter((key) => typeof key === "string") : []; };
  const remember = (key) => {
    const file = shownFile();
    if (!file) return;
    try {
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify([...shown().filter((kept) => kept !== key), key].slice(-SHOWN_KEPT)), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (error) { log(`restore at start: could not keep that a note was said (${error?.message ?? error})`); }
  };

  return {
    /** A server child is about to start on `dir`. */
    begin(dir) {
      const id = pendingRestoreId(dir, fs);
      let settle;
      const done = new Promise((resolve) => { settle = resolve; });
      const start = { dir, id: id ?? null, startedAt: now(), installing: id !== undefined, done, settle, told: false, line: null };
      if (!start.installing) { failed.delete(folderKey(dir)); return start; }
      const again = restoreTry(dir, start.id, fs);
      start.line = words("waiting", dir, again);
      current = start;
      if (again) log(`restore at start: ${dir} installs restore ${start.id ?? "(unreadable)"} again, try ${again.try} of ${again.limit}`);
      notify();
      try { installing(start.line); } catch {}
      return start;
    },
    /** The start ended: `outcome` is the health probe's ("ready" once it answered). */
    end(start, outcome) {
      if (!start) return;
      const ready = outcome === "ready", dir = folderKey(start.dir), name = start.id ?? "(unreadable)";
      if (current === start) { current = null; notify(); }
      if (!ready && start.installing) failed.set(dir, needsAttention(start.dir, start.startedAt, fs) ? "attention" : outcome);
      start.settle(ready);
      if (start.installing) { try { ended(ready); } catch {} }
      if (!ready) {
        if (!start.installing) return;
        log(`restore at start: ${start.dir} did not open while installing restore ${name} (${outcome} after ${Math.round((now() - start.startedAt) / 1000)}s); ${failed.get(dir) === "attention" ? "its recovery stops every start and needs attention; its original files are kept in .backups" : "its next start tries again, and sets the restore aside once its starts run out"}`);
        return;
      }
      failed.delete(dir);
      const note = setAsideNote(start.dir, fs);
      if (note && !shown().includes(note.key)) {
        remember(note.key);
        log(`restore at start: ${start.dir} opened as it was; restore ${note.id ?? "(unreadable)"} was not installed (${note.reason === "failed" ? note.error ?? "failed" : `${note.starts} starts did not finish it`})`);
        tell(words(note, start.dir));
        return;
      }
      if (start.installing) log(`restore at start: ${start.dir} opened, restore ${name} ${pendingRestoreId(start.dir, fs) === undefined ? "installed" : "still waiting"}`);
    },
    /** A click for `dir` while a start installs a restore: that it is restoring is said once. A click for the place
     * restoring waits for that same start: settles true once it answered. Null for any other click, or with no such start
     * (one server runs at a time: a click for another of this computer's places waits for the restore as before). */
    join(dir) {
      if (!current) return null;
      if (!current.told) { current.told = true; tell(words("restoring", current.dir)); }
      return same(current.dir, dir) ? current.done : null;
    },
    /** Why the last start on `dir` did not open, when it was installing a restore; else null. */
    failureText(dir) {
      const outcome = failed.get(folderKey(dir));
      return outcome === undefined ? null : words(outcome === "attention" ? "attention" : "unfinished", dir);
    },
    /** The rail circle of the place whose start installs a restore now, else null. */
    running() {
      return current ? place(current.dir).tile : null;
    },
    /** The line saying the restore installs and how many tries are left, while one does; else null. */
    line: () => current?.line ?? null,
    /** The folder This computer opens: its own data folder, or the workspace that is its own copy now. */
    computerDir: () => computer(),
  };
}
