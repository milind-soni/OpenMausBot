import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { injectedContextWindow } from "./drivers/local-inject.ts";

type CatalogModel = { limit?: { context?: unknown } };
export type CatalogProviders = Record<string, { models?: Record<string, CatalogModel> } | undefined>;

// A slash-prefixed Grok id uses that publisher's row (azure/grok-4.6 is Azure's 200k, not xAI's 500k). A missing row
// uses the bare Grok id. Other prefixed ids keep the family fallback, so their meter and compaction budgets do not change.
// A bare grok id uses xAI's row when xAI lists it; otherwise OpenCode and OpenCode Go only when both list the same window.
const isGrokSlug = (model: string): boolean => /(?:^|[/.])grok(?:[-.]|$)/.test(model);

const positiveContext = (model: CatalogModel | undefined): number | undefined => {
  const context = model?.limit?.context;
  return typeof context === "number" && Number.isFinite(context) && context > 0 ? context : undefined;
};

export function snapshotContextWindow(model: string, providers: CatalogProviders): number | undefined {
  const id = model.toLowerCase();
  const slash = id.indexOf("/");
  if (slash > 0) return isGrokSlug(id.slice(slash + 1)) ? positiveContext(providers[id.slice(0, slash)]?.models?.[id.slice(slash + 1)]) : undefined;
  if (!id.startsWith("grok")) return undefined;
  const xai = positiveContext(providers.xai?.models?.[id]);
  if (xai) return xai;
  const opencode = positiveContext(providers.opencode?.models?.[id]);
  const go = positiveContext(providers["opencode-go"]?.models?.[id]);
  return opencode !== undefined && go !== undefined && opencode === go ? opencode : undefined;
}

let providers: CatalogProviders | undefined;

function bundledProviders(): CatalogProviders {
  if (providers) return providers;
  providers = {};
  const here = dirname(fileURLToPath(import.meta.url));
  for (const path of [join(here, "model-catalog", "models-dev.snapshot.json"), join(here, "models-dev.snapshot.json")]) {
    if (!existsSync(path)) continue;
    try {
      providers = (JSON.parse(readFileSync(path, "utf8")) as { providers?: CatalogProviders }).providers ?? {};
    } catch {
      providers = {};
    }
    break;
  }
  return providers;
}

export function modelContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const local = injectedContextWindow(model);
  if (local) return local;
  const id = model.toLowerCase();
  const providers = bundledProviders();
  const slash = id.lastIndexOf("/");
  const slug = slash > 0 ? id.slice(slash + 1) : "";
  const grokId = slug && isGrokSlug(slug) ? slug : id;
  const catalog = snapshotContextWindow(id, providers) ?? (grokId === id ? undefined : snapshotContextWindow(grokId, providers));
  if (catalog) return catalog;
  // Opus 5.5, Sonnet 5.5 and Fable 5.2 are 1M without a `[1m]` suffix: only the exact slug, alone or after a slash or provider dot.
  if (/(?:^|[/.])claude-(?:(?:opus|sonnet)-5(?:-5|\.5)|fable-5(?:-2|\.2))$/.test(id)) return 1_000_000;
  if (/claude/.test(id) || /^(opus|sonnet|haiku|fable)\b/.test(id)) return /\[1m\]|-1m\b|1m-context/.test(id) ? 1_000_000 : 200_000;
  if (/^(gpt-5|o[34]\b|codex)/.test(id)) return 272_000;
  if (id.startsWith("gpt-4.1")) return 1_000_000;
  if (/gemini/.test(id)) return 1_000_000;
  if (grokId === "grok-4.7") return 500_000;
  if (grokId.startsWith("grok")) return 256_000;
  return undefined;
}
