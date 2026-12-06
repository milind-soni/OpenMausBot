import type { ModelSelection } from "../shared/wire.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import type { BotRecord, Store } from "./store.ts";

const signature = (selection: ModelSelection) => `${selection.instanceId}\0${selection.model}`;

/** Starts the one-model variant read after a person picks a model whose catalog entry has none yet. The read is
 * deliberately outside the saving request; when it confirms choices, `publish` makes connected clients reload instances. */
export function watchSelectedModelVariants(input: {
  store: Store;
  registry: Pick<ProviderRegistry, "get">;
  publish(): void;
}): () => void {
  const seen = new Map<string, string>();
  const pending = new Set<string>();

  const discover = (selection: ModelSelection) => {
    const instance = input.registry.get(selection.instanceId);
    if (!instance?.discoverModelVariants) return;
    const option = instance.models.options.find((candidate) => candidate.id === selection.model);
    if (!option || option.variants?.length) return;
    const key = signature(selection);
    if (pending.has(key)) return;
    pending.add(key);
    void instance.discoverModelVariants(selection.model)
      .then((merged) => { if (merged) input.publish(); })
      .catch(() => {})
      .finally(() => pending.delete(key));
  };

  const watch = (key: string, selection: ModelSelection, initial: boolean) => {
    const next = signature(selection);
    if (initial || !seen.has(key)) {
      seen.set(key, next);
      return;
    }
    if (seen.get(key) === next) return;
    seen.set(key, next);
    discover(selection);
  };

  const scan = (bot: BotRecord, initial: boolean) => {
    const live = new Set<string>();
    const botKey = `${bot.id}\0bot`;
    live.add(botKey);
    watch(botKey, bot.modelSelection, initial);
    for (const task of bot.tasks ?? []) {
      const taskKey = `${bot.id}\0${task.threadId}`;
      live.add(taskKey);
      watch(taskKey, task.modelSelection ?? bot.modelSelection, initial);
    }
    for (const key of seen.keys()) {
      if (key.startsWith(`${bot.id}\0`) && !live.has(key)) seen.delete(key);
    }
  };

  for (const bot of input.store.bots) scan(bot, true);
  return input.store.onChange((change) => {
    if (change.type === "bot.deleted") {
      for (const key of seen.keys()) if (key.startsWith(`${change.botId}\0`)) seen.delete(key);
      return;
    }
    if (change.type !== "bot") return;
    const bot = input.store.bot(change.botId);
    if (bot) scan(bot, false);
  });
}
