// The operator's own sell prices, never a vendor rate card.
import { z } from "zod";

import { NO_CURRENCY } from "../shared/sell-prices.ts";

const rate = z.number().min(0).max(1_000_000);
const modelPriceSchema = z.object({
  inputPerMillion: rate,
  outputPerMillion: rate,
  cachedInputPerMillion: rate.optional(),
});
const currencyCode = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/);

/** `config.json` → `billing`: sell prices per million tokens by model id, `driver/model` or `default`. `currency` is
 * USD when absent; in another one they never stand in for a cost, which is in US dollars. */
export const sellPricesSchema = z.object({
  currency: currencyCode.optional(),
  prices: z.record(z.string().min(1).max(160), modelPriceSchema).optional(),
});

/** A currency that can't be read is not a missing one. */
export const storedSellPricesSchema = sellPricesSchema.extend({ currency: currencyCode.optional().catch(NO_CURRENCY) });

export type ModelPrice = z.output<typeof modelPriceSchema>;

/** Keyed by `driver/model`, by model id, or `default`. */
export type PriceList = Record<string, ModelPrice>;

export interface SellPrices {
  prices: PriceList;
  /** ISO 4217. */
  currency: string;
}

export interface PricedTurn {
  driverKind: string;
  model: string;
  input: number;
  output: number;
  cachedInput?: number;
}

export function priceFor(turn: Pick<PricedTurn, "driverKind" | "model">, prices: PriceList): ModelPrice | null {
  const driverKey = `${turn.driverKind}/${turn.model}`;
  const forDriver = Object.hasOwn(prices, driverKey) ? prices[driverKey] : undefined;
  const forModel = Object.hasOwn(prices, turn.model) ? prices[turn.model] : undefined;
  const fallback = Object.hasOwn(prices, "default") ? prices.default : undefined;
  return forDriver ?? forModel ?? fallback ?? null;
}

const clean = (value: number | undefined): number => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0);

export function billableFor(turn: PricedTurn, prices: PriceList): number | null {
  const price = priceFor(turn, prices);
  if (!price) return null;
  const input = clean(turn.input);
  const cached = Math.min(clean(turn.cachedInput), input);
  const fresh = input - cached;
  const cachedRate = price.cachedInputPerMillion ?? price.inputPerMillion;
  return (fresh * price.inputPerMillion + cached * cachedRate + clean(turn.output) * price.outputPerMillion) / 1_000_000;
}
