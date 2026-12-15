// The lease of a folder the app makes for this computer alone, beside its data folder: a profile's (This Mac on the rail)
// or the clean workspace's (clean-workspace.mjs). Neither is ever carried to another computer by the app, so a lease
// record another machine wrote there came with the folder itself (a home folder migrated from another computer), and
// the process behind it never ran here. The lease would refuse it at every start, for good, with nothing in the app to
// clear it; so those records are cleared first, where the record provably names another machine and the folder is
// provably this computer's alone (data-dir-lease.mjs `clearRecordsAnotherMachineLeftInOwnFolder`).
//
// Security: only these two kinds of folder, by their exact path. This computer's data folder and a named local
// environment (a folder the person chose, which may sit on a shared volume) keep the lease as it is, and a record of
// this machine's own is never cleared: a live owner still refuses, a dead one is recovered as before.
import path from "node:path";

import { cleanWorkspaceDir, PROFILE_ID, profilesDir } from "./clean-workspace.mjs";
import { acquireDataDirLease, clearRecordsAnotherMachineLeftInOwnFolder } from "./data-dir-lease.mjs";

/** `dir` is the clean workspace's folder or a profile's, of the computer whose data folder is `dataDir`. */
export function ownFolder(dataDir, dir) {
  if (typeof dataDir !== "string" || !dataDir || typeof dir !== "string" || !dir) return false;
  const at = path.resolve(dir);
  if (at === path.resolve(cleanWorkspaceDir(dataDir))) return true;
  return path.dirname(at) === path.resolve(profilesDir(dataDir)) && PROFILE_ID.test(path.basename(at));
}

/**
 * The lease on `dir`, as acquireDataDirLease takes it; for a folder of this computer's own, records another machine left
 * in it are cleared first, each logged as it goes (also when a later record stops the clearing). A record that can't be cleared is left to the lease, which refuses it and says why.
 * @param {string} dir
 * @param {{ dataDir: string, t?: unknown, log?(line: string): void, acquire?: typeof acquireDataDirLease, clear?: typeof clearRecordsAnotherMachineLeftInOwnFolder }} deps
 */
export function acquireOwnFolderLease(dir, { dataDir, t, log = () => {}, acquire = acquireDataDirLease, clear = clearRecordsAnotherMachineLeftInOwnFolder }) {
  if (ownFolder(dataDir, dir)) {
    try {
      clear(dir, { removed: (record) => log(`lease: removed ${record.path}, left by another computer (${record.host}, process ${record.pid}); ${dir} is this computer's own`) });
    } catch (error) {
      log(`lease: could not clear another computer's records in ${dir} (${error?.message ?? error})`);
    }
  }
  return acquire(dir, { t });
}
