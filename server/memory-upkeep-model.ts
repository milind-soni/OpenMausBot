import type { UpkeepEngine } from "./memory-upkeep.ts";
import type { SideJobTextOptions } from "./side-jobs.ts";

export const MODEL_TIMEOUT_MS = 60_000;

export async function askModel(engine: UpkeepEngine, prompt: string, timeoutMs = MODEL_TIMEOUT_MS, onMemoryModel?: SideJobTextOptions["onMemoryModel"]): Promise<string | null> {
  if (!engine.generateText) return null;
  const expiry = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new DOMException("The background model call timed out.", "TimeoutError");
      expiry.abort(error);
      const selection = engine.memoryModel;
      if (selection?.model) onMemoryModel?.({ instanceId: selection.instanceId, model: selection.model, state: "failed", reason: "timeout" });
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    const answer = await Promise.race([engine.generateText(prompt, { signal: expiry.signal, timeoutMs, ...(onMemoryModel ? { onMemoryModel } : {}) }), expired]);
    return typeof answer === "string" ? answer : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
