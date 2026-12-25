import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ report: null as unknown }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [initial === null ? fixture.report : initial === true ? false : typeof initial === "function" ? (initial as () => unknown)() : initial, () => {}],
}));
vi.mock("@/state/store", () => ({ api: vi.fn() }));
import { PlanUsage } from "./PlanUsage";

describe("Plan usage presentation", () => {
  it("distinguishes remaining account allowance, per-model usage, and unavailable windows", () => {
    fixture.report = {
      fetchedAt: "2026-10-02T09:00:00Z",
      providers: [{
        id: "fixture", name: "Fixture provider", driver: "claude", plan: "Pro", ok: true, error: null,
        fiveHour: { available: true, remainingPercent: 68, usedPercent: 32, resetsAt: null },
        weekly: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null }, extra: [],
        models: [{ name: "Sonnet", windows: [{ label: "Weekly", remainingPercent: 30, usedPercent: 70, resetsAt: null }] }],
      }],
    };
    const html = renderToStaticMarkup(createElement(PlanUsage));
    expect(html).toContain("32% used · 68% left");
    expect(html).toContain("70% used · 30% left");
    expect(html).toContain("Not reported by this plan");
    expect(html).not.toContain("100% left");
    expect(html).toContain('aria-valuenow="32"');
    expect(html).toContain('aria-valuenow="70"');
  });

  it("shows a monthly budget's amounts beside how much of it is used", () => {
    fixture.report = {
      fetchedAt: "2026-10-02T09:00:00Z",
      providers: [{
        id: "fixture", name: "Fixture provider", driver: "claude", plan: "Enterprise", ok: true, error: null,
        fiveHour: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null },
        weekly: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null },
        extra: [{ label: "Monthly spend", remainingPercent: 90.7, usedPercent: 9.3, resetsAt: null, spend: { usedMinor: 4_631, limitMinor: 50_000, currency: "USD", exponent: 2 } }],
        models: [],
      }],
    };
    const html = renderToStaticMarkup(createElement(PlanUsage));
    expect(html).toContain("Monthly spend");
    expect(html).toContain("9% used · 91% left");
    expect(html).toContain("$46.31 of $500.00 spent");
    expect(html).toContain('aria-valuenow="9"');
    // A plan that counts only by the month has no weekly or five-hour limit to miss.
    expect(html).not.toContain("Not reported by this plan");
  });

  it("names the monthly budget in the person's language", async () => {
    const { loadLocale, setLocale } = await import("@/lib/i18n");
    await loadLocale("zh");
    try {
      expect(renderToStaticMarkup(createElement(PlanUsage))).toContain("每月支出");
    } finally {
      setLocale("en");
    }
  });

  it("uses a single reported percentage and leaves a missing pair unreported", () => {
    fixture.report = {
      providers: [{
        id: "fixture", name: "Fixture provider", driver: "claude", plan: null, ok: true, error: null,
        weekly: { available: true, remainingPercent: null, usedPercent: null, resetsAt: null },
        fiveHour: { available: true, remainingPercent: null, usedPercent: 40, resetsAt: null }, extra: [],
      }],
    };
    const html = renderToStaticMarkup(createElement(PlanUsage));
    expect(html).toContain("40% used · 60% left");
    expect(html).toContain('stroke-dasharray="60 100"');
    expect(html).toContain("Not reported by this plan");
    expect(html).not.toContain('data-plan-ring="weekly"');
    expect(html).not.toContain("<time");
  });

  it("shows an account error without inventing zero usage", () => {
    fixture.report = { providers: [{ id: "fixture", name: "Fixture provider", ok: false, error: "Sign in to this account." }] };
    const html = renderToStaticMarkup(createElement(PlanUsage));
    expect(html).toContain("Sign in to this account.");
    expect(html).not.toContain('role="meter"');
    expect(html).not.toContain("100% left");
  });
});

describe("Usage & billing in Simple mode", () => {
  const provider = (id: string, ok: boolean, used: number | null) => ({
    id, name: id, driver: id, plan: null, ok, error: null, extra: [],
    fiveHour: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null },
    weekly: { available: used !== null, remainingPercent: used === null ? null : 100 - used, usedPercent: used, resetsAt: null },
  });

  it("leads with the provider whose weekly allowance is most used, and ignores providers that report none or fail", async () => {
    const { busiestWeekly } = await import("./PlanUsage");
    expect(busiestWeekly({ providers: [provider("claude", true, 34), provider("codex", true, 61), provider("grok", false, 90), provider("kimi", true, null)] }))
      .toMatchObject({ provider: { id: "codex" }, used: 61 });
    expect(busiestWeekly({ providers: [provider("grok", false, 90)] })).toBeNull();
    expect(busiestWeekly(null)).toBeNull();
  });

  it("stands a plan's monthly budget in for the weekly figure when it has none", async () => {
    const { monthlySpend } = await import("./PlanUsage");
    const budget = { label: "Monthly spend", remainingPercent: 91, usedPercent: 9, resetsAt: null };
    expect(monthlySpend({ providers: [{ ...provider("claude", true, null), extra: [budget] }] })).toMatchObject({ provider: { id: "claude" }, budget });
    expect(monthlySpend({ providers: [{ ...provider("claude", true, 40), extra: [budget] }] })).toBeNull();
    expect(monthlySpend({ providers: [{ ...provider("claude", false, null), extra: [budget] }] })).toBeNull();
    expect(monthlySpend(null)).toBeNull();
  });
});
