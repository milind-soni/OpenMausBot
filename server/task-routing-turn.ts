import type { TaskRouteReceipt, TaskRoutingTiers, TaskTierName } from "../shared/model-routing.ts";
import { offeredEffortLevels } from "../shared/wire.ts";
import type { AppConfig } from "./config.ts";
import type { ModelSelection, ProviderInstance } from "./contracts.ts";
import type { Decider } from "./decider/index.ts";
import { priorTurnUsedTools, turnEffortMessage } from "./decider/turn-effort.ts";
import { decideTurnModel, turnModelReady } from "./decider/turn-model.ts";
import type { Message } from "./store.ts";
import { chooseTaskTier, effortForWork, heuristicWork, slotFacts, type TierSlot } from "./task-routing.ts";
import { taskModelLimited } from "./task-routing-limits.ts";
import type { RouteResult } from "./turn-route.ts";

export interface TaskRouteTurn {
  route: RouteResult;
  selection?: ModelSelection;
  taskRoute?: TaskRouteReceipt;
  stepEscalate?: string;
}

function previousFailed(path: readonly Pick<Message, "role" | "kind" | "turnSucceeded" | "turnTerminal">[]): boolean {
  const reply = path.findLast((line) => line.role === "bot" && line.kind === "text" && line.turnTerminal);
  return reply?.turnSucceeded === false;
}

export async function resolveTaskRoutedTurn(input: {
  enabled: boolean;
  pinned: boolean;
  imageRoute: boolean;
  fallback: ModelSelection;
  route: RouteResult;
  tiers?: TaskRoutingTiers;
  engines: (instanceId: string) => Pick<ProviderInstance, "models" | "adapter" | "driverKind" | "enabled"> | undefined;
  text: string;
  images: number;
  videos?: number;
  contextTokens?: number;
  path: readonly Pick<Message, "id" | "role" | "kind" | "turnSucceeded" | "turnTerminal">[];
  messageId: string;
  config: AppConfig;
  decider: Pick<Decider, "choose">;
  limited?: (selection: ModelSelection) => boolean;
  signal?: AbortSignal;
}): Promise<TaskRouteTurn> {
  const keep: TaskRouteTurn = { route: input.route };
  if (!input.enabled || input.pinned || input.imageRoute) return keep;
  const tiers: Partial<Record<TaskTierName, TierSlot>> = {};
  for (const name of ["free", "daily", "advanced"] as const) {
    const selection = input.tiers?.[name];
    if (!selection) continue;
    const engine = input.engines(selection.instanceId);
    if (!engine || engine.enabled === false) continue;
    tiers[name] = {
      name, selection,
      facts: slotFacts(engine.models, selection, input.images > 0),
      limited: input.limited?.(selection) ?? taskModelLimited(selection),
    };
  }
  if (!tiers.free && !tiers.daily && !tiers.advanced) return keep;
  const signals = { ...turnEffortMessage(input.text), priorTurnUsedTools: priorTurnUsedTools(input.path, input.messageId) };
  signals.attachments = input.images + (input.videos ?? 0);
  const failed = previousFailed(input.path);
  let work = heuristicWork(signals, failed);
  let probability: number | undefined;
  if (turnModelReady(input.config)) {
    const decided = await decideTurnModel(input.decider, signals, input.signal);
    if (!decided) {
      const fallback = tiers.free ?? tiers.daily ?? tiers.advanced;
      if (!fallback) return keep;
      return {
        route: { tier: null, model: fallback.selection.model, effort: fallback.selection.effort, variant: fallback.selection.variant },
        selection: fallback.selection,
        taskRoute: { model: fallback.facts.label, tier: fallback.name, reason: fallback.name === "free" ? "free" : "capability" },
      };
    }
    work = decided.tier;
    probability = decided.probability;
  }
  const pick = chooseTaskTier({
    tiers, needsVision: input.images > 0, needsTools: work !== "light" || signals.priorTurnUsedTools,
    contextTokens: input.contextTokens, needsAdvanced: work === "deep" || (input.contextTokens ?? 0) > 120_000, failed,
  });
  if (!pick) return keep;
  const engine = input.engines(pick.selection.instanceId);
  const levels = engine ? offeredEffortLevels(engine, pick.selection.model) : undefined;
  const effort = effortForWork(failed || work === "deep" ? "deep" : work, levels, pick.selection.effort ?? input.fallback.effort);
  const advanced = tiers.advanced;
  const stepEscalate = engine?.adapter.capabilities.sessionModelSwitch === "in-session" && advanced && advanced.selection.instanceId === pick.selection.instanceId && advanced.selection.model !== pick.selection.model
    ? advanced.selection.model : undefined;
  return {
    route: { tier: work === "light" ? "simple" : "complex", model: pick.selection.model, effort, variant: pick.selection.variant, quickModel: undefined },
    selection: { ...pick.selection, ...(effort ? { effort } : {}) },
    taskRoute: { model: pick.facts?.label ?? pick.selection.model, tier: pick.name === "pin" ? "pin" : pick.name, reason: pick.reason, ...(effort ? { effort } : {}), ...(probability !== undefined ? { probability } : {}) },
    stepEscalate,
  };
}
