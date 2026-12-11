const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Codex uses last.totalTokens for active context, including recomputed estimates. Input includes cache; output includes reasoning. */
export function codexContextReading(last: { totalTokens?: unknown; inputTokens?: unknown; outputTokens?: unknown } | null | undefined): { contextTokens?: number } {
  const context = count(last?.totalTokens) ? last.totalTokens
    : count(last?.inputTokens) && count(last?.outputTokens) ? last.inputTokens + last.outputTokens : undefined;
  return count(context) ? { contextTokens: context } : {};
}
