import { factsFor, TASK_TIER_ORDER, type ModelRouteFacts, type TaskRouteReason, type TaskTierName, type TaskWorkTier } from "../shared/model-routing.ts";
import type { EffortLevel, ModelSelection } from "../shared/wire.ts";
import { TurnUsageLimitRefusedError, type ModelCatalog } from "./contracts.ts";
import { USAGE_LIMIT } from "./drivers/retry.ts";
import { classifyTurn, type TurnSignals } from "./turn-route.ts";

export const TASK_ROUTE_MIN_PROBABILITY = 0.6;
const LONG_SHARE = 0.6;
const DEEP_ASK = /\b(debug|research|security|migrat|architect|prove|audit|root.?cause|refactor)\b/i;
const LIMIT_TEXT = /(?:http\s*429|\b429\b\s*(?:too many requests|rate.?limit)|rate.?limit\s*(?:exceeded|reached)|quota\s*(?:exceeded|exhausted)|resource.?exhausted|too many requests)/i;

export interface TierSlot {
  name: TaskTierName;
  selection: ModelSelection;
  facts: ModelRouteFacts;
  limited: boolean;
}

export interface ChooseTierInput {
  pinned?: ModelSelection;
  tiers: Partial<Record<TaskTierName, TierSlot>>;
  needsVision: boolean;
  needsTools: boolean;
  contextTokens?: number;
  needsAdvanced: boolean;
  failed: boolean;
}

export interface ChooseTierResult {
  name: TaskTierName | "pin";
  selection: ModelSelection;
  reason: TaskRouteReason;
  facts?: ModelRouteFacts;
}

export function heuristicWork(signals: TurnSignals, previousFailed = false): TaskWorkTier {
  if (previousFailed) return "deep";
  if (signals.attachments > 0) return signals.text.length > 280 ? "deep" : "balanced";
  if (classifyTurn(signals) === "simple") return "light";
  if (DEEP_ASK.test(signals.text) || signals.text.length > 800) return "deep";
  return "balanced";
}

export function slotFacts(catalog: ModelCatalog | undefined, selection: ModelSelection, images = false): ModelRouteFacts {
  const option = catalog?.options.find((candidate) => candidate.id === selection.model);
  const facts = factsFor(option ?? { id: selection.model, label: selection.model });
  if (images && option?.imageInput === false) facts.vision = false;
  return facts;
}

function capable(slot: TierSlot, input: ChooseTierInput): boolean {
  if (input.needsVision && !slot.facts.vision) return false;
  if (input.needsTools && !slot.facts.tools) return false;
  if (slot.facts.contextWindow && (input.contextTokens ?? 0) > slot.facts.contextWindow * LONG_SHARE) return false;
  return true;
}

function firstOpen(input: ChooseTierInput, names: readonly TaskTierName[], allowLimited: boolean): TierSlot | undefined {
  for (const name of names) {
    const slot = input.tiers[name];
    if (!slot) continue;
    if (!allowLimited && slot.limited) continue;
    if (!capable(slot, input)) continue;
    return slot;
  }
  return undefined;
}

function skipped(slot: TierSlot | undefined, input: ChooseTierInput): "missing" | "limited" | "capability" | "open" {
  if (!slot) return "missing";
  if (slot.limited) return "limited";
  if (!capable(slot, input)) return "capability";
  return "open";
}

function reasonForStart(start: TierSlot, input: ChooseTierInput): TaskRouteReason {
  if (start.name === "free") return "free";
  const free = skipped(input.tiers.free, input);
  if (start.name === "daily") {
    if (free === "capability") return "capability";
    return "free-limit";
  }
  const daily = skipped(input.tiers.daily, input);
  if (daily === "limited" && (free === "missing" || free === "limited" || free === "capability")) return "daily-limit";
  if (free === "limited" && daily === "missing") return "free-limit";
  return "capability";
}

/** Pure tier choice: pin wins, empty tiers are skipped, a limited free tier yields to daily, and a hard or failed
 * turn or a capability gap moves to the first later tier that can do the work. After a limit resets, free is open again. */
export function chooseTaskTier(input: ChooseTierInput): ChooseTierResult | undefined {
  if (input.pinned) return { name: "pin", selection: input.pinned, reason: "pin" };
  const escalate = input.needsAdvanced || input.failed;
  if (escalate) {
    const advanced = firstOpen(input, ["advanced", "daily", "free"], false) ?? firstOpen(input, ["advanced", "daily", "free"], true);
    if (!advanced) return undefined;
    const reason: TaskRouteReason = input.failed ? "failure" : "task-advanced";
    return { name: advanced.name, selection: advanced.selection, reason, facts: advanced.facts };
  }
  const start = firstOpen(input, TASK_TIER_ORDER, false);
  if (start) return { name: start.name, selection: start.selection, reason: reasonForStart(start, input), facts: start.facts };
  const held = firstOpen(input, TASK_TIER_ORDER, true);
  if (!held) return undefined;
  const reason: TaskRouteReason = held.name === "daily" ? "free-limit" : held.name === "advanced" ? "daily-limit" : "capability";
  return { name: held.name, selection: held.selection, reason, facts: held.facts };
}

export function effortForWork(work: TaskWorkTier, levels: readonly EffortLevel[] | undefined, fixed?: EffortLevel): EffortLevel | undefined {
  if (fixed) return fixed;
  if (!levels?.length) return undefined;
  const want: EffortLevel = work === "light" ? "low" : work === "deep" ? "high" : "medium";
  if (levels.includes(want)) return want;
  if (work === "light") return levels.find((level) => level === "none" || level === "low") ?? levels[0];
  if (work === "deep") return [...levels].reverse().find((level) => level === "high" || level === "max" || level === "xhigh") ?? levels.at(-1);
  return levels.includes("medium") ? "medium" : levels[Math.floor(levels.length / 2)];
}

export function isLimitFailure(error: unknown): boolean {
  if (error instanceof TurnUsageLimitRefusedError) return true;
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown; statusCode?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode;
  if (status === 429) return true;
  const message = error instanceof Error ? error.message : "";
  return LIMIT_TEXT.test(message) || USAGE_LIMIT.test(message);
}
