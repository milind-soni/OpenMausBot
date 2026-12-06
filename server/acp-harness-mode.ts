import type { BotRecord } from "./store.ts";

type HarnessSetting = Pick<BotRecord, "acpHarness">;

function harnessMode(bot: HarnessSetting | null | undefined) {
  return bot?.acpHarness ?? "mausbot";
}

export function usesAgentHarness(bot: HarnessSetting | null | undefined) {
  return harnessMode(bot) === "agent";
}

export function harnessModeChanged(bot: HarnessSetting | null | undefined, next: HarnessSetting["acpHarness"]) {
  return next !== undefined && next !== harnessMode(bot);
}

export function resetHarnessSessions(bot: BotRecord, threadChanged: (threadId: string) => void) {
  bot.harnessChangedAt = Date.now();
  bot.resumeCursors = {};
  for (const task of bot.tasks ?? []) {
    task.resumeCursors = {};
    delete task.lastInstanceId;
    delete task.handedMessages;
    threadChanged(task.threadId);
  }
}
