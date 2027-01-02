import type { TaskRoutingDefaults, TaskRoutingTiers, TaskTierName } from "../../shared/model-routing";

export type TaskRoutingDefaultChange = { auto: true } | { tier: TaskTierName };

export function followPatchForDefaultChange(
  bot: { taskRoutingTiers?: TaskRoutingTiers },
  change: TaskRoutingDefaultChange,
): { taskRouting: null } | { taskRoutingTiers: TaskRoutingTiers } {
  if ("auto" in change) return { taskRouting: null };
  return { taskRoutingTiers: { ...bot.taskRoutingTiers, [change.tier]: null } };
}

export function createTaskRoutingDefaultsSaver(write: (next: TaskRoutingDefaults) => Promise<void>) {
  let chain = Promise.resolve();
  return (next: TaskRoutingDefaults) => {
    const result = chain.then(() => write(next)).then(() => true, () => false);
    chain = result.then(() => undefined);
    return result;
  };
}

export async function applyTaskRoutingDefaultAfterSave(
  saved: Promise<boolean>,
  bots: () => ReadonlyArray<{ id: string; taskRoutingTiers?: TaskRoutingTiers }>,
  change: TaskRoutingDefaultChange,
  apply: boolean,
  patch: (botId: string, body: ReturnType<typeof followPatchForDefaultChange>) => void,
): Promise<void> {
  if (await saved) applyTaskRoutingDefaultToBots(bots(), change, apply, patch);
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
