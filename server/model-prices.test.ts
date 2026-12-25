import { describe, expect, it } from "vitest";
import { estimatePriceFor, ledgerCost, listPriceFor, listPrices } from "./model-prices.ts";
import type { PriceList, SellPrices } from "./prices.ts";

const dollars = (prices: PriceList): SellPrices => ({ prices, currency: "USD" });

const OFFICIAL = [
  "https://developers.openai.com/",
  "https://platform.claude.com/",
  "https://docs.x.ai/",
  "https://ai.google.dev/",
  "https://cursor.com/",
  "https://platform.minimax.io/",
  "https://api-docs.deepseek.com/",
  "https://openrouter.ai/",
];

describe("built-in list prices", () => {
  it("names an official source and the day it was read for every entry, with sane numbers", () => {
    expect(Object.keys(listPrices()).length).toBeGreaterThan(20);
    for (const [model, entry] of Object.entries(listPrices())) {
      expect(model, "keys are lower-case").toBe(model.toLowerCase());
      expect(entry.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(OFFICIAL.some((prefix) => entry.source.startsWith(prefix)), `${model}: ${entry.source}`).toBe(true);
      for (const period of [entry, ...(entry.changes ?? [])]) {
        expect(period.inputPerMillion).toBeGreaterThan(0);
        expect(period.outputPerMillion).toBeGreaterThan(0);
        expect(period.cachedInputPerMillion ?? 0).toBeLessThanOrEqual(period.inputPerMillion);
      }
    }
  });

  it("looks models up case-insensitively, through catalog aliases, and follows announced price changes", () => {
    expect(listPriceFor("MiniMax-M3")).toEqual({ inputPerMillion: 0.3, cachedInputPerMillion: 0.06, outputPerMillion: 1.2 });
    expect(listPriceFor("gpt-5.5")).toEqual({ inputPerMillion: 5, cachedInputPerMillion: 0.5, outputPerMillion: 30 });
    for (const fable of ["claude-fable-5-2", "anthropic/claude-fable-5.2"]) {
      expect(listPriceFor(fable), fable).toEqual({ inputPerMillion: 8, cachedInputPerMillion: 0.2, outputPerMillion: 40 });
    }
    expect(listPriceFor("gemini-3.8-flash-high", new Date("2026-12-31T23:00:00Z"))?.inputPerMillion).toBe(0.75);
    expect(listPriceFor("gemini-3.8-flash", new Date("2027-01-01T00:00:00Z"))).toEqual({ inputPerMillion: 1.5, cachedInputPerMillion: 0.15, outputPerMillion: 7.5 });
  });

  it("prices the current OpenAI, Gemini and Cursor models", () => {
    expect(listPriceFor("gpt-6.1-terra")).toEqual({ inputPerMillion: 1, cachedInputPerMillion: 0.05, outputPerMillion: 5 });
    expect(listPriceFor("gpt-6.2-astra")).toEqual({ inputPerMillion: 8, cachedInputPerMillion: 0.4, outputPerMillion: 40 });
    expect(listPriceFor("gemini-4-neon")).toEqual({ inputPerMillion: 3, cachedInputPerMillion: 0.15, outputPerMillion: 15 });
    expect(listPriceFor("gemini-4-hydrogen")).toEqual({ inputPerMillion: 1.5, cachedInputPerMillion: 0.075, outputPerMillion: 7.5 });
    expect(listPriceFor("gemini-4-argon", new Date("2026-11-30T23:00:00Z"))?.inputPerMillion).toBe(2);
    expect(listPriceFor("gemini-4-argon", new Date("2026-12-01T00:00:00Z"))).toEqual({ inputPerMillion: 4, cachedInputPerMillion: 0.2, outputPerMillion: 20 });
    expect(listPriceFor("gemini-4-carbon", new Date("2026-12-01T00:00:00Z"))?.inputPerMillion).toBe(4);
    expect(listPriceFor("composer-2.5")).toEqual({ inputPerMillion: 0.5, cachedInputPerMillion: 0.2, outputPerMillion: 2.5 });
    expect(listPriceFor("composer-2.5-fast")?.outputPerMillion).toBe(15);
    for (const model of ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6-luna", "gpt-6-sol"]) expect(listPriceFor(model), model).not.toBeNull();
    expect(ledgerCost({ driverKind: "codex", model: "gpt-6.1-terra", input: 1_000_000, cachedInput: 500_000, output: 100_000, costUsd: null }, null))
      .toEqual({ costUsd: expect.closeTo(0.5 * 1 + 0.5 * 0.05 + 0.1 * 5, 9), costSource: "estimated" });
  });

  it("prices DeepSeek Flash and Pro at their peak rates, and only under the names DeepSeek's own page lists", () => {
    for (const model of ["deepseek-flash", "deepseek-v4-flash"]) {
      expect(listPriceFor(model), model).toEqual({ inputPerMillion: 0.3, cachedInputPerMillion: 0.006, outputPerMillion: 1.2 });
    }
    expect(listPriceFor("deepseek-v4-pro")).toEqual({ inputPerMillion: 1.32, cachedInputPerMillion: 0.044, outputPerMillion: 3.96 });
    // Another provider's name for the model is billed by that provider, not at DeepSeek's list price.
    for (const model of ["deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash"]) expect(listPriceFor(model), model).toBeNull();
  });

  it("leaves models without a published price unpriced rather than guessing from a sibling", () => {
    for (const model of ["gpt-5.3-codex-spark", "grok-4", "grok-4-fast", "grok-3-mini", "meta-llama/llama-3.3-70b-instruct", "kimi-code/k3", "claude-fake", ""]) {
      expect(listPriceFor(model), model).toBeNull();
    }
  });
});

describe("what the ledger books for a settled turn", () => {
  const codex = { driverKind: "codex", model: "gpt-5.5", input: 1_000_000, cachedInput: 400_000, output: 100_000 };
  // 600k fresh at $5, 400k cached at $0.50, 100k out at $30
  const codexListCost = 0.6 * 5 + 0.4 * 0.5 + 0.1 * 30;

  it("keeps an engine's own cost as reported", () => {
    expect(ledgerCost({ ...codex, costUsd: 0.42 }, null)).toEqual({ costUsd: 0.42, costSource: "reported" });
    expect(ledgerCost({ ...codex, costUsd: 0 }, null)).toEqual({ costUsd: 0, costSource: "reported" });
  });

  it("estimates a turn that reported tokens but no price from the list", () => {
    const booked = ledgerCost({ ...codex, costUsd: null }, null);
    expect(booked.costSource).toBe("estimated");
    expect(booked.costUsd).toBeCloseTo(codexListCost, 9);
    expect(ledgerCost({ ...codex, costUsd: Number.NaN }, null).costUsd).toBeCloseTo(codexListCost, 9);
    expect(ledgerCost({ ...codex, costUsd: -1 }, null).costSource).toBe("estimated");
    expect(ledgerCost({ driverKind: "openaiCompat", model: "x-ai/grok-4.7", input: 1_000_000, output: 1_000_000, costUsd: null }, null).costUsd).toBeCloseTo(1.6 + 4.8, 9);
  });

  it("books the list price where the operator charges more, and their price for a model without one", () => {
    const operator = dollars({
      "codex/gpt-5.5": { inputPerMillion: 15, outputPerMillion: 90 },
      "codex/house-model": { inputPerMillion: 1, outputPerMillion: 2 },
      "house-model": { inputPerMillion: 3, outputPerMillion: 3 },
      default: { inputPerMillion: 10, outputPerMillion: 10 },
    });
    for (const model of ["gpt-5.5", "gpt-5.4"]) {
      expect(ledgerCost({ ...codex, model, costUsd: null }, operator), model).toEqual(ledgerCost({ ...codex, model, costUsd: null }, null));
    }
    expect(ledgerCost({ ...codex, model: "house-model", costUsd: null }, operator).costUsd).toBeCloseTo(1 * 1 + 0.1 * 2, 9);
    expect(estimatePriceFor({ driverKind: "grok", model: "house-model" }, operator)).toEqual({ inputPerMillion: 3, outputPerMillion: 3 });
    expect(ledgerCost({ driverKind: "acp", model: "fake-model", input: 1_000_000, output: 0, costUsd: null }, operator)).toEqual({ costUsd: 10, costSource: "estimated" });
  });

  it("books the operator's price when it is half the list price, as a negotiated rate is", () => {
    const half = dollars({ "gpt-5.5": { inputPerMillion: 2.5, cachedInputPerMillion: 0.25, outputPerMillion: 15 } });
    expect(ledgerCost({ ...codex, costUsd: null }, half)).toEqual({ costUsd: expect.closeTo(codexListCost / 2, 9), costSource: "estimated" });
  });

  it("books a listed model as free when the operator prices it at 0, as on their own server", () => {
    const free = dollars({ "codex/gpt-5.5": { inputPerMillion: 0, outputPerMillion: 0 } });
    expect(ledgerCost({ ...codex, costUsd: null }, free)).toEqual({ costUsd: 0, costSource: "estimated" });
  });

  it("books the list price when only one of the operator's two rates is below it", () => {
    for (const mixed of [{ inputPerMillion: 2.5, outputPerMillion: 45 }, { inputPerMillion: 7.5, outputPerMillion: 15 }]) {
      expect(ledgerCost({ ...codex, costUsd: null }, dollars({ "gpt-5.5": mixed })), JSON.stringify(mixed)).toEqual(ledgerCost({ ...codex, costUsd: null }, null));
    }
  });

  it("never takes a price in another currency for a cost in dollars", () => {
    const prices: PriceList = { "grok-4.7": { inputPerMillion: 540, outputPerMillion: 1_620 }, default: { inputPerMillion: 540, outputPerMillion: 1_620 } };
    const listed = { driverKind: "grok", model: "grok-4.7", input: 1_000_000, output: 100_000, costUsd: null };
    for (const currency of ["INR", "EUR"]) {
      expect(ledgerCost(listed, { prices, currency }), currency).toEqual(ledgerCost(listed, null));
      expect(ledgerCost({ ...listed, model: "house-model" }, { prices, currency }), currency).toEqual({ costUsd: null });
      expect(ledgerCost({ ...listed, costUsd: 0.42 }, { prices, currency }), currency).toEqual({ costUsd: 0.42, costSource: "reported" });
    }
    expect(ledgerCost({ ...listed, model: "house-model" }, dollars(prices)).costUsd).toBeCloseTo(702, 9);
  });

  it("prices a Codex Fast or Ultrafast row as its base model", () => {
    const fast = { ...codex, model: "gpt-5.5+priority", costUsd: null };
    const ultrafast = { ...codex, model: "gpt-5.5+ultrafast", costUsd: null };
    expect(ledgerCost(fast, null)).toEqual(ledgerCost({ ...codex, costUsd: null }, null));
    expect(ledgerCost(ultrafast, null)).toEqual(ledgerCost({ ...codex, costUsd: null }, null));
    const spark = "gpt-5.3-codex-spark";
    const operator = dollars({ [`codex/${spark}`]: { inputPerMillion: 1, outputPerMillion: 2 }, default: { inputPerMillion: 10, outputPerMillion: 10 } });
    expect(ledgerCost({ ...fast, model: `${spark}+priority` }, operator).costUsd).toBeCloseTo(1 * 1 + 0.1 * 2, 9);
    expect(ledgerCost({ ...ultrafast, model: `${spark}+ultrafast` }, operator).costUsd).toBeCloseTo(1 * 1 + 0.1 * 2, 9);
    expect(estimatePriceFor({ driverKind: "codex", model: `${spark}+priority` }, dollars({ [`codex/${spark}+priority`]: { inputPerMillion: 7, outputPerMillion: 7 } }))?.inputPerMillion).toBe(7);
    expect(estimatePriceFor({ driverKind: "acp", model: "gpt-5.5+priority" }, null)).toBeNull();
    // A provider-qualified custom model keeps its `+`: it is not a Fast row, so another model's price must not apply.
    expect(estimatePriceFor({ driverKind: "codex", model: "local::foo+priority" }, dollars({ "codex/local::foo": { inputPerMillion: 9, outputPerMillion: 9 } }))).toBeNull();
  });

  it("prices an Antigravity id with a thinking level or an Orchestrator name as its base Gemini model", () => {
    for (const model of ["gemini-4-neon", "gemini-4-neon-high", "gemini-pro-orchestrator-neon"]) {
      expect(estimatePriceFor({ driverKind: "antigravityAgent", model }, null), model).toEqual(listPriceFor("gemini-4-neon"));
    }
    expect(estimatePriceFor({ driverKind: "antigravityAgent", model: "gemini-pro-orchestrator-g1-pro" }, null)).toEqual(listPriceFor("gemini-4-argon"));
    expect(estimatePriceFor({ driverKind: "antigravityAgent", model: "gemini-3.8-flash-extra-low" }, null)).toEqual(listPriceFor("gemini-3.8-flash"));
    expect(estimatePriceFor({ driverKind: "acp", model: "gemini-4-neon-high" }, null)).toBeNull();
  });

  it("prices a dsh turn by the model its provider serves", () => {
    const tagged = "ollama-cloud/deepseek-v4.1-flash:1017";
    for (const model of ["deepseek-official/deepseek-flash", "deepseek-official/deepseek-v4-flash"]) {
      expect(estimatePriceFor({ driverKind: "deepseekAgent", model }, null), model).toEqual(listPriceFor("deepseek-flash"));
    }
    // Ollama Cloud and CommandCode bill their own way: unpriced unless the operator sets a price for the model.
    for (const model of [tagged, "commandcode/deepseek/deepseek-v4.1-flash"]) {
      expect(estimatePriceFor({ driverKind: "deepseekAgent", model }, null), model).toBeNull();
    }
    expect(estimatePriceFor({ driverKind: "deepseekAgent", model: tagged }, dollars({ "deepseek-v4.1-flash": { inputPerMillion: 1, outputPerMillion: 2 } })))
      .toEqual({ inputPerMillion: 1, outputPerMillion: 2 });
    expect(estimatePriceFor({ driverKind: "deepseekAgent", model: "deepseek-official/deepseek-v4-pro" }, null)).toEqual(listPriceFor("deepseek-v4-pro"));
    expect(estimatePriceFor({ driverKind: "deepseekAgent", model: "ollama-cloud/qwen3-coder:480b" }, null)).toBeNull();
    expect(estimatePriceFor({ driverKind: "openai-compat", model: tagged }, null)).toBeNull();
    expect(estimatePriceFor({ driverKind: "commandCodeAgent", model: "deepseek/deepseek-v4.1-flash" }, null)).toBeNull();
  });

  it("books a dsh turn at the fresh input, cached input and output rates", () => {
    const turn = { driverKind: "deepseekAgent", model: "deepseek-official/deepseek-flash", input: 1_000_000, cachedInput: 400_000, output: 100_000, costUsd: null };
    expect(ledgerCost(turn, null)).toEqual({ costUsd: expect.closeTo(0.6 * 0.3 + 0.4 * 0.006 + 0.1 * 1.2, 9), costSource: "estimated" });
  });

  it("books an unpriced model as unpriced, not as free", () => {
    expect(ledgerCost({ driverKind: "kimiAgent", model: "fake-model", input: 5000, output: 100, costUsd: null }, null)).toEqual({ costUsd: null });
    expect(ledgerCost({ driverKind: "codex", model: "gpt-5.3-codex-spark", input: 5000, output: 100, costUsd: undefined }, dollars({ "claude-sonnet-5": { inputPerMillion: 1, outputPerMillion: 1 } }))).toEqual({ costUsd: null });
  });
});
