import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { injectedContextWindow } from "./drivers/local-inject.ts";

// models.dev: xAI, OpenCode and OpenCode Go list one window for a Grok id.
// Azure's grok-4.6 beta is 200k, and AIHubMix's grok-4.5 is 1M.
const GROK_PUBLISHERS = ["xai", "opencode", "opencode-go"] as const;

let grokWindows: ReadonlyMap<string, number> | undefined;

function bundledSnapshotPath(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const path of [join(here, "model-catalog", "models-dev.snapshot.json"), join(here, "models-dev.snapshot.json")]) {
    if (existsSync(path)) return path;
  }
  return undefined;
}

function catalogGrokWindows(): ReadonlyMap<string, number> {
  if (grokWindows) return grokWindows;
  const found = new Map<string, number>();
  grokWindows = found;
  const path = bundledSnapshotPath();
  if (!path) return found;
  let providers: Record<string, { models?: Record<string, { limit?: { context?: unknown } }> }> | undefined;
  try {
    providers = (JSON.parse(readFileSync(path, "utf8")) as { providers?: typeof providers }).providers;
  } catch {
    return found;
  }
  if (!providers) return found;
  const votes = new Map<string, number[]>();
  for (const id of GROK_PUBLISHERS) {
    const models = providers[id]?.models;
    if (!models) continue;
    for (const [modelId, model] of Object.entries(models)) {
      const context = model.limit?.context;
      if (!modelId.startsWith("grok") || typeof context !== "number" || !Number.isFinite(context) || context <= 0) continue;
      const row = votes.get(modelId);
      if (row) row.push(context);
      else votes.set(modelId, [context]);
    }
  }
  for (const [modelId, contexts] of votes) {
    if (contexts.every((value) => value === contexts[0])) found.set(modelId, contexts[0]!);
  }
  return found;
}

function grokSlug(id: string): string | undefined {
  return id.match(/(?:^|[/.])(grok-[\w.+-]+)$/)?.[1];
}

export function modelContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const local = injectedContextWindow(model);
  if (local) return local;
  const id = model.toLowerCase();
  const listed = grokSlug(id);
  const catalog = listed ? catalogGrokWindows().get(listed) : undefined;
  if (catalog) return catalog;
  // Opus 5.5, Sonnet 5.5 and Fable 5.2 are 1M without a `[1m]` suffix: only the exact slug, alone or after a slash or provider dot.
  if (/(?:^|[/.])claude-(?:(?:opus|sonnet)-5(?:-5|\.5)|fable-5(?:-2|\.2))$/.test(id)) return 1_000_000;
  if (/claude/.test(id) || /^(opus|sonnet|haiku|fable)\b/.test(id)) return /\[1m\]|-1m\b|1m-context/.test(id) ? 1_000_000 : 200_000;
  if (/^(gpt-5|o[34]\b|codex)/.test(id)) return 272_000;
  if (id.startsWith("gpt-4.1")) return 1_000_000;
  if (/gemini/.test(id)) return 1_000_000;
  if (id === "grok-4.7") return 500_000;
  if (id.startsWith("grok")) return 256_000;
  return undefined;
}
