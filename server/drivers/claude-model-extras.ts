import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

import type { InstanceConfig, ModelCatalog } from "../contracts.ts";
import { bundledEngineCatalog } from "../model-manifest/bundled.ts";
import { CLAUDE_MODEL_ID } from "../model-manifest/schema.ts";

export { CLAUDE_MODEL_ID };
export { currentEngineCatalog, withCliVersionGate } from "../model-manifest/manifest.ts";
const OFFICIAL_CLAUDE_ID = /^claude-[a-z0-9.-]+$/;
const official = (id: string) => OFFICIAL_CLAUDE_ID.test(id.replace(/\[1m\]$/i, ""));

/** OMB_CLAUDE_AUTOCOMPACT: a token count, "auto" (the CLI's own window) or "off"; unset, 1M for native Opus 5.6, the "Claude Opus 5.5 (1M)" pick
 * (also as a gateway names it, after a slash or provider dot) and the bare "Claude Sonnet 5.5 (1M)" pick, else 200K. The CLI rejects a window outside 100k-1M as an argument error, so a configured value is clamped. */
export function autoCompactWindow(env: NodeJS.ProcessEnv, model?: string | null): string | null {
  const raw = (env.OMB_CLAUDE_AUTOCOMPACT ?? "").trim().toLowerCase();
  if (raw === "off") return null;
  if (raw === "auto") return "auto";
  const fallback = defaultCompactWindow(env, model), parsed = raw ? Number(raw) : fallback;
  if (!Number.isFinite(parsed) || parsed <= 0) return String(fallback);
  return String(Math.min(1_000_000, Math.max(100_000, Math.floor(parsed))));
}

export function isolatesClaudeAccount(configDir: unknown, endpoint: boolean, bedrock: boolean): boolean {
  return Boolean(typeof configDir === "string" && configDir.trim()) || endpoint || bedrock;
}

export function accountCompactWindow(instance: Pick<InstanceConfig, "environment" | "config"> | undefined, model?: string | null, parent: NodeJS.ProcessEnv = process.env) {
  const env = { ...parent, ...instance?.environment };
  const config = instance?.config as { configDir?: string; endpointModels?: string[]; bedrock?: boolean } | undefined;
  if (isolatesClaudeAccount(config?.configDir, Boolean(config?.endpointModels), config?.bedrock === true)) {
    env.ANTHROPIC_BASE_URL = instance?.environment?.ANTHROPIC_BASE_URL;
  }
  return autoCompactWindow(env, model);
}

const DEFAULT_AUTOCOMPACT_TOKENS = 200_000, ONE_M_PICK = /^claude-sonnet-5-5\[1m\]$|(?:^|[/.])claude-opus-5-5\[1m\]$/;
export function defaultCompactWindow(env: NodeJS.ProcessEnv, model?: string | null): number {
  const id = model?.toLowerCase() ?? "";
  const nativeOpus = id === "claude-opus-5-6" && !env.ANTHROPIC_BASE_URL;
  return nativeOpus || ONE_M_PICK.test(id) ? 1_000_000 : DEFAULT_AUTOCOMPACT_TOKENS;
}

function extrasFromUnknown(value: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") {
      return CLAUDE_MODEL_ID.test(item) ? [{ id: item, label: item }] : [];
    }
    if (!item || typeof item !== "object") return [];
    const row = item as { id?: unknown; model?: unknown; slug?: unknown; name?: unknown; displayName?: unknown; label?: unknown };
    const id = [row.id, row.model, row.slug].find((candidate): candidate is string => typeof candidate === "string");
    if (!id || !CLAUDE_MODEL_ID.test(id)) return [];
    const label = [row.name, row.displayName, row.label].find((candidate): candidate is string => typeof candidate === "string");
    return [{ id, label: label || id }];
  });
}

/** Picker ids Claude Code's settings.json and env add beside the static list. Only the picked model reaches a bot's CLI:
 * none of these env values are carried over. */
