import type { ModelSelection } from "./contracts.ts";
import type { Store } from "./store.ts";

export interface BusyProviderDeps {
  store: Pick<Store, "bots" | "tasks">;
  threadBusy(botId: string, threadId: string): boolean;
  botForThread(botId: string, threadId: string): Pick<{ modelSelection: ModelSelection }, "modelSelection"> | null;
  groupTurnsForBot(botId: string): { threadId: string }[];
  runningInstanceId(botId: string, threadId: string): string | undefined;
}

/** The engine each running turn actually uses, with the bot running it: dispatch may have put the turn on a backup or the image route instead of the bot's own selection. */
export function busyProviderSelections(deps: BusyProviderDeps): Array<{ selection: ModelSelection; botName: string }> {
  return deps.store.bots.flatMap((bot) => {
    const onRunningEngine = (selection: ModelSelection, threadId: string): ModelSelection => {
      const instanceId = deps.runningInstanceId(bot.id, threadId);
      return instanceId && instanceId !== selection.instanceId ? { ...selection, instanceId } : selection;
    };
    const busyTasks = deps.store.tasks(bot.id).filter((task) => deps.threadBusy(bot.id, task.threadId));
    const selections = busyTasks.map((task) => onRunningEngine(deps.botForThread(bot.id, task.threadId)!.modelSelection, task.threadId));
    const groupTurns = deps.groupTurnsForBot(bot.id);
    selections.push(...groupTurns.map((turn) => onRunningEngine(bot.modelSelection, turn.threadId)));
    if (groupTurns.length === 0 && bot.busy && busyTasks.length === 0) selections.push(bot.modelSelection);
    return selections.map((selection) => ({ selection, botName: bot.name }));
  });
}
