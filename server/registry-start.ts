// How a server start meets a flipped folder that cannot safely load (docs/design/threads-in-sqlite.md, section 4
// (c2)): the Store's constructor throws a RegistryLoadError, and the start ends here with one plain line, last in the
// log, and a record of the stop (registry-stop.json) for whoever answers it: the doctor on a server, the recovery
// page on a desktop. A start that loads clears an older record. A recovery choice that had started is finished first;
// when it cannot be, the record keeps it (a later start tries again) and its undo is offered.
import { applyRecoveryRequestAtStart } from "./registry-recovery-env.ts";
import { noteUnfinishedChoice, offeredChoices, olderAsideSet, resumeRegistryRecovery } from "./registry-recovery.ts";
import {
  clearRegistryStop, noteRegistryStop, readRegistryStop, RegistryLoadError, registryStopLine, retryReason, stopExitCode,
  UNEXPECTED_STARTS_BEFORE_STOP, type RegistryStop,
} from "./registry-stop.ts";

export interface RegistryStartOptions {
  log?: (line: string) => void;
  exit?: (code: number) => never;
  /** Runs first, before an interrupted choice is finished and before the store opens. By default: the desktop's
   * one-shot choice (registry-recovery-env.ts), which this process was started with; it may be the undo of a started
   * choice, so it goes before that choice is tried again. */
  beforeOpen?: (dataDir: string) => void;
}

function stopNow(dataDir: string, error: RegistryLoadError, log: (line: string) => void, exit: (code: number) => never): never {
  const choices = retryReason(error.reason) ? [] : offeredChoices(dataDir, error.reason);
  const asideAt = olderAsideSet(dataDir, error.reason);
  let stop: Pick<RegistryStop, "reason" | "detail" | "choices" | "repeats" | "asideAt"> = { reason: error.reason, detail: error.detail, choices, ...(asideAt !== undefined ? { asideAt } : {}) };
  // The record may be impossible to write (a folder that cannot be written is one of the reasons to stop).
  try { stop = noteRegistryStop(dataDir, error, choices, Date.now, asideAt); } catch {}
  log(registryStopLine(stop));
  return exit(stopExitCode(stop));
}

/** A started choice could not be finished. Its record stays; the line says what failed and how to undo the choice. */
function unfinished(dataDir: string, error: unknown, log: (line: string) => void, exit: (code: number) => never): never {
  const why = `a recovery choice that had started could not be finished (${error instanceof Error ? error.message : String(error)})`;
  let stop: RegistryStop | null = null;
  try { stop = noteUnfinishedChoice(dataDir, why); } catch {}
  const again = (stop?.repeats ?? 1) < UNEXPECTED_STARTS_BEFORE_STOP;
  const undo = stop?.choices.includes("put-back") ? ` To undo that choice instead, with the server stopped: "openmausbot doctor --data --recover registry-put-back" (it puts back the database the choice moved aside).` : "";
  log(`OpenMausBot startup failed: ${why}. Nothing was deleted: what the choice moved aside is still in the data folder. ${again ? "The next start tries again." : "It failed on several starts in a row, so OpenMausBot is not started again by itself."}${undo}`);
  return exit(stopExitCode({ reason: "unexpected", repeats: stop?.repeats ?? 1 }));
}

export function openStoreOrStop<T>(dataDir: string, open: () => T, options: RegistryStartOptions = {}): T {
  const log = options.log ?? ((line: string) => console.error(line));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  (options.beforeOpen ?? ((dir: string) => applyRecoveryRequestAtStart(dir, log)))(dataDir);
  try {
    const did = resumeRegistryRecovery(dataDir, log);
    if (did) log(`[registry-recovery] finished a choice that was interrupted: ${did}`);
  } catch (error) {
    return unfinished(dataDir, error, log, exit);
  }
  let store: T;
  try {
    store = open();
  } catch (error) {
    if (!(error instanceof RegistryLoadError)) throw error;
    return stopNow(dataDir, error, log, exit);
  }
  if (readRegistryStop(dataDir)) {
    try { clearRegistryStop(dataDir); } catch {}
  }
  return store;
}
