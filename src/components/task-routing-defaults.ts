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

const routingWrites = new WeakMap<object, Promise<TaskRoutingDefaults>>();

export async function saveRoutingField(
  source: object,
  current: TaskRoutingDefaults,
  next: TaskRoutingDefaults,
  change: TaskRoutingDefaultChange,
  write: (value: TaskRoutingDefaults) => Promise<void>,
) {
  const previous = routingWrites.get(source) ?? Promise.resolve(current);
  const result = previous.then(async (saved) => {
    const key = "tier" in change ? change.tier : "enabled";
    const updated = { ...saved, [key]: next[key] };
    if (next[key] === undefined) delete updated[key];
    await write(updated);
    return updated;
  });
  const settled = result.catch(() => previous);
  routingWrites.set(source, settled);
  try {
    await result;
  } finally {
    if (routingWrites.get(source) === settled) routingWrites.delete(source);
  }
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
