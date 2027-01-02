// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", () => ({
  api: {},
  useStore: () => ({ state: { bots: [], instances: [] } }),
}));

import type { InsightEntry, InsightTotals, UsageInsights } from "../../../shared/usage-insights";
import { Breakdown, Overview, Shares } from "./UsageInsights";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const totals = (over: Partial<InsightTotals> = {}): InsightTotals => ({
  input: 1_000,
  cachedInput: 0,
  output: 500,
  reasoning: 0,
  turns: 4,
  costUsd: 0,
  unpriced: 0,
  errors: 0,
  tools: 0,
  durationMs: 0,
  timedTurns: 0,
  activeDays: 1,
  days: 30,
  ...over,
});

const modelEntry = (over: Partial<InsightEntry> = {}): InsightEntry => ({
  key: "model:claudeAgent/claude-sonnet-5-5",
  label: "claude-sonnet-5-5",
  input: 1_000,
  cachedInput: 0,
  output: 500,
  reasoning: 0,
  turns: 4,
  costUsd: 0,
  errors: 0,
  durationMs: 0,
  timedTurns: 0,
  ...over,
});

const personEntry = (over: Partial<InsightEntry> = {}): InsightEntry => ({
  key: "user:alice",
  label: "Alice",
  input: 1_000,
  cachedInput: 0,
  output: 500,
  reasoning: 0,
  turns: 4,
  costUsd: 0,
  errors: 0,
  durationMs: 0,
  timedTurns: 0,
  ...over,
});

const baseInsights = (
  models: InsightEntry[],
  totalOver: Partial<InsightTotals>,
  previousOver: Partial<InsightTotals> = {},
  people: InsightEntry[] = [],
): UsageInsights => ({
  from: "2026-11-01",
  to: "2026-11-30",
  timeZone: "UTC",
  totals: totals(totalOver),
  previous: totals({ costUsd: null, turns: 0, ...previousOver }),
  unit: "day",
  buckets: [{
    start: "2026-11-01",
    input: 1_000,
    cachedInput: 0,
    output: 500,
    reasoning: 0,
    turns: 4,
    costUsd: totalOver.costUsd ?? 0,
    billedCostUsd: totalOver.billedCostUsd ?? (totalOver.costUsd ?? 0),
    planCostUsd: totalOver.planCostUsd ?? 0,
    unpriced: 0,
    errors: 0,
    durationMs: 0,
    timedTurns: 0,
    models: { [models[0]!.key]: 1_500 },
    modelCosts: { [models[0]!.key]: totalOver.costUsd ?? 0 },
  }],
  hours: Array.from({ length: 7 }, () => Array<number>(24).fill(0)),
  models,
  bots: [],
  engines: [],
  people,
  routines: [],
  departments: [],
});

const labelOf = (_kind: "bot" | "customer" | "user" | "routine" | "department", entry: Pick<InsightEntry, "key" | "label">) => entry.label || "(none)";

const renderOverview = (data: UsageInsights, metric: "cost" | "tokens" = "cost") => flushSync(() => {
  root.render(createElement(Overview, { data, metric }));
});

const renderShares = (data: UsageInsights, metric: "cost" | "tokens" = "cost") => flushSync(() => {
  root.render(createElement(Shares, { data, metric, groupLabel: labelOf }));
});

const renderBreakdown = (data: UsageInsights, metric: "cost" | "tokens" = "cost") => flushSync(() => {
  root.render(createElement(Breakdown, { data, metric, groupLabel: labelOf }));
});

