// Reads a folder on this computer for Files: every regular file as a wire path with its size, modified time and sha256,
// hashing only what changed since the base. A file still being written, or open in Office, is unsettled and waits. A link
// or a hard-linked file is `kept`: there, but never carried, so it can never read as deleted; a linked folder keeps
// everything under it (`keptDirs`).
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import { setImmediate as othersFirst } from "node:timers/promises";
import { QUIET_MS, skipped, validWirePath } from "./cloud-sync-rules.mjs";

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file).on("error", reject).on("data", (chunk) => hash.update(chunk)).on("end", () => resolve(hash.digest("hex")));
  });
}

function* walkPc(root, wire = "", real = []) {
  let entries;
  // Only a folder that is not there reads as empty; anything else stops the scan, so nothing reads as deleted unproven.
  try { entries = readdirSync(join(root, ...real), { withFileTypes: true }); } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  // Office names a document's owner file "~$" and the document's name without its first two characters.
  const openInOffice = entries.filter(({ name }) => name.startsWith("~$") && name.length > 2).map(({ name }) => name.slice(2));
  const syncNames = new Map();
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const file = join(root, ...real, entry.name);
    if (/\.omb-sync-[0-9a-f]+$/.test(entry.name)) {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile()) yield { temp: true, file, mtimeMs: stat.mtimeMs };
      continue;
    }
    const name = entry.name.normalize("NFC");
    const path = wire ? `${wire}/${name}` : name;
    if (skipped(entry.name, entry.isDirectory()) || !validWirePath(path)) continue;
    const previous = syncNames.get(name);
    if (previous !== undefined && previous !== entry.name) {
      throw new Error(`${JSON.stringify(previous)} and ${JSON.stringify(entry.name)} have the same sync name. Rename one before syncing.`);
    }
    syncNames.set(name, entry.name);
    if (entry.isDirectory()) { yield* walkPc(root, path, [...real, entry.name]); continue; }
    if (entry.isSymbolicLink()) { yield { path, kept: true, dir: statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false }; continue; }
    if (!entry.isFile()) continue;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    if (stat.nlink !== 1) { yield { path, kept: true, dir: false }; continue; }
    const locked = openInOffice.some((rest) => entry.name.endsWith(rest));
    yield { path, file, size: stat.size, mtimeMs: stat.mtimeMs, locked };
  }
}

/** A scan shares its thread with the app's windows, so it stops this often to let them answer. */
const SCAN_TURN_MS = 8;

export async function scanPc(root, base, { now = Date.now, hash = sha256File } = {}) {
  const entries = new Map();
  const temps = [], keptDirs = [];
  let turnAt = performance.now();
  for (const item of walkPc(root)) {
    if (performance.now() - turnAt >= SCAN_TURN_MS) {
      await othersFirst();
      turnAt = performance.now();
    }
    if (item.temp) { temps.push({ file: item.file, mtimeMs: item.mtimeMs }); continue; }
    if (item.kept) { if (item.dir) keptDirs.push(item.path); else entries.set(item.path, { kept: true }); continue; }
    const known = base.get(item.path);
    if (known && known.size === item.size && known.mtimeMs === item.mtimeMs) {
      entries.set(item.path, { sha256: known.sha256, size: item.size, mtimeMs: item.mtimeMs, file: item.file });
      continue;
    }
    if (item.locked || now() - item.mtimeMs < QUIET_MS) { entries.set(item.path, { unsettled: true }); continue; }
    let sha256;
    try { sha256 = await hash(item.file); } catch { entries.set(item.path, { unsettled: true }); continue; }
    const after = lstatSync(item.file, { throwIfNoEntry: false });
    if (!after || after.size !== item.size || after.mtimeMs !== item.mtimeMs) { entries.set(item.path, { unsettled: true }); continue; }
    entries.set(item.path, { sha256, size: item.size, mtimeMs: item.mtimeMs, file: item.file });
  }
  return { entries, temps, keptDirs };
}

