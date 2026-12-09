// A flipped folder whose start stopped (registry-stop.ts; docs/design/threads-in-sqlite.md, section 4 (c2)). The check
// says why, and which recovery choices can work here. A choice is never one of the doctor's safe fixes: a start's own
// run and a plain `--fix` change nothing. It runs only when a person names it
// (`openmausbot doctor --data --recover registry-keep-rows`), under the folder's lease, so never on a running server.
import { existsSync } from "node:fs";
import { join } from "node:path";

import { asideFiles } from "../../registry-aside.ts";
import { REGISTRY_GENERATION_FILE } from "../../registry-generation.ts";
import { applyRegistryRecovery, offeredChoices } from "../../registry-recovery.ts";
import { isRecoveryChoice, readRegistryStop, recoveryFixName, registryStopLine, registryStopPath, retryReason, type RegistryRecoveryChoiceId } from "../../registry-stop.ts";
import type { DoctorCheck } from "../types.ts";

export const REGISTRY_STOP_CHECK = "registry-stop";

/** `registry-keep-rows` (the doctor's name for a choice) as the choice, or null. */
export function recoveryChoiceOf(name: string): RegistryRecoveryChoiceId | null {
  const choice = name.startsWith("registry-") ? name.slice("registry-".length) : name;
  return isRecoveryChoice(choice) ? choice : null;
}

export function registryStopCheck(recover?: RegistryRecoveryChoiceId): DoctorCheck {
  return {
    id: REGISTRY_STOP_CHECK,
    title: "Conversations database",
    looksAt: "registry-stop.json",
    check(ctx) {
      const stop = readRegistryStop(ctx.dataDir);
      const aside = asideFiles(ctx.dataDir);
      const kept = aside.count ? ` ${aside.count} set-aside file${aside.count === 1 ? "" : "s"} (${Math.ceil(aside.bytes / 1024)} KB) from earlier choices or foreign files are kept in the folder.` : "";
      if (!stop) {
        // In the look after a choice was applied (`earlier` is set) the stop is gone because it was answered.
        return recover && !ctx.earlier
          ? { status: "problem", summary: "This folder's last start did not stop, so there is nothing to recover. Nothing was changed." }
          : { status: "ok", summary: `The last start did not stop on it.${kept}` };
      }
      if (stop.applying) {
        // A started choice is finished by the next start, or by naming it again here; its undo may cut in.
        const undo = stop.applying.choice !== "put-back" && stop.choices.includes("put-back");
        const mine = !recover || recover === stop.applying.choice || (undo && recover === "put-back");
        return {
          status: "problem",
          fixable: ctx.mode === "command" && Boolean(recover) && mine,
          summary: `The choice ${recoveryFixName(stop.applying.choice)} had started and was not finished${stop.detail ? ` (${stop.detail})` : ""}; the next start tries again.${undo ? ` To undo it instead: "openmausbot doctor --data --recover registry-put-back" puts back the database it moved aside.` : ""}`,
          detail: { choice: recover ?? stop.applying.choice },
        };
      }
      const possible = retryReason(stop.reason) ? [] : offeredChoices(ctx.dataDir, stop.reason).filter((choice) => stop.choices.includes(choice));
      const line = registryStopLine({ ...stop, choices: possible.filter((choice) => choice !== "put-back" || stop.asideAt === undefined) }).replace(/^OpenMausBot startup failed: /, "The last start stopped: ");
      // An older set a finished choice moved aside can be put back by name here, and only here.
      if (stop.asideAt !== undefined) possible.push("put-back");
      if (recover && !possible.includes(recover)) {
        return { status: "problem", summary: `${line} ${recoveryFixName(recover)} is not possible for this stop. Nothing was changed.` };
      }
      return { status: "problem", fixable: ctx.mode === "command" && Boolean(recover), summary: `${line}${kept}`, ...(recover ? { detail: { choice: recover } } : {}) };
    },
    fix(ctx, finding, backup) {
      const choice = (finding.detail as { choice?: RegistryRecoveryChoiceId } | undefined)?.choice;
      if (ctx.mode !== "command" || !recover || !choice) throw new Error("a recovery choice runs only when a person names it");
      // The database a choice replaces is moved aside whole, which is its copy; the two small files are copied too.
      backup.copy(REGISTRY_STOP_CHECK, registryStopPath(ctx.dataDir));
      const generation = join(ctx.dataDir, REGISTRY_GENERATION_FILE);
      if (existsSync(generation)) backup.copy(REGISTRY_STOP_CHECK, generation);
      return applyRegistryRecovery(ctx.dataDir, choice, { now: ctx.now, dated: true });
    },
  };
}