describe("Spending Overview plan vs billed separation", () => {
  it("shows local model estimates as local and not billed, never as plan value", () => {
    const data = baseInsights(
      [modelEntry({ key: "model:openai-compat/qwen-local", label: "qwen-local", costUsd: 0.4, billedCostUsd: 0, planCostUsd: 0 })],
      { costUsd: 0.4, billedCostUsd: 0, planCostUsd: 0 },
    );
    renderOverview(data, "cost");
    const hero = host.querySelector('[data-testid="insight-hero"]')!;
    expect(hero.querySelectorAll("span")[1]?.textContent).toBe("$0");
    expect(hero.textContent).toContain("$0.40 estimated local model value · not billed");
    expect(hero.textContent).not.toContain("on your plans");
    expect(host.textContent).toContain("Local · not billed");
    expect(host.textContent).toContain("Includes estimated local model value");

    renderBreakdown(data, "cost");
    const breakdown = host.querySelector('[data-testid="insight-breakdown"]')!;
    const spendCell = breakdown.querySelectorAll('[role="row"]')[1]!.querySelectorAll('[role="cell"]')[6]!;
    expect(spendCell.firstElementChild?.firstElementChild?.textContent).toBe("$0");
    expect(spendCell.textContent).toContain("$0.40 local · not billed");
    expect(breakdown.textContent).not.toContain("on plan");
  });

  it("keeps local estimates out of Spend in the token breakdown by model and time", () => {
    const local = modelEntry({ key: "model:openai-compat/qwen-local", costUsd: 0.4, billedCostUsd: 0, localCostUsd: 0.4 });
    const metered = modelEntry({ costUsd: 1, billedCostUsd: 1 });
    renderBreakdown(baseInsights([local, metered], { costUsd: 1.4, billedCostUsd: 1 }), "tokens");
    const rows = () => [...host.querySelectorAll('[data-testid="insight-breakdown"] [role="row"]')].slice(1);
    const spend = rows().map((row) => row.querySelectorAll('[role="cell"]')[5]!.textContent);
    expect(spend).toContain("$0$0.40 local · not billed");
    expect(spend).toContain("$1.00");

    const select = host.querySelector("select")!;
    flushSync(() => {
      select.value = "time";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(rows()[0]!.lastElementChild?.textContent).toBe("$1.00$0.40 local · not billed");
  });

  it("does not invent local cost from IEEE-754 residue when metered and plan spend sum", () => {
    const data = baseInsights(
      [modelEntry({ costUsd: 0.1 + 0.2, billedCostUsd: 0.1, planCostUsd: 0.2 })],
      { costUsd: 0.1 + 0.2, billedCostUsd: 0.1, planCostUsd: 0.2 },
    );
    renderOverview(data, "cost");
    expect(host.textContent).not.toContain("Local · not billed");
    expect(host.textContent).not.toContain("local model");
    renderBreakdown(data, "cost");
    expect(host.textContent).not.toContain("local · not billed");
  });

  it("headlines $0.00 billed and labels subscription usage as estimated plan value", () => {
    const data = baseInsights(
      [modelEntry({ costUsd: 2.78, billedCostUsd: 0, planCostUsd: 2.78 })],
      { costUsd: 2.78, billedCostUsd: 0, planCostUsd: 2.78 },
    );
    renderOverview(data, "cost");
    const hero = host.querySelector('[data-testid="insight-hero"]')!;
    expect(hero.querySelectorAll("span")[1]?.textContent).toBe("$0");
    expect(hero.textContent).toContain("$2.78 estimated value on your plans");
    const list = host.querySelector('[aria-label="Providers"]')!;
    expect(list.textContent).toContain("Anthropic");
    expect(list.textContent).toContain("On plan");
    expect(list.textContent).toContain("On plan · not billed");
    expect(list.textContent).toContain("$2.78");
    expect(list.textContent).not.toContain("100% of spend");
    expect(host.textContent).toContain("Includes estimated plan value");
    const note = [...host.querySelectorAll("span")].find((el) => el.textContent === "Includes estimated plan value");
    expect(note?.className).toContain("text-[12px]");
    expect(note?.className).not.toContain("text-[11px]");
  });

  it("computes spend shares out of billed spend when metered and plan usage coexist", () => {
    const data = baseInsights(
      [
        modelEntry({ key: "model:codex/gpt-5.5", label: "gpt-5.5", costUsd: 1, billedCostUsd: 1, planCostUsd: 0 }),
        modelEntry({ key: "model:claudeAgent/claude-sonnet-5-5", costUsd: 5, billedCostUsd: 2, planCostUsd: 3 }),
      ],
      { costUsd: 6, billedCostUsd: 3, planCostUsd: 3 },
    );
    renderOverview(data, "cost");
    const hero = host.querySelector('[data-testid="insight-hero"]')!;
    expect(hero.textContent).toContain("$3.00");
    expect(hero.textContent).toContain("$3.00 estimated value on your plans");
    const items = [...host.querySelectorAll('[aria-label="Providers"] li')].map((li) => li.textContent ?? "");
    expect(items[0]).toContain("Anthropic");
    expect(items[0]).toContain("$2.00");
    expect(items[0]).toContain("67% of spend");
    expect(items[0]).toContain("$3.00 on plan");
    expect(items[1]).toContain("OpenAI");
    expect(items[1]).toContain("$1.00");
    expect(items[1]).toContain("33% of spend");
    expect(host.textContent).toContain("Includes estimated plan value");
  });

  it("keeps pure billed and token views free of plan annotations", () => {
    const pureBilled = baseInsights(
      [modelEntry({ costUsd: 2.5, billedCostUsd: 2.5, planCostUsd: 0 })],
      { costUsd: 2.5, billedCostUsd: 2.5, planCostUsd: 0 },
    );
    renderOverview(pureBilled, "cost");
    expect(host.textContent).toContain("$2.50");
    expect(host.textContent).not.toContain("estimated value on your plans");
    expect(host.textContent).not.toContain("On plan");
    expect(host.textContent).not.toContain("Includes estimated plan value");

    const withPlan = baseInsights(
      [modelEntry({ costUsd: 2.78, billedCostUsd: 0, planCostUsd: 2.78, input: 1_200, output: 300 })],
      { costUsd: 2.78, billedCostUsd: 0, planCostUsd: 2.78, input: 1_200, output: 300 },
    );
    renderOverview(withPlan, "tokens");
    expect(host.textContent).not.toContain("estimated value on your plans");
    expect(host.textContent).not.toContain("Includes estimated plan value");
    expect(host.textContent).toContain("100% of tokens");
  });

  it("excludes plan-only usage from Shares spend by person while preserving billed shares and plan note", () => {
    const purePlan = baseInsights(
      [modelEntry({ costUsd: 2.78, billedCostUsd: 0, planCostUsd: 2.78 })],
      { costUsd: 2.78, billedCostUsd: 0, planCostUsd: 2.78 },
      {},
      [personEntry({ costUsd: 2.78, billedCostUsd: 0, planCostUsd: 2.78 })],
    );
    renderShares(purePlan, "cost");
    expect(host.textContent).toContain("$2.78 estimated value on your plans");
    expect(host.textContent).not.toContain("100%");

    const mixed = baseInsights(
      [modelEntry({ costUsd: 6, billedCostUsd: 3, planCostUsd: 3 })],
      { costUsd: 6, billedCostUsd: 3, planCostUsd: 3 },
      {},
      [
        personEntry({ key: "user:alice", label: "Alice", costUsd: 5, billedCostUsd: 2, planCostUsd: 3 }),
        personEntry({ key: "user:bob", label: "Bob", costUsd: 1, billedCostUsd: 1, planCostUsd: 0 }),
      ],
    );
    renderShares(mixed, "cost");
    expect(host.textContent).toContain("$3.00 estimated value on your plans");
    expect(host.textContent).toContain("Alice");
    expect(host.textContent).toContain("$2.00");
    expect(host.textContent).toContain("67%");
    expect(host.textContent).toContain("Bob");
    expect(host.textContent).toContain("$1.00");
    expect(host.textContent).toContain("33%");

    renderShares(purePlan, "tokens");
    expect(host.textContent).not.toContain("estimated value on your plans");
  });

  it("separates billed spend from plan estimates in Breakdown across model rows and time buckets", () => {
    const purePlan = baseInsights(
      [modelEntry({ costUsd: 2.78, billedCostUsd: 0, planCostUsd: 2.78 })],
      { costUsd: 2.78, billedCostUsd: 0, planCostUsd: 2.78 },
    );
    renderBreakdown(purePlan, "cost");
    expect(host.textContent).toContain("$0");
    expect(host.textContent).toContain("$2.78 on plan");
    expect(host.textContent).not.toContain("100%");

    const mixed = baseInsights(
      [
        modelEntry({ key: "model:codex/gpt-5.5", label: "gpt-5.5", costUsd: 1, billedCostUsd: 1, planCostUsd: 0 }),
        modelEntry({ key: "model:claudeAgent/claude-sonnet-5-5", costUsd: 5, billedCostUsd: 2, planCostUsd: 3 }),
      ],
      { costUsd: 6, billedCostUsd: 3, planCostUsd: 3 },
    );
    renderBreakdown(mixed, "cost");
    const rows = [...host.querySelectorAll('[data-testid="insight-breakdown"] [role="row"]')].slice(1).map((row) => row.textContent ?? "");
    expect(rows[0]).toContain("claude-sonnet-5-5");
    expect(rows[0]).toContain("$2.00");
    expect(rows[0]).toContain("$3.00 on plan");
    expect(rows[0]).toContain("67%");
    expect(rows[1]).toContain("gpt-5.5");
    expect(rows[1]).toContain("$1.00");
    expect(rows[1]).toContain("33%");

    const pureBilled = baseInsights(
      [modelEntry({ costUsd: 2.5, billedCostUsd: 2.5, planCostUsd: 0 })],
      { costUsd: 2.5, billedCostUsd: 2.5, planCostUsd: 0 },
    );
    renderBreakdown(pureBilled, "cost");
    expect(host.textContent).toContain("$2.50");
    expect(host.textContent).not.toContain("on plan");

    renderBreakdown(purePlan, "cost");
    const select = host.querySelector("select")!;
    flushSync(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, "time");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("$0");
    expect(host.textContent).toContain("$2.78 on plan");

    renderBreakdown(purePlan, "tokens");
    expect(host.textContent).toContain("$2.78");
    expect(host.textContent).not.toContain("on plan");

    const tokensSelect = host.querySelector("select")!;
    flushSync(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(tokensSelect, "time");
      tokensSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("$2.78");
    expect(host.textContent).not.toContain("on plan");
  });
});

describe("Breakdown by customer", () => {
  const customer = (label: string, over: Partial<InsightEntry> = {}) => modelEntry({ key: `customer:${label}`, label, costUsd: 0.5, billedCostUsd: 0.5, ...over });
  const withCustomers = (customers: InsightEntry[], currency?: string): UsageInsights => ({ ...baseInsights([modelEntry()], {}), customers, ...(currency ? { currency } : {}) });
  const boards = () => [...host.querySelectorAll("select option")].map((option) => (option as HTMLOptionElement).value);
  const choose = (value: string) => flushSync(() => {
    const select = host.querySelector("select")!;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const rows = () => [...host.querySelectorAll('[data-testid="insight-breakdown"] [role="row"]')].slice(1).map((row) => row.textContent ?? "");

  it("comes first on a server with customers, and isn't offered on one without", () => {
    renderBreakdown(baseInsights([modelEntry()], {}));
    expect(boards()).not.toContain("customers");
    expect(rows()[0]).toContain("claude-sonnet-5-5");
    renderBreakdown(withCustomers([customer("north")]));
    expect(rows()[0]).toContain("north");
    choose("models");
    expect(rows()[0]).toContain("claude-sonnet-5-5");
    choose("customers");
    renderBreakdown(baseInsights([modelEntry()], {}));
    expect(rows()[0]).toContain("claude-sonnet-5-5");
  });

  it("lists every customer, past the ten rows other breakdowns stop at, and the work for none of them last", () => {
    renderBreakdown(withCustomers([customer("", { costUsd: 9, billedCostUsd: 9 }), ...Array.from({ length: 25 }, (_, at) => customer(`client-${at}`, { costUsd: 1 + at, billedCostUsd: 1 + at }))]));
    expect(rows()).toHaveLength(26);
    expect(rows()[0]).toContain("client-24");
    expect(rows().at(-1)).toContain("(none)");
  });

  it("shows the sell price apart from the cost, marks estimates and says which turns an amount leaves out", () => {
    renderBreakdown(withCustomers([
      customer("north", { costUsd: 2, billedCostUsd: 2, estimatedCostUsd: 2, billable: 6.3, unpriced: 3, unbillable: 1 }),
      customer("south", { costUsd: 1, billedCostUsd: 1, estimatedCostUsd: 0.25 }),
      customer("west", { costUsd: 0.75, billedCostUsd: 0.75 }),
      customer("", { costUsd: 4, billedCostUsd: 4, billable: 12, unpriced: 2, unbillable: 5 }),
    ], "EUR"));
    const [north, south, west, none] = rows();
    expect(north).toContain("At your sell prices: €6.30");
    expect(north).toContain("Turns with no known cost: 3");
    expect(north).toContain("Turns your sell prices don't cover: 1");
    expect(north).toContain("$2.00estimated");
    expect(south).toContain("$1.00partly estimated");
    expect(south).not.toMatch(/sell price/i);
    expect(west).toContain("$0.75");
    expect(west).not.toMatch(/estimated|known cost|sell price/i);
    expect(none).toContain("Your own bots, and all work from before customers were recorded · Turns with no known cost: 2");
    expect(none).not.toMatch(/sell price/i);
    expect(host.textContent).toContain("Images, video, voice and calls aren't included, and neither are costs outside the AI");
  });

  it("names other people's private bots among the work for no customer, where the period has any", () => {
    renderBreakdown({ ...withCustomers([customer("north"), customer("")]), bots: [customer("", { key: "bot:private", label: "Private bot" })] });
    expect(rows().at(-1)).toContain("Your own bots, other people's private bots, and all work from before customers were recorded");
  });
});
