import type { TaskRoutingTiers, TaskTierName } from "../../shared/model-routing";

export type TaskRoutingDefaultChange = { auto: true } | { tier: TaskTierName };

export function followPatchForDefaultChange(
  bot: { taskRoutingTiers?: TaskRoutingTiers },
  change: TaskRoutingDefaultChange,
): { taskRouting: null } | { taskRoutingTiers: TaskRoutingTiers } {
  if ("auto" in change) return { taskRouting: null };
  return { taskRoutingTiers: { ...bot.taskRoutingTiers, [change.tier]: null } };
}

export function applyTaskRoutingDefaultToBots(
  bots: ReadonlyArray<{ id: string; taskRoutingTiers?: TaskRoutingTiers }>,
  change: TaskRoutingDefaultChange,
  apply: boolean,
  patch: (botId: string, body: ReturnType<typeof followPatchForDefaultChange>) => void,
): void {
  if (!apply) return;
  for (const bot of bots) patch(bot.id, followPatchForDefaultChange(bot, change));
}
