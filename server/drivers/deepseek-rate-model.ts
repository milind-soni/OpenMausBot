/** A dsh picker id names the provider before the first slash and may carry an Ollama tag after the model. */
export function deepseekRateModel(pickerId: string): string {
  return pickerId.slice(pickerId.indexOf("/") + 1).replace(/:[^/:]+$/, "");
}
