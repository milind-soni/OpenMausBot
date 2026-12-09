// How a server start meets a flipped folder that cannot safely load (docs/design/threads-in-sqlite.md, section 4
// (c2)): the Store's constructor throws a RegistryLoadError, and the start ends here with one plain line, last in the
// log, and a record of the stop (registry-stop.json) for whoever answers it: the doctor on a server, the recovery
// page on a desktop. A start that loads clears an older record. A recovery choice that had started is finished first.
import { applyRecoveryRequestAtStart } from "./registry-recovery-env.ts";
import { resumeRegistryRecovery, offeredChoices } from "./registry-recovery.ts";
import {
  clearRegistryStop, noteRegistryStop, readRegistryStop, REGISTRY_RETRY_EXIT_CODE, REGISTRY_STOP_EXIT_CODE, RegistryLoadError, registryStopLine,
  retryReason, type RegistryStop,
} from "./registry-stop.ts";

export interface RegistryStartOptions {
  log?: (line: string) => void;
  exit?: (code: number) => never;
  /** Runs before the store opens, after an interrupted choice was finished. By default: the desktop's one-shot choice
   * (registry-recovery-env.ts), which this process was started with. */
  beforeOpen?: (dataDir: string) => void;
}

function stopNow(dataDir: string, error: RegistryLoadError, log: (line: string) => void, exit: (code: number) => never): never {
  const choices = retryReason(error.reason) ? [] : offeredChoices(dataDir, error.reason);
  let stop: Pick<RegistryStop, "reason" | "detail" | "choices"> = { reason: error.reason, detail: error.detail, choices };
  // The record may be impossible to write (a folder that cannot be written is one of the reasons to stop).
  try { stop = noteRegistryStop(dataDir, error, choices); } catch {}
  log(registryStopLine(stop));
  return exit(retryReason(error.reason) ? REGISTRY_RETRY_EXIT_CODE : REGISTRY_STOP_EXIT_CODE);
}

export function openStoreOrStop<T>(dataDir: string, open: () => T, options: RegistryStartOptions = {}): T {
  const log = options.log ?? ((line: string) => console.error(line));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  try {
    const did = resumeRegistryRecovery(dataDir);
    if (did) log(`[registry-recovery] finished a choice that was interrupted: ${did}`);
    (options.beforeOpen ?? ((dir: string) => applyRecoveryRequestAtStart(dir, log)))(dataDir);
  } catch (error) {
    return stopNow(dataDir, new RegistryLoadError("unexpected", `a recovery choice could not be finished (${error instanceof Error ? error.message : String(error)})`), log, exit);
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
