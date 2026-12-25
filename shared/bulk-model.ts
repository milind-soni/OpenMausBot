import type { ModelSelection } from "./wire.ts";

export type BulkSnapshot = {
  selection: ModelSelection;
  starts?: ModelSelection;
  threads: { id: string; selection?: ModelSelection }[];
};

export function bulkSnapshot(bot: {
  modelSelection: ModelSelection;
  newThreadModel?: ModelSelection;
  tasks?: readonly { threadId: string; followsBotModel?: boolean; modelSelection?: ModelSelection }[];
}): BulkSnapshot {
  return {
    selection: bot.modelSelection, starts: bot.newThreadModel,
    threads: (bot.tasks ?? []).map(task => ({
      id: task.threadId, selection: task.followsBotModel ? undefined : task.modelSelection,
    })),
  };
}

export function modelFingerprint(snapshot: BulkSnapshot) {
  const fields = (m?: ModelSelection) => m && [m.instanceId, m.model, m.variant, m.effort];
  return JSON.stringify([fields(snapshot.selection), fields(snapshot.starts),
    snapshot.threads.map(thread => [thread.id, fields(thread.selection)])]);
}
