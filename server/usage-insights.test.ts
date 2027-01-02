import { describe, expect, it } from "vitest";
import { daysBetween, insightReadRange, summarizeInsights, validTimeZone } from "./usage-insights.ts";
import type { UsageRow } from "./usage-ledger.ts";

const row = (at: string, extra: Partial<UsageRow> = {}): UsageRow => ({
  at, botId: "b1", botName: "Writer", threadId: "t", instanceId: "claude", driverKind: "claudeAgent", model: "claude-sonnet-5-5",
  input: 1_000, output: 200, cachedInput: 400, costUsd: 0.5, trigger: { kind: "owner" }, ...extra,
});

describe("summarizeInsights", () => {
  it("counts input with no cache reading separately from reported zero without changing token totals", () => {
    const insights = summarizeInsights([
      row("2026-11-01T08:00:00Z", { input: 30, cachedInput: undefined }),
      row("2026-11-02T08:00:00Z", { input: 100, cachedInput: 60 }),
      row("2026-11-02T09:00:00Z", { input: 20, cachedInput: 0 }),
      row("2026-11-02T10:00:00Z", { input: 50, cachedInput: undefined }),
    ], { from: "2026-11-02", to: "2026-11-02" }, "UTC");
    expect(insights.totals).toMatchObject({ input: 110, cachedInput: 60, inputWithoutCacheCount: 50, turns: 3, costUsd: 1.5 });
    expect(insights.previous).toMatchObject({ input: 30, cachedInput: 0, inputWithoutCacheCount: 30 });
  });

  it("buckets by the viewer's local day, zero-fills the period and compares it with the days before", () => {
    const rows = [
      row("2026-11-02T20:00:00Z"), // Nov 3 in Kolkata
      row("2026-11-03T03:00:00Z", { model: "gpt-5.5-codex", driverKind: "codex", costUsd: 0.25, outcome: { status: "error" } }),
      row("2026-10-31T10:00:00Z", { costUsd: 1 }),
      row("2026-10-20T10:00:00Z", { costUsd: 9 }),
    ];
    const insights = summarizeInsights(rows, { from: "2026-11-01", to: "2026-11-03" }, "Asia/Kolkata");
    expect(insights.unit).toBe("day");
    expect(insights.buckets.map((bucket) => [bucket.start, bucket.turns])).toEqual([["2026-11-01", 0], ["2026-11-02", 0], ["2026-11-03", 2]]);
    expect(insights.buckets[2]!.models).toEqual({ "model:claudeAgent/claude-sonnet-5-5": 800, "model:codex/gpt-5.5-codex": 800 });
    expect(insights.totals).toMatchObject({ turns: 2, costUsd: 0.75, input: 1_200, cachedInput: 800, output: 400, errors: 1, activeDays: 1, days: 3 });
    expect(insights.previous).toMatchObject({ turns: 1, costUsd: 1 });
    expect(insights.models.map((entry) => entry.key)).toEqual(["model:claudeAgent/claude-sonnet-5-5", "model:codex/gpt-5.5-codex"]);
    expect(insights.hours[2]![1]! + insights.hours[2]![8]!).toBe(2);
    expect(insights.routines.map((entry) => entry.key)).toEqual(["manual"]);
    expect(insights.departments.map((entry) => entry.key)).toEqual(["department:"]);
  });

  it("uses hours for a single day and never counts a turn with no price as free", () => {
    const insights = summarizeInsights([row("2026-11-03T14:10:00Z", { costUsd: null })], { from: "2026-11-03", to: "2026-11-03" }, "UTC");
    expect(insights.unit).toBe("hour");
    expect(insights.buckets).toHaveLength(24);
    expect(insights.buckets[14]).toMatchObject({ start: "2026-11-03T14", turns: 1 });
    expect(insights.totals).toMatchObject({ costUsd: null, unpriced: 1 });
  });

  it("keeps to the viewer's clock where it is off by three quarters of an hour or changes by half an hour", () => {
    const hoursOf = (timeZone: string, day: string, times: string[]) =>
      summarizeInsights(times.map((at) => row(at)), { from: day, to: day }, timeZone).buckets.filter((bucket) => bucket.turns).map((bucket) => [bucket.start, bucket.turns]);
    expect(hoursOf("Asia/Kathmandu", "2026-12-25", ["2026-12-24T18:14:59Z", "2026-12-24T18:15:00Z", "2026-12-24T19:14:59Z", "2026-12-24T19:15:00Z"]))
      .toEqual([["2026-12-25T00", 2], ["2026-12-25T01", 1]]);
    // Lord Howe Island's clocks went from 2:00 to 2:30 that night.
    expect(hoursOf("Australia/Lord_Howe", "2026-10-04", ["2026-10-03T15:16:00Z", "2026-10-03T15:29:59Z", "2026-10-03T15:30:00Z", "2026-10-03T15:59:59Z", "2026-10-03T16:00:00Z"]))
      .toEqual([["2026-10-04T01", 2], ["2026-10-04T02", 2], ["2026-10-04T03", 1]]);
  });

  it("separates billed spend from subscription-covered plan value without floating-point residue", () => {
    const purePlan = summarizeInsights([
      row("2026-11-03T10:00:00Z", { costUsd: 0.1, billing: "subscription" }),
      row("2026-11-03T11:00:00Z", { costUsd: 0.2, billing: "subscription" }),
    ], { from: "2026-11-03", to: "2026-11-03" }, "UTC");
    expect(purePlan.totals).toMatchObject({ billedCostUsd: 0, planCostUsd: expect.closeTo(0.3, 12) });
    expect(purePlan.models[0]).toMatchObject({ billedCostUsd: 0, planCostUsd: expect.closeTo(0.3, 12) });
    expect(purePlan.buckets[10]).toMatchObject({ costUsd: 0.1, billedCostUsd: 0, planCostUsd: 0.1 });
    expect(purePlan.buckets[11]).toMatchObject({ costUsd: 0.2, billedCostUsd: 0, planCostUsd: 0.2 });

    const asked: string[] = [];
    const mixed = summarizeInsights([
      row("2026-11-03T10:00:00Z", { instanceId: "claude", costUsd: 2, billing: "subscription" }),
      row("2026-11-03T11:00:00Z", { instanceId: "claude", costUsd: 1, billing: "metered" }),
      row("2026-11-03T12:00:00Z", { instanceId: "openai", driverKind: "codex", model: "gpt-5.5", costUsd: 0.5 }),
      row("2026-11-02T12:00:00Z", { instanceId: "claude", costUsd: 0.75 }),
    ], { from: "2026-11-03", to: "2026-11-03" }, "UTC", (id) => {
      asked.push(id);
      return id === "claude";
    });
    expect(asked).toEqual(["openai", "claude"]);
    expect(mixed.totals).toMatchObject({ billedCostUsd: 1.5, planCostUsd: 2 });
    expect(mixed.previous).toMatchObject({ billedCostUsd: 0, planCostUsd: 0.75 });
    expect(mixed.buckets[10]).toMatchObject({ costUsd: 2, billedCostUsd: 0, planCostUsd: 2 });
    expect(mixed.buckets[11]).toMatchObject({ costUsd: 1, billedCostUsd: 1, planCostUsd: 0 });
    expect(mixed.buckets[12]).toMatchObject({ costUsd: 0.5, billedCostUsd: 0.5, planCostUsd: 0 });
    expect(mixed.models.find((entry) => entry.key === "model:claudeAgent/claude-sonnet-5-5")).toMatchObject({
      billedCostUsd: 1,
      planCostUsd: 2,
    });
    expect(mixed.models.find((entry) => entry.key === "model:codex/gpt-5.5")).toMatchObject({
      billedCostUsd: 0.5,
      planCostUsd: 0,
    });
  });

  it("keeps local token and cache totals while excluding local estimates from billed and plan spend", () => {
    const local = summarizeInsights([
      row("2026-11-03T10:00:00Z", { instanceId: "qwen", driverKind: "openai-compat", model: "qwen-local", billing: "local", costUsd: 0.4 }),
      row("2026-11-03T11:00:00Z", { instanceId: "hosted", driverKind: "openai-compat", model: "hosted", billing: "metered", costUsd: 0.6 }),
      row("2026-11-03T12:00:00Z", { instanceId: "claude", billing: "subscription", costUsd: 0.2 }),
    ], { from: "2026-11-03", to: "2026-11-03" }, "UTC", () => true);
    expect(local.totals).toMatchObject({ turns: 3, input: 1_800, cachedInput: 1_200, output: 600, costUsd: 1.2, billedCostUsd: 0.6, planCostUsd: 0.2, localCostUsd: 0.4 });
    expect(local.models.find((entry) => entry.label === "qwen-local")).toMatchObject({
      turns: 1, input: 600, cachedInput: 400, output: 200, costUsd: 0.4, billedCostUsd: 0, planCostUsd: 0, localCostUsd: 0.4,
    });
    expect(local.buckets[10]).toMatchObject({ costUsd: 0.4, billedCostUsd: 0, planCostUsd: 0, localCostUsd: 0.4 });
    expect(local.buckets[11]).toMatchObject({ costUsd: 0.6, billedCostUsd: 0.6, planCostUsd: 0, localCostUsd: 0 });
    expect(local.buckets[12]).toMatchObject({ costUsd: 0.2, billedCostUsd: 0, planCostUsd: 0.2, localCostUsd: 0 });

    const meteredAndPlan = summarizeInsights([
      row("2026-11-03T10:00:00Z", { instanceId: "hosted", driverKind: "openai-compat", model: "hosted", billing: "metered", costUsd: 0.1 }),
      row("2026-11-03T11:00:00Z", { instanceId: "claude", billing: "subscription", costUsd: 0.2 }),
    ], { from: "2026-11-03", to: "2026-11-03" }, "UTC", () => true);
    expect(meteredAndPlan.totals).toMatchObject({ billedCostUsd: 0.1, planCostUsd: 0.2, localCostUsd: 0 });
  });

  it("deduplicates turn-level counts across split model rows sharing a turnId while summing tokens and cost", () => {
    const insights = summarizeInsights([
      row("2026-11-03T10:00:00Z", {
        threadId: "t1", turnId: "turn-1", model: "claude-sonnet-5-5",
        input: 12, cachedInput: 2, output: 5, costUsd: 0.01, tools: 3,
        startedAt: "2026-11-03T10:00:00.000Z", endedAt: "2026-11-03T10:00:05.000Z", outcome: { status: "error" },
      }),
      row("2026-11-03T10:00:00Z", {
        threadId: "t1", turnId: "turn-1", model: "claude-haiku-5-5",
        input: 120, cachedInput: 20, output: 20, costUsd: 0.02, tools: 3,
        startedAt: "2026-11-03T10:00:00.000Z", endedAt: "2026-11-03T10:00:05.000Z", outcome: { status: "error" },
      }),
      row("2026-11-03T11:00:00Z", { threadId: "t1", input: 50, cachedInput: 0, output: 10, costUsd: 0.03 }),
    ], { from: "2026-11-03", to: "2026-11-03" }, "UTC");
    expect(insights.totals).toMatchObject({
      turns: 2, errors: 1, tools: 3, durationMs: 5_000, timedTurns: 1,
      input: 160, cachedInput: 22, output: 35,
    });
    expect(insights.totals.costUsd).toBeCloseTo(0.06, 12);
    expect(insights.buckets[10]).toMatchObject({ turns: 1, errors: 1, durationMs: 5_000, timedTurns: 1 });
    expect(insights.buckets[10]!.costUsd).toBeCloseTo(0.03, 12);
    expect(insights.hours[2]![10]).toBe(1);
    expect(insights.bots[0]).toMatchObject({ turns: 2, errors: 1, durationMs: 5_000, timedTurns: 1 });
    expect(insights.models.find((entry) => entry.label === "claude-sonnet-5-5")).toMatchObject({ turns: 2, input: 60, output: 15, costUsd: expect.closeTo(0.04, 12) });
    expect(insights.models.find((entry) => entry.label === "claude-haiku-5-5")).toMatchObject({ turns: 1, input: 100, output: 20, costUsd: 0.02 });
  });
});

