import type { ModelSelection } from "./contracts.ts";
import type { Store } from "./store.ts";

export interface BusyProviderDeps {
  store: Pick<Store, "bots" | "tasks">;
  threadBusy(botId: string, threadId: string): boolean;
  botForThread(botId: string, threadId: string): Pick<{ modelSelection: ModelSelection }, "modelSelection"> | null;
  activeGroupTurnForBot(botId: string): { threadId: string } | null;
}

/** The model each running turn uses, with the bot running it: a conversation's own model, or the bot's for a room turn. */
export function busyProviderSelections(deps: BusyProviderDeps): Array<{ selection: ModelSelection; botName: string }> {
  return deps.store.bots.flatMap((bot) => {
    const busyTasks = deps.store.tasks(bot.id).filter((task) => deps.threadBusy(bot.id, task.threadId));
    const selections = busyTasks.map((task) => deps.botForThread(bot.id, task.threadId)!.modelSelection);
    if (deps.activeGroupTurnForBot(bot.id) || (bot.busy && busyTasks.length === 0)) selections.push(bot.modelSelection);
    return selections.map((selection) => ({ selection, botName: bot.name }));
  });
}
