import type { ModelSelection } from "../shared/wire.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import type { BotRecord, Store } from "./store.ts";

const signature = (selection: ModelSelection) => `${selection.instanceId}\0${selection.model}`;
const RETRY_DELAYS_MS = [5_000, 30_000] as const;

/** Starts the one-model variant read after a person picks a model whose catalog entry has none yet. The read is
 * deliberately outside the saving request; when it confirms choices, `publish` makes connected clients reload instances. */
export function watchSelectedModelVariants(input: {
  store: Store;
  registry: Pick<ProviderRegistry, "get">;
  publish(): void;
  retryDelaysMs?: readonly number[];
}): () => void {
  const seen = new Map<string, string>();
  const selections = new Map<string, ModelSelection>();
  const pending = new Set<string>();
  const failures = new Map<string, number>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const retryDelays = input.retryDelaysMs ?? RETRY_DELAYS_MS;
  let stopped = false;

  const activeSignatures = () => new Set(seen.values());
  const clearRetry = (key: string) => {
    const timer = retryTimers.get(key);
    if (timer) clearTimeout(timer);
    retryTimers.delete(key);
  };
  const pruneInactive = () => {
    const active = activeSignatures();
    for (const key of selections.keys()) {
      if (!active.has(key)) {
        selections.delete(key);
        failures.delete(key);
        clearRetry(key);
      }
    }
  };

  const discover = (selection: ModelSelection, resumed = false) => {
    const key = signature(selection);
    if (stopped || pending.has(key)) return;
    // A scan that finds the same selection again is a local re-check, not a new lease on network attempts:
    // once the bounded retries are spent, only a selection change or a timer already armed may fire again.
    if (!resumed && (failures.get(key) ?? 0) >= retryDelays.length) return;
    const instance = input.registry.get(selection.instanceId);
    if (!instance?.discoverModelVariants) return;
    const option = instance.models.options.find((candidate) => candidate.id === selection.model);
    if (!option) {
      // Not advertised yet: a later catalog read may add it. Staying silent keeps the selection deferred
      // instead of forgetting it, and the next scan that still finds it selected looks again.
      return;
    }
    if (option.variants !== undefined) {
      failures.delete(key);
      clearRetry(key);
      return;
    }
    pending.add(key);
    void instance.discoverModelVariants(selection.model)
      .then((merged) => {
        if (stopped || input.registry.get(selection.instanceId) !== instance) return;
        if (merged) {
          failures.delete(key);
          clearRetry(key);
          input.publish();
        } else retry(selection);
      })
      .catch(() => retry(selection))
      .finally(() => pending.delete(key));
  };

  const retry = (selection: ModelSelection) => {
    const key = signature(selection);
    if (stopped || retryTimers.has(key)) return;
    const failed = failures.get(key) ?? 0;
    if (failed >= retryDelays.length) return;
    failures.set(key, failed + 1);
    const timer = setTimeout(() => {
      retryTimers.delete(key);
      const current = selections.get(key);
      if (!stopped && activeSignatures().has(key) && current) discover(current, true);
    }, retryDelays[failed]);
    timer.unref?.();
    retryTimers.set(key, timer);
  };

  const watch = (key: string, selection: ModelSelection, initial: boolean) => {
    const next = signature(selection);
    selections.set(next, selection);
    if (initial) {
      seen.set(key, next);
      // A selection already there before this process started never crosses the change check below, so without
      // this it would keep its missing variants until someone switched away and back. The discovery itself stays
      // targeted and cheap: it fires only for a model the catalog advertises with no variants yet, one at a time,
      // never a catalog-wide scan, and a temporary failure follows the same bounded retry as any other.
      discover(selection);
      return;
    }
    if (seen.get(key) === next) {
      // Unchanged since the last scan, but its catalog entry may have appeared or filled in since:
      // the re-check is a local lookup unless the model is advertised with no variants yet.
      discover(selection);
      return;
    }
    seen.set(key, next);
    failures.delete(next);
    clearRetry(next);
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
    pruneInactive();
  };

  for (const bot of input.store.bots) scan(bot, true);
  const unsubscribe = input.store.onChange((change) => {
    if (change.type === "bot.deleted") {
      for (const key of seen.keys()) if (key.startsWith(`${change.botId}\0`)) seen.delete(key);
      pruneInactive();
      return;
    }
    if (change.type !== "bot") return;
    const bot = input.store.bot(change.botId);
    if (bot) scan(bot, false);
  });
  return () => {
    stopped = true;
    unsubscribe();
    for (const key of retryTimers.keys()) clearRetry(key);
  };
}
