// Whether the AI a routine's next run would work on still refuses work, as far as this server knows, for the spacing of its
// scheduled runs on a Cloud home (routine-failure-spacing.ts). It reads what the takeover already keeps on disk, so a
// sign-in, a turn that works, a reset or another AI chosen ends the spacing at once, a restart in between included.
import type { ModelSelection } from "../../shared/wire.ts";
import { limitFailsRunsUntil } from "../routine-recovery.ts";
import type { Routine } from "../routines.ts";
import type { BotRecord } from "../store.ts";
import type { LimitTakeover } from "./limit-takeover.ts";

export interface RefusingAiDeps {
  takeover(): Pick<LimitTakeover, "stillRefusing" | "routineBackup">;
  bot(botId: string): BotRecord | undefined | null;
  /** The model the routine's next run works on; undefined: the bot's own. */
  runModel(routine: Routine): ModelSelection | undefined;
  /** Automatic recovery has a backup of its own for this bot. */
  startupRecovery(bot: BotRecord): boolean;
  /** Each person signs this account in for themselves: nothing kept here speaks for it. */
  ownSubscription(instanceId: string): boolean;
}

export function createRefusingAi(deps: RefusingAiDeps) {
  return (routine: Routine, botId: string): { until?: number } | null => {
    const bot = routine.target === "bot" ? deps.bot(botId) : null;
    if (!bot) return null;
    const modelSelection = deps.runModel(botId === routine.botId ? routine : { ...routine, botId }) ?? bot.modelSelection;
    if (deps.ownSubscription(modelSelection.instanceId)) return null;
    const takeover = deps.takeover(), held = takeover.stillRefusing(modelSelection);
    if (!held || takeover.routineBackup({ ...bot, modelSelection }, held.scope, { ownSubscription: false, startupRecovery: deps.startupRecovery(bot) })) return null;
    // A refused run that would wait for the reset and start again then is not one that only fails: it is never held back.
    const until = Math.min(held.until ?? Infinity, held.resetsAt === undefined ? Infinity : limitFailsRunsUntil(routine.schedule, held.resetsAt));
    return until === Infinity ? {} : { until };
  };
}
