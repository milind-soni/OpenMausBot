import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";

import type { CommandAllowlistResponse } from "../shared/command-allowlist.ts";
import type { CommandAllowlistStore } from "./command-allowlist.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import type { BotRecord, Store } from "./store.ts";

export const COMMAND_ALLOWLIST_DRIVERS = new Set([
  "claudeAgent", "codex", "antigravityAgent", "grokAgent", "opencodeGo", "kimiAgent",
  "droidAgent", "qwenAgent", "geminiAgent", "hermesAgent", "customAcp",
]);

export function commandAllowlistResponse(
  bot: BotRecord,
  deps: {
    registry: Pick<ProviderRegistry, "get">;
    store: Pick<Store, "taskByThread">;
    dataDir: string;
    allowlist: Pick<CommandAllowlistStore, "list">;
  },
): CommandAllowlistResponse {
  const instance = deps.registry.get(bot.modelSelection.instanceId);
  const task = deps.store.taskByThread(bot.id, bot.threadId);
  let cwd = task?.cwd !== undefined ? task.cwd : bot.cwd ?? join(realpathSync(deps.dataDir), "task-workspaces", bot.id, bot.threadId);
  if (cwd && existsSync(cwd)) cwd = realpathSync(cwd);
  return {
    rules: deps.allowlist.list(bot.id),
    supported: COMMAND_ALLOWLIST_DRIVERS.has(instance?.driverKind ?? ""),
    context: {
      providerInstanceId: bot.modelSelection.instanceId,
      cwd,
    },
  };
}
