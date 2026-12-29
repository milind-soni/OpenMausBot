import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigStatus } from "@/state/store";
import { budgetTone, entitledTo, UsageBudgetCards, type BudgetState } from "./UsageBudget";

const fixture = vi.hoisted(() => ({ config: null as ConfigStatus | null }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: fixture.config }, dispatch: () => {} }),
}));
afterEach(() => vi.unstubAllGlobals());

function config(features: string[], extra: Partial<ConfigStatus> = {}): ConfigStatus {
  return {
    composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
    rooms: { turnTimeoutMinutes: 30 }, localVm: { mode: "shared", maxInstances: 1 },
    edition: { edition: features.length ? "enterprise" : "oss", features },
    ...extra,
  } as ConfigStatus;
}

const budget: BudgetState = { month: "2026-09", monthlyUsd: 50, spentUsd: 42.5, percent: 85, warnAtPercent: 80, warn: true, exceeded: false };

describe("usage budget and prices cards", () => {
  it("render nothing at all on the open-source edition", () => {
    fixture.config = config([]);
    expect(renderToStaticMarkup(createElement(UsageBudgetCards, { budget }))).toBe("");
    expect(entitledTo(fixture.config, "budgets")).toBe(false);
  });

  it("show the cap, its warning state, and the price list only with their entitlements", () => {
    fixture.config = config(["budgets"], { budgets: { monthlyUsd: 50, warnAtPercent: 80 } });
    const budgetsOnly = renderToStaticMarkup(createElement(UsageBudgetCards, { budget }));
    expect(budgetsOnly).toContain("Monthly spend limit");
    expect(budgetsOnly).toContain("Nearing the limit");
    expect(budgetsOnly).toContain("$42.50 of $50.00 (85%)");
    expect(budgetsOnly).toContain('aria-valuenow="85"');
    expect(budgetsOnly).not.toContain("Sell prices");
    expect(budgetsOnly).not.toContain("no known cost");
    expect(renderToStaticMarkup(createElement(UsageBudgetCards, { budget: { ...budget, unpriced: 0 } }))).not.toContain("no known cost");
    expect(renderToStaticMarkup(createElement(UsageBudgetCards, { budget: { ...budget, unpriced: 12 } }))).toContain("Turns with no known cost: 12");

    fixture.config = config(["budgets", "billing"], { billing: { currency: "EUR", prices: { "claude-sonnet-5": { inputPerMillion: 4, outputPerMillion: 20 } } } });
    const both = renderToStaticMarkup(createElement(UsageBudgetCards, { budget: { ...budget, spentUsd: 50, percent: 100, exceeded: true } }));
    expect(both).toContain("Limit reached");
    expect(both).toContain("Sell prices");
    expect(both).toContain('value="claude-sonnet-5"');
    expect(both).toContain('value="EUR"');
    expect(both).toContain("Prices in EUR don&#x27;t do that: costs and the spend limit are in US dollars.");

    fixture.config = config(["billing"], { billing: { currency: "USD", prices: { "claude-sonnet-5": { inputPerMillion: 4, outputPerMillion: 20 } } } });
    expect(renderToStaticMarkup(createElement(UsageBudgetCards, { budget: null }))).not.toContain("are in US dollars");
  });

  it("names every amount beside its own field, for a card too narrow for column headings", () => {
    const price = { inputPerMillion: 4, outputPerMillion: 20 };
    fixture.config = config(["billing"], { billing: { currency: "USD", prices: { "claude-sonnet-5": price, "claude-opus-5-5": price } } });
    const card = renderToStaticMarkup(createElement(UsageBudgetCards, { budget: null }));
    for (const amount of ["Input / 1M", "Output / 1M", "Cached / 1M"]) {
      expect(card.match(new RegExp(`<label[^>]*><span[^>]*>${amount}</span><input [^>]*aria-label="${amount}"`, "g"))).toHaveLength(2);
    }
  });

  it("asks for the currency when the saved one can't be read, and keeps the prices", () => {
    fixture.config = config(["billing"], { billing: { currency: "XXX", prices: { "claude-sonnet-5": { inputPerMillion: 4, outputPerMillion: 20 } } } });
    const card = renderToStaticMarkup(createElement(UsageBudgetCards, { budget: null }));
    expect(card).toContain("The saved currency can&#x27;t be read, so cost estimates don&#x27;t use these prices.");
    expect(card).toContain('value="claude-sonnet-5"');
    expect(card).not.toContain("XXX");
  });

  it("says when no cap is set and tones the bar by state", () => {
    fixture.config = config(["budgets"]);
    expect(renderToStaticMarkup(createElement(UsageBudgetCards, { budget: null }))).toContain("No limit is set");
    expect(budgetTone(null)).toBe("quiet");
    expect(budgetTone(budget)).toBe("warning");
    expect(budgetTone({ ...budget, exceeded: true })).toBe("danger");
    expect(budgetTone({ ...budget, warn: false })).toBe("quiet");
  });
});
