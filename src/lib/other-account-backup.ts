import type { Bot, InstanceInfo } from "@/state/store";

/** As many backups as the server keeps for one bot. */
export const MAX_BACKUPS = 5;

/** The one-tap backup offer: another signed-in account of the bot's own provider that offers the bot's model and is
 * not in its backups yet. Undefined when there is none or the list is full. */
export function otherAccountBackup(bot: Pick<Bot, "modelSelection" | "fallback">, instances: readonly InstanceInfo[]): { instance: InstanceInfo; model: string } | undefined {
  const chain = bot.fallback ?? [];
  const main = instances.find((one) => one.instanceId === bot.modelSelection.instanceId);
  const model = bot.modelSelection.model || main?.models.default;
  if (!main || !model || chain.length >= MAX_BACKUPS) return undefined;
  const instance = instances.find((one) => one.instanceId !== main.instanceId && one.driverKind === main.driverKind
    && !one.policy && one.snapshot.state === "available" && one.snapshot.authenticated !== false
    && !chain.some((entry) => entry.instanceId === one.instanceId)
    && one.models.options.some((option) => option.id === model && !option.orgBlocked && !option.needsCliUpdate));
  return instance && { instance, model };
}
