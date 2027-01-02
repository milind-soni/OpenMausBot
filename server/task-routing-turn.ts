import type { TaskRouteReceipt, TaskRoutingModels, TaskTierName } from "../shared/model-routing.ts";
import { offeredEffortLevels } from "../shared/wire.ts";
import { recoveryCapabilityError } from "./automatic-recovery.ts";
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
  const reply = path.findLast((line) => line.role === "bot" && (line.turnTerminal || line.turnSucceeded !== undefined));
  return reply?.turnSucceeded === false;
}

export async function resolveTaskRoutedTurn(input: {
  enabled: boolean;
  pinned: boolean;
  imageRoute: boolean;
  fallback: ModelSelection;
  route: RouteResult;
  tiers?: TaskRoutingModels;
  engines: (instanceId: string) => ProviderInstance | undefined;
  text: string;
  images: number;
  videos?: number;
  contextTokens?: number;
  path: readonly Pick<Message, "id" | "role" | "kind" | "turnSucceeded" | "turnTerminal">[];
  messageId: string;
  config: AppConfig;
  decider: Pick<Decider, "choose">;
  attempted?: readonly Pick<ModelSelection, "instanceId" | "model">[];
  eligible?: (selection: ModelSelection, engine: ProviderInstance) => boolean;
  limited?: (selection: ModelSelection) => boolean;
  signal?: AbortSignal;
  /** The person asked to run this request again on the advanced tier. It holds for this turn only. */
  manual?: boolean;
}): Promise<TaskRouteTurn> {
  // A recovery after a failed attempt carries the same flag, and may use any other tier.
  const manual = Boolean(input.manual) && !input.attempted?.length;
  const noAdvanced = () => Object.assign(new Error("The advanced model can't run this request. Check this bot's advanced model, or send it again without the retry."), { status: 409 });
  const keep: TaskRouteTurn = { route: input.route };
  if (manual && (!input.enabled || input.pinned || input.imageRoute || !input.tiers?.advanced)) throw noAdvanced();
  if (!input.enabled || input.pinned || input.imageRoute) return keep;
  if (!input.tiers?.free && !input.tiers?.daily && !input.tiers?.advanced) return keep;
  const signals = { ...turnEffortMessage(input.text), priorTurnUsedTools: priorTurnUsedTools(input.path, input.messageId) };
  signals.attachments = Math.max(signals.attachments, input.images + (input.videos ?? 0));
  const failed = previousFailed(input.path);
  let work = input.manual ? "deep" : heuristicWork(signals, failed);
  let probability: number | undefined;
  if (!input.manual && turnModelReady(input.config)) {
    const decided = await decideTurnModel(input.decider, signals, input.signal);
    if (decided) {
      work = decided.tier;
      probability = decided.probability;
    }
  }
  const primary = input.engines(input.fallback.instanceId);
  const tiers: Partial<Record<TaskTierName, TierSlot>> = {};
  for (const name of ["free", "daily", "advanced"] as const) {
    const selection = input.tiers[name];
    if (!selection) continue;
    const engine = input.engines(selection.instanceId);
    if (!engine || engine.enabled === false || input.eligible?.(selection, engine) === false) continue;
    if (selection.instanceId !== input.fallback.instanceId && (!primary || recoveryCapabilityError(
      { driverKind: primary.driverKind, capabilities: primary.adapter.capabilities },
      { driverKind: engine.driverKind, capabilities: engine.adapter.capabilities },
    ))) continue;
    if (input.attempted?.some(tried => tried.instanceId === selection.instanceId && tried.model === selection.model)) continue;
    tiers[name] = {
      name, selection,
      facts: slotFacts(engine.models, selection, input.images > 0),
      limited: taskModelLimited(selection) || Boolean(input.limited?.(selection)),
    };
  }
  const requirements = {
    tiers, needsVision: input.images > 0, needsTools: work !== "light" || signals.priorTurnUsedTools || failed,
    contextTokens: input.contextTokens, needsAdvanced: work === "deep" || (input.contextTokens ?? 0) > 120_000, failed,
  };
  const pick = chooseTaskTier(requirements);
  if (manual && pick?.name !== "advanced") throw noAdvanced();
  if (!pick) {
    if (input.attempted?.length || taskModelLimited(input.fallback) || input.limited?.(input.fallback)) {
      throw Object.assign(new Error("No task routing model is available. Try again later or choose another model."), { status: 409 });
    }
    return keep;
  }
  const engine = input.engines(pick.selection.instanceId);
  const levels = engine ? offeredEffortLevels(engine, pick.selection.model) : undefined;
  const sameModel = pick.selection.instanceId === input.fallback.instanceId && pick.selection.model === input.fallback.model;
  const effort = effortForWork(failed || work === "deep" ? "deep" : work, levels, pick.selection.effort ?? (sameModel ? input.fallback.effort : undefined));
  const advanced = chooseTaskTier({ ...requirements, needsTools: true, needsAdvanced: true });
  const stepEscalate = engine?.adapter.capabilities.sessionModelSwitch === "in-session" && advanced?.name === "advanced" && advanced.selection.instanceId === pick.selection.instanceId && advanced.selection.model !== pick.selection.model
    ? advanced.selection.model : undefined;
  return {
    route: { tier: work === "light" ? "simple" : "complex", model: pick.selection.model, effort, variant: pick.selection.variant, quickModel: undefined },
    selection: { ...pick.selection, ...(effort ? { effort } : {}) },
    taskRoute: { model: pick.facts?.label ?? pick.selection.model, tier: pick.name === "pin" ? "pin" : pick.name, reason: manual ? "manual" : pick.reason, ...(effort ? { effort } : {}), ...(probability !== undefined ? { probability } : {}) },
    stepEscalate,
  };
}