export function claudeModelExtras(settings: Record<string, unknown>, env: Record<string, string | undefined>): {
  extras: Array<{ id: string; label: string; custom: boolean }>;
  envModel: unknown;
} {
  const extras = [
    ...extrasFromUnknown(settings.availableModels).map((extra) => ({ ...extra, custom: true })),
    ...extrasFromUnknown(settings.customModels).map((extra) => ({ ...extra, custom: true })),
    ...extrasFromUnknown(settings.extraModels).map((extra) => ({ ...extra, custom: !official(extra.id) })),
  ];
  const nestedEnv = settings.env && typeof settings.env === "object" ? (settings.env as Record<string, unknown>) : {};
  const envModel = nestedEnv.ANTHROPIC_MODEL ?? env.ANTHROPIC_MODEL;
  if (typeof envModel === "string") extras.push(...extrasFromUnknown([envModel]).map((extra) => ({ ...extra, custom: true })));
  // Claude Code's own /model additions; official ids are already in the static list.
  const fromEnv = (name: string) => {
    const value = nestedEnv[name] ?? env[name];
    return typeof value === "string" ? value.trim() : "";
  };
  const customOption = fromEnv("ANTHROPIC_CUSTOM_MODEL_OPTION");
  if (customOption) {
    extras.push(...extrasFromUnknown([{ id: customOption, name: fromEnv("ANTHROPIC_CUSTOM_MODEL_OPTION_NAME") || undefined }])
      .map((extra) => ({ ...extra, custom: true })));
  }
  for (const tier of ["OPUS", "SONNET", "HAIKU"]) {
    const model = fromEnv(`ANTHROPIC_DEFAULT_${tier}_MODEL`);
    if (model && !official(model)) {
      extras.push(...extrasFromUnknown([model]).map((extra) => ({ ...extra, custom: true })));
    }
  }
  return { extras, envModel };
}

/** The bundled list, before any download: the picker reads `currentEngineCatalog("claude")`, which starts from this. */
export const STATIC_CLAUDE_MODELS: ModelCatalog = bundledEngineCatalog("claude");

/** The local read's list with the rows a list we keep holds that the local read does not: a failed account read drops
 * nothing, so the rows the account gave stay until a read answers again. */
export function withKnownRows(local: ModelCatalog, known: ModelCatalog): ModelCatalog {
  const localIds = new Set(local.options.map((option) => option.id));
  const kept = known.options.filter((option) => !localIds.has(option.id));
  if (!kept.length) return local;
  return { ...local, options: [...local.options, ...kept] };
}

/** Models the signed-in account can run (the SDK's ModelInfo rows), over the list the picker already has. An id the
 * list has, or a `resolvedModel` one of its options covers, is a duplicate; a new row joins as `custom` like the
 * settings extras. */
export function mergeClaudeAccountModels(
  catalog: ModelCatalog,
  rows: readonly Partial<ModelInfo>[],
): ModelCatalog {
  const seen = new Set(catalog.options.map((option) => option.id));
  const options = [...catalog.options];
  for (const row of rows) {
    const id = typeof row?.value === "string" ? row.value.trim() : "";
    const resolved = typeof row?.resolvedModel === "string" ? row.resolvedModel.trim() : "";
    if (!id || seen.has(id) || (resolved !== "" && seen.has(resolved))) continue;
    seen.add(id);
    if (resolved !== "") seen.add(resolved);
    const label = typeof row.displayName === "string" && row.displayName.trim() !== "" ? row.displayName.trim() : id;
    options.push({ id, label, custom: true });
  }
  return options.length === catalog.options.length ? catalog : { ...catalog, options };
}

/** An endpoint serves only its own models, each flagged `custom` so a `custom` instance's picker lists it,
 * with the context window its gateway reported when it reported one. */
export function endpointModelCatalog(models: string[] | undefined, windows?: Record<string, number>): ModelCatalog | null {
  return models ? {
    default: models[0],
    options: models.map((id) => ({ id, label: id, custom: true, ...(windows?.[id] ? { contextWindow: windows[id] } : {}) })),
  } : null;
}

/** The saved gateway windows as a config field, keeping only positive whole token counts for models the endpoint still serves. */
export function endpointContextWindowsField(value: unknown, models: unknown): { endpointContextWindows?: Record<string, number> } {
  if (!value || typeof value !== "object" || !Array.isArray(models)) return {};
  const windows = Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, number] => models.includes(entry[0]) && Number.isSafeInteger(entry[1]) && (entry[1] as number) > 0));
  return Object.keys(windows).length ? { endpointContextWindows: windows } : {};
}
