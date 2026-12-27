import type { ModelPrice, PricedTurn, SellPrices } from "./prices.ts";
import { antigravityRateModel } from "./drivers/antigravity-models.ts";
import { codexTierOf } from "./drivers/codex-tier.ts";
import { deepseekRateModel } from "./drivers/deepseek-rate-model.ts";
import { currentPrices } from "./model-manifest/manifest.ts";
import { billableFor } from "./prices.ts";

export interface ListPrice extends ModelPrice {
  asOf: string;
  source: string;
  changes?: ReadonlyArray<ModelPrice & { from: string }>;
}

export function listPrices(): Readonly<Record<string, ListPrice>> {
  return currentPrices().prices;
}

export function listPriceFor(model: string, at: Date = new Date()): ModelPrice | null {
  const { prices, aliases } = currentPrices();
  const key = model.trim().toLowerCase();
  const entry = prices[aliases.get(key) ?? key];
  if (!entry) return null;
  const day = at.toISOString().slice(0, 10);
  const change = entry.changes?.filter((candidate) => candidate.from <= day).at(-1);
  const current = change ?? entry;
  return {
    inputPerMillion: current.inputPerMillion,
    outputPerMillion: current.outputPerMillion,
    ...(current.cachedInputPerMillion !== undefined ? { cachedInputPerMillion: current.cachedInputPerMillion } : {}),
  };
}

export type CostSource = "reported" | "estimated";

/** In US dollars, as every cost, cap and limit is, so a sell price counts here only in US dollars. A listed model costs its
 * list price, or the operator's price for it when that isn't higher: nobody charges less than they pay, so it is a
 * negotiated rate, or 0 on their own server. Any other model costs the operator's price for it, or their `default`. */
export function estimatePriceFor(turn: Pick<PricedTurn, "driverKind" | "model">, sell: SellPrices | null, at: Date = new Date()): ModelPrice | null {
  const operatorPrices = sell?.currency === "USD" ? sell.prices : null;
  // A Codex Fast row (`gpt-5.5+priority`) costs what its base model costs; the usage row keeps the full id.
  const model = turn.driverKind === "codex" ? codexTierOf(turn.model)?.model ?? turn.model
    : turn.driverKind === "antigravityAgent" ? antigravityRateModel(turn.model)
    : turn.driverKind === "deepseekAgent" ? deepseekRateModel(turn.model) : turn.model;
  const list = listPriceFor(model, at);
  const own = operatorPrices?.[`${turn.driverKind}/${turn.model}`] ?? operatorPrices?.[turn.model] ??
    operatorPrices?.[`${turn.driverKind}/${model}`] ?? operatorPrices?.[model];
  if (list && own && own.inputPerMillion <= list.inputPerMillion && own.outputPerMillion <= list.outputPerMillion) return own;
  return list ?? own ?? operatorPrices?.default ?? null;
}

export function ledgerCost(
  turn: PricedTurn & { costUsd: number | null | undefined },
  sell: SellPrices | null,
  at: Date = new Date(),
): { costUsd: number | null; costSource?: CostSource } {
  if (typeof turn.costUsd === "number" && Number.isFinite(turn.costUsd) && turn.costUsd >= 0) {
    return { costUsd: turn.costUsd, costSource: "reported" };
  }
  const unit = estimatePriceFor(turn, sell, at);
  if (!unit) return { costUsd: null };
  return { costUsd: billableFor(turn, { [turn.model]: unit }), costSource: "estimated" };
}