/** True when the folder's file system treats "A.txt" and "a.txt" as one file. */
export function caseInsensitive(root, platform = process.platform) {
  if (platform === "win32") return true;
  const flipped = root.replace(/[A-Za-z](?=[^/]*$)/, (letter) => (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()));
  if (flipped === root) return platform === "darwin";
  try {
    const a = statSync(root), b = statSync(flipped);
    return a.ino === b.ino && a.dev === b.dev;
  } catch { return false; }
}

/**
 * True when no scan could see this change: it is inside a folder scans skip, or an entry they skip was written in place.
 * An entry that came, went or was renamed may have been, or have become, one they read.
 */
function unseenByScans(root, eventType, filename) {
  if (typeof filename !== "string") return false;
  const parents = filename.split(/[\\/]/);
  const name = parents.pop();
  if (parents.some((parent) => skipped(parent, true))) return true;
  if (eventType !== "change" || !(skipped(name, true) || skipped(name, false))) return false;
  try { return skipped(name, lstatSync(join(root, filename)).isDirectory()); } catch { return false; }
}

// Linux drops events past fs.inotify.max_queued_events (16,384 by default) and Node does not report the loss: this many
// unseen changes may have cost a seen one its event.
const MAY_HAVE_DROPPED = 1_000;

export function changeInSkippedFolder(name, platform = process.platform) {
  const parts = name.split(/[\\/]/);
  // On Linux fs.watch reports what is in .git only while .git itself is watched; macOS and Windows watch the whole tree.
  if (parts[0] === ".git" && (parts.length === 1 ? platform === "linux" : parts.length === 2 && ["HEAD", "config"].includes(parts[1]))) return false;
  return parts.some((part) => skipped(part, true));
}

export function watchSettledFolder(root, onChange, options = {}) {
  return watchFolder(root, onChange, { quietMs: QUIET_MS + 100, now: () => performance.now(), ...options });
}

const inOwnGit = (filename) => /^\.git(?:[\\/]|$)/.test(filename);

/** Calls `onChange` once a burst of changes goes quiet. Changes no scan could see count only while the last seen one may
 * still have been too fresh for a scan to carry (QUIET_MS), or when they are in the folder's own .git and `gitMoved` then
 * answers true. */
export function watchFolder(root, onChange, { debounceMs = 1_000, watchImpl = watch, quietMs = 0, now = Date.now, gitMoved } = {}) {
  let timer = null, oldest = null;
  let watcher;
  let seenAt = now(), settled = quietMs > 0, unseen = 0, eventAt = 0;
  const schedule = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(report, ms);
    timer.unref?.();
  };
  const report = () => {
    if (settled && !gitMoved?.()) return;
    const at = now();
    const rest = seenAt + quietMs - at;
    if (quietMs && oldest !== null && rest >= 2) {
      schedule(rest);
      if (at - oldest < quietMs) return;
      oldest = seenAt;
    } else {
      oldest = null;
      settled = at - seenAt >= QUIET_MS;
    }
    unseen = 0;
    onChange();
  };
  const ignore = (name) => {
    if (gitMoved && /^\.git(?:$|[\\/](?:refs(?:$|[\\/]heads(?:$|[\\/]))|packed-refs$))/.test(name)) return false;
    return changeInSkippedFolder(name);
  };
  try {
    watcher = watchImpl(root, { recursive: true, ignore }, (eventType, filename) => {
      if (now() - eventAt >= debounceMs) unseen = 0;
      eventAt = now();
      const gitMetadata = !gitMoved && typeof filename === "string" && /^\.git[\\/](HEAD|config)$/.test(filename);
      if (gitMetadata || !unseenByScans(root, eventType, filename) || ++unseen >= MAY_HAVE_DROPPED) {
        seenAt = now();
        oldest ??= seenAt;
        settled = false;
      } else if (settled ? !inOwnGit(filename) : quietMs > 0) return;
      schedule(debounceMs);
    });
    watcher.on?.("error", () => {});
  } catch { return () => {}; }
  return () => { clearTimeout(timer); watcher.close(); };
}
