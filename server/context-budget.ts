import type { ModelCatalog } from "./contracts.ts";
import type { TaskRecord } from "./store.ts";
import { modelContextWindow } from "./model-context-window.ts";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
const positive = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

function knownContextWindow(model: string | undefined, catalog?: ModelCatalog): number | undefined {
  const declared = catalog?.options.find((option) => option.id === model)?.contextWindow;
  if (positive(declared)) return declared;
  const inferred = modelContextWindow(model);
  return positive(inferred) ? inferred : undefined;
}

export function contextWindowFor(model: string | undefined, catalog?: ModelCatalog, reported?: number): number {
  if (positive(reported)) return reported;
  return knownContextWindow(model, catalog) ?? DEFAULT_CONTEXT_WINDOW;
}

/** A quick turn's reading is tagged with the selection it came from, and uses that model's window. */
export function contextMeasuredForSelection(
  selection: { instanceId: string; model: string },
  measured: { tokens?: number; window?: number } | undefined,
  quickOwn?: { instanceId?: string; model: string },
  quickOwnCatalog?: ModelCatalog,
): { tokens?: number; window?: number; model?: string } {
  const model = quickOwn?.model ?? selection.model;
  const instanceId = quickOwn?.instanceId ?? selection.instanceId;
  const window = quickOwn ? knownContextWindow(model, quickOwnCatalog) : measured?.window ?? modelContextWindow(model);
  return { tokens: measured?.tokens, window, ...(positive(measured?.tokens) ? { model: `${instanceId}:${model}` } : {}) };
}

/** A "meter" reading (an ACP agent's own usage_update) is shown only; it never times OpenMausBot's compaction. */
export function compactionReading<T>(capabilities: { contextReading?: "meter" } | undefined, reading: T | undefined): T | undefined {
  return capabilities?.contextReading === "meter" ? undefined : reading;
}

/** The context a thread's last turn on this engine and model reported, the reading compaction times its folds by. */
export function lastContextReading(instance: { instanceId: string; adapter: { capabilities: { contextReading?: "meter" } } }, model: string | undefined, task: Pick<TaskRecord, "lastContextModel" | "rewound" | "usage">) {
  return compactionReading(instance.adapter.capabilities, task.lastContextModel === `${instance.instanceId}:${model}` && !task.rewound ? task.usage?.context : undefined);
}

/** Leave headroom even for a small local model: an 8k floor would make compaction unreachable on an 8k window. */
export function compactBudget(window: number, compactAt?: number, nativeCompactAt?: number): number {
  if (!positive(window)) throw new Error("invalid model context window");
  const configured = positive(compactAt) ? (compactAt < 1 ? window * compactAt : compactAt) : window * 0.8;
  return Math.max(1, Math.floor(Math.min(configured, window * 0.9, positive(nativeCompactAt) ? nativeCompactAt * 0.9 : Infinity)));
}

export function shouldCompact(input: { contextTokens?: number; estimatedBytes: number; budget: number; floor?: number; window: number; nativeCompactAt?: number }): boolean {
  // Summed input across tool rounds is NOT a context-window measurement.
  const size = positive(input.contextTokens) ? input.contextTokens : Math.ceil(input.estimatedBytes / 4);
  // Regrowth avoids refolding an irreducible prompt but never passes a known provider-native compaction boundary.
  const ceiling = compactBudget(input.window, input.window, input.nativeCompactAt);
  const threshold = Math.min(ceiling, positive(input.floor) ? Math.max(input.budget, input.floor * 1.25) : input.budget);
  return size >= threshold;
}
