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
  let queued: TaskRoutingDefaults | null = null;
  let inflight: Promise<boolean> | null = null;
  const drain = async () => {
    let ok = true;
    while (queued) {
      const body = queued;
      queued = null;
      try {
        await write(body);
      } catch {
        ok = false;
        break;
      }
    }
    return ok;
  };
  return (next: TaskRoutingDefaults) => {
    queued = next;
    if (!inflight) inflight = drain().finally(() => { inflight = null; });
    return inflight;
  };
}

export async function applyTaskRoutingDefaultAfterSave(
  saved: Promise<boolean>,
  bots: ReadonlyArray<{ id: string; taskRoutingTiers?: TaskRoutingTiers }>,
  change: TaskRoutingDefaultChange,
  apply: boolean,
  patch: (botId: string, body: ReturnType<typeof followPatchForDefaultChange>) => void,
): Promise<void> {
  if (await saved) applyTaskRoutingDefaultToBots(bots, change, apply, patch);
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