describe("insights by customer", () => {
  const day = { from: "2026-11-03", to: "2026-11-03" };
  const at = "2026-11-03T10:00:00Z";

  it("is left out on a server without tenants, and empty on one whose tenants did nothing", () => {
    expect(summarizeInsights([row(at)], day, "UTC")).not.toHaveProperty("customers");
    expect(summarizeInsights([], day, "UTC", undefined, { customers: true }).customers).toEqual([]);
  });

  it("still names a customer removed since, and keeps work for none of them apart", () => {
    const { customers } = summarizeInsights([row(at, { tenant: "north" }), row(at, { tenant: "north" }), row(at)], day, "UTC");
    expect(customers!.map((entry) => [entry.key, entry.label, entry.turns, entry.costUsd])).toEqual([["customer:north", "north", 2, 1], ["customer:", "", 1, 0.5]]);
  });

  it("marks the billed dollars that are estimates and counts the turns no amount covers", () => {
    const prices = { "gpt-5": { inputPerMillion: 1_000, outputPerMillion: 0 } };
    const rows = [
      row(at, { tenant: "north", model: "gpt-5", billing: "metered", costUsd: 2, costSource: "estimated" }),
      row(at, { tenant: "north", model: "gpt-5", billing: "metered", costUsd: null }),
      row(at, { tenant: "north", billing: "subscription", costUsd: 4, costSource: "estimated" }),
    ];
    const priced = summarizeInsights(rows, day, "UTC", undefined, { billing: { prices, currency: "EUR" } });
    expect(priced.currency).toBe("EUR");
    expect(priced.customers![0]).toMatchObject({ billedCostUsd: 2, estimatedCostUsd: 2, planCostUsd: 4, unpriced: 1, billable: 2, unbillable: 1 });
    const unpriced = summarizeInsights(rows, day, "UTC");
    expect(unpriced).not.toHaveProperty("currency");
    expect(unpriced.customers![0]).not.toHaveProperty("billable");
    expect(unpriced.customers![0]).not.toHaveProperty("unbillable");
  });

  it("counts a stopped turn that reported nothing as one turn with no known cost, which the sell prices don't cover", () => {
    const silent = { tenant: "north", input: 0, output: 0, cachedInput: 0, costUsd: null };
    const rows = [row(at, { ...silent, turnId: "stopped" }), row(at, { ...silent, turnId: "stopped", model: "another-model" }), row(at, { tenant: "north", turnId: "ordinary" })];
    const insights = summarizeInsights(rows, day, "UTC", undefined, { billing: { prices: { default: { inputPerMillion: 1_000, outputPerMillion: 0 } }, currency: "EUR" } });
    expect(insights.customers![0]).toMatchObject({ turns: 2, unpriced: 1, unbillable: 1 });
    expect(insights.totals).toMatchObject({ turns: 2, unpriced: 1 });
    expect(insights.buckets.reduce((sum, bucket) => sum + bucket.unpriced, 0)).toBe(1);
  });
});

describe("insight helpers", () => {
  it("accepts only zones the runtime knows", () => {
    expect(validTimeZone("Europe/Berlin")).toBe("Europe/Berlin");
    expect(validTimeZone("Mars/Olympus")).toBeNull();
    expect(validTimeZone(null)).toBeNull();
  });

  it("reads one extra day either side and the whole period before", () => {
    expect(daysBetween("2026-02-27", "2026-03-01")).toEqual(["2026-02-27", "2026-02-28", "2026-03-01"]);
    const range = insightReadRange("2026-11-10", "2026-11-12");
    expect(range.from.toISOString()).toBe("2026-11-06T00:00:00.000Z");
    expect(range.to.toISOString()).toBe("2026-11-13T23:59:59.999Z");
  });
});
