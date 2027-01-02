import { sameModelSelection } from "../shared/thread-model.ts";
import { engineSessionOutdated } from "./fresh-start.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import type { BotRecord, Store } from "./store.ts";

const CONTEXT_BREAKDOWN_WAIT_MS = 5_000;

export async function threadContextBreakdown(
  store: Pick<Store, "activePath" | "taskByThread" | "projectBotForTask">,
  registry: Pick<ProviderRegistry, "get">,
  { id, threadId, modelSelection }: BotRecord,
) {
  const stale = () => engineSessionOutdated(store, id, threadId)
    || !sameModelSelection(modelSelection, store.projectBotForTask(id, threadId)?.modelSelection);
  if (stale()) return null;
  const breakdown = await registry.get(modelSelection.instanceId)?.adapter.contextBreakdown?.(threadId, {
    model: modelSelection.model,
    signal: AbortSignal.timeout(CONTEXT_BREAKDOWN_WAIT_MS),
  });
  return stale() ? null : breakdown ?? null;
}
