// The desktop's one-shot recovery choice (docs/design/threads-in-sqlite.md, section 4 (c2), PR 15). The desktop app
// starts its server once with OMB_REGISTRY_RECOVERY=<choice>:<stop id> after a person pressed a button on the
// recovery page. The value is taken out of this process's environment as the module loads, so no child of the server
// ever inherits it, and it is applied only when it names the stop recorded in this folder and a choice that stop
// offers. Anything else (a value left in a shell or a service file, a folder that never stopped, an earlier stop's id,
// a choice that was not offered) changes nothing and is logged in one line.
import { applyRegistryRecovery } from "./registry-recovery.ts";
import { isRecoveryChoice, readRegistryStop, writeRegistryStop } from "./registry-stop.ts";

export const REGISTRY_RECOVERY_ENV = "OMB_REGISTRY_RECOVERY";

/** Reads the variable and removes it from `env`. */
export function takeRecoveryRequest(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[REGISTRY_RECOVERY_ENV];
  delete env[REGISTRY_RECOVERY_ENV];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

const atLoad = takeRecoveryRequest();
let spent = false;

/** Applies `request` against the stop recorded in `dataDir`, when it answers that stop. Never throws. */
export function applyRecoveryRequest(dataDir: string, request: string | null, log: (line: string) => void): "applied" | "ignored" | "failed" {
  if (!request) return "ignored";
  const at = request.indexOf(":");
  const choice = at < 0 ? request : request.slice(0, at), stopId = at < 0 ? "" : request.slice(at + 1);
  const stop = readRegistryStop(dataDir);
  const ignored = (why: string) => { log(`[registry-recovery] ${REGISTRY_RECOVERY_ENV} was ignored: ${why}. Nothing was changed.`); return "ignored" as const; };
  if (!isRecoveryChoice(choice) || !stopId) return ignored("it does not name a choice and the stop it answers");
  if (!stop) return ignored("this folder has not stopped");
  if (stop.id !== stopId) return ignored("it answers an earlier stop of this folder");
  if (!stop.choices.includes(choice)) return ignored(`"${choice}" was not offered for this stop`);
  try {
    log(`[registry-recovery] ${choice}: ${applyRegistryRecovery(dataDir, choice, { stopId })}`);
    return "applied";
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log(`[registry-recovery] ${choice} could not be applied (${detail}).`);
    // The page that asked reads this back, so the person is told the choice did not work.
    try {
      const now = readRegistryStop(dataDir);
      if (now && now.id === stopId && !now.applying) writeRegistryStop(dataDir, { ...now, failed: { choice, detail: detail.slice(0, 300), at: new Date().toISOString() } });
    } catch {}
    return "failed";
  }
}

/** The request this process was started with, applied once, before the store opens. */
export function applyRecoveryRequestAtStart(dataDir: string, log: (line: string) => void): void {
  if (spent) return;
  spent = true;
  applyRecoveryRequest(dataDir, atLoad, log);
}
