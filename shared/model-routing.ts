import catalog from "./model-routing.json" with { type: "json" };

export type TaskWorkTier = "light" | "balanced" | "deep";
export type TaskTierName = "free" | "daily" | "advanced";
export type TaskRouteReason = "free" | "free-limit" | "daily-limit" | "task-advanced" | "failure" | "capability" | "pin";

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

export interface TaskRoutingTiers {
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
