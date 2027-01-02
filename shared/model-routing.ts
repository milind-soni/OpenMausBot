import catalog from "./model-routing.json" with { type: "json" };

export type TaskWorkTier = "light" | "balanced" | "deep";
export type TaskTierName = "free" | "daily" | "advanced";
export type TaskRouteReason = "free" | "free-limit" | "daily-limit" | "task-advanced" | "failure" | "capability" | "pin" | "manual";

export interface ModelRouteFacts {
  id: string;
  label: string;
  vision: boolean;
  tools: boolean;
  contextWindow?: number;
}

export interface TaskRouteReceipt {
  model: string;
  tier?: TaskTierName | "pin";
  effort?: import("./wire.ts").EffortLevel;
  reason: TaskRouteReason;
  probability?: number;
}

/** A bot tier: a model is custom, `false` skips the tier, absent follows the app default.
 * An ordered list of models can take this same slot later. */
export type TaskRoutingTier = import("./wire.ts").ModelSelection | false;

export interface TaskRoutingTiers {
  free?: TaskRoutingTier | null;
  daily?: TaskRoutingTier | null;
  advanced?: TaskRoutingTier | null;
}

export interface TaskRoutingModels {
  free?: import("./wire.ts").ModelSelection;
  daily?: import("./wire.ts").ModelSelection;
  advanced?: import("./wire.ts").ModelSelection;
}

/** App-wide Auto defaults. A bot follows each field until it sets its own. */
export interface TaskRoutingDefaults {
  enabled?: boolean;
  free?: import("./wire.ts").ModelSelection;
  daily?: import("./wire.ts").ModelSelection;
  advanced?: import("./wire.ts").ModelSelection;
}

interface CatalogModel {
  vision: boolean;
  tools: boolean;
  contextWindow?: number;
}

const MODELS = catalog.models as Record<string, CatalogModel & { tier?: string; reasoning?: number; coding?: number; inputPerMillion?: number; outputPerMillion?: number }>;
const ALIASES = catalog.aliases as Record<string, string>;

export function routeKey(model: string): string {
  const key = model.trim().toLowerCase();
  return ALIASES[key] ?? key;
}

export function factsFor(
  option: { id: string; label: string; contextWindow?: number; imageInput?: false; local?: Pick<import("./local-model.ts").LocalModelFacts, "vision" | "tools"> },
): ModelRouteFacts {
  const known = MODELS[routeKey(option.id)] ?? MODELS[option.id];
  return {
    id: option.id,
    label: option.label,
    vision: option.imageInput !== false && option.local?.vision !== false && (known?.vision ?? true),
    tools: option.local?.tools !== false && (known?.tools ?? true),
    contextWindow: option.contextWindow ?? known?.contextWindow,
  };
}

export const TASK_TIER_ORDER: readonly TaskTierName[] = ["free", "daily", "advanced"];

const tierSelection = (value: import("./wire.ts").ModelSelection | null | undefined) =>
  value && value.instanceId && value.model ? value : undefined;

const customTier = (value: TaskRoutingTier | null | undefined) => {
  if (value == null || value === false) return undefined;
  return tierSelection(value);
};

/** Custom keeps that model, off skips the tier, follow uses the app default or empty. Auto is the bot's boolean when set, else the app default. */
export function resolveTaskRouting(
  bot: { taskRouting?: boolean | null; taskRoutingTiers?: { [K in TaskTierName]?: TaskRoutingTier | null } },
  defaults?: TaskRoutingDefaults | null,
): { enabled: boolean; tiers: TaskRoutingModels } {
  const enabled = typeof bot.taskRouting === "boolean" ? bot.taskRouting : defaults?.enabled === true;
  const tiers: TaskRoutingModels = {};
  for (const name of TASK_TIER_ORDER) {
    const own = bot.taskRoutingTiers?.[name];
    if (own === false) continue;
    const selection = customTier(own) ?? (own == null ? tierSelection(defaults?.[name]) : undefined);
    if (selection) tiers[name] = selection;
  }
  return { enabled, tiers };
}

export function migrateTaskRoutingTiers(bot: {
  taskRouting?: boolean;
  taskRoutingTiers?: TaskRoutingTiers;
}): boolean {
  let changed = false;
  if (bot.taskRouting !== true && bot.taskRouting !== false) {
    bot.taskRouting = false;
    changed = true;
  }
  if (bot.taskRouting === true) {
    bot.taskRoutingTiers ??= {};
    for (const name of TASK_TIER_ORDER) {
      if (bot.taskRoutingTiers[name] === undefined) {
        bot.taskRoutingTiers[name] = false;
        changed = true;
      }
    }
  }
  return changed;
}

export function sameTaskRoutingTier(raw: unknown, stored: TaskRoutingTier | null | undefined): boolean {
  if (!stored || !raw || typeof raw !== "object") return false;
  const value = raw as Partial<import("./wire.ts").ModelSelection>;
  return value.instanceId === stored.instanceId && value.model === stored.model
    && value.effort === stored.effort && value.variant === stored.variant;
}

export function mergeTaskRoutingTierPatch(
  current: TaskRoutingTiers | undefined,
  patch: { [K in TaskTierName]?: TaskRoutingTier | null },
): TaskRoutingTiers | undefined {
  const tiers: TaskRoutingTiers = { ...current };
  for (const name of TASK_TIER_ORDER) {
    if (!Object.hasOwn(patch, name)) continue;
    const raw = patch[name];
    if (raw == null) delete tiers[name];
    else tiers[name] = raw;
  }
  return Object.keys(tiers).length ? tiers : undefined;
}

export function checkedTaskRoutingTierPatch(
  requested: { [K in TaskTierName]?: unknown },
  checked: TaskRoutingTiers | undefined,
): { [K in TaskTierName]?: TaskRoutingTier | null } {
  const patch: { [K in TaskTierName]?: TaskRoutingTier | null } = {};
  for (const name of TASK_TIER_ORDER) {
    if (!Object.hasOwn(requested, name)) continue;
    const raw = requested[name];
    if (raw == null) patch[name] = null;
    else if (raw === false) patch[name] = false;
    else {
      const selection = checked?.[name];
      if (selection && typeof selection === "object") patch[name] = selection;
    }
  }
  return patch;
}

export function taskRoutingTurnUnchanged(
  started: { modelSelection: import("./wire.ts").ModelSelection },
  current: { modelSelection: import("./wire.ts").ModelSelection; taskRouting?: boolean | null; taskRoutingTiers?: TaskRoutingTiers },
  routing: { enabled: boolean; tiers: TaskRoutingModels },
  defaults?: TaskRoutingDefaults | null,
): boolean {
  return JSON.stringify(started.modelSelection) === JSON.stringify(current.modelSelection)
    && JSON.stringify(resolveTaskRouting(current, defaults)) === JSON.stringify(routing);
}
