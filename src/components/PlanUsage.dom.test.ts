// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { intlLocale, loadLocale, setLocale } from "@/lib/i18n";

const calls: Array<{ path: string; background: boolean }> = [];
let used = 32;
let reset: string | null = null;
let expired = false;
let driver = "claude";
let codexCredits: true | undefined;
let weeklyLeft: number | null = null;
let failing = false;
let cutShort = false;
let asleep = false;
let answer: ((value: unknown) => void) | null = null;

vi.mock("@/lib/cloud-power", async (actual) => ({
  ...await actual<typeof import("@/lib/cloud-power")>(),
  cloudAsleep: () => asleep,
}));

vi.mock("@/state/store", async (actual) => ({
  ...await actual<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: { background?: boolean }) => {
    calls.push({ path, background: Boolean(init?.background) });
    if (asleep && init?.background) throw new Error("My Cloud is asleep");
    if (failing) throw new Error("Could not read the limits.");
    if (cutShort) return {};
    if (path.includes("refresh=1")) await new Promise((resolve) => { answer = resolve; });
    return {
      fetchedAt: new Date().toISOString(),
      providers: [{
        id: driver, name: driver === "codex" ? "ChatGPT plan" : "Claude", driver, plan: "Pro", ok: !expired, error: expired ? "claude_access_expired" : null, extra: [],
        codexCredits,
        fiveHour: { available: true, remainingPercent: 100 - used, usedPercent: used, resetsAt: reset },
        weekly: { available: weeklyLeft !== null, remainingPercent: weeklyLeft, usedPercent: weeklyLeft === null ? null : 100 - weeklyLeft, resetsAt: null },
      }],
    };
  }),
}));

const { PlanUsage, PLAN_USAGE_REFRESH_MS } = await import("./PlanUsage");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
let visibility: DocumentVisibilityState = "visible";

const mount = async () => {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(PlanUsage)); });
};
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const show = async (next: DocumentVisibilityState) => {
  visibility = next;
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
};
const meter = () => host.querySelector('[role="meter"]')?.getAttribute("aria-valuenow");
const refreshButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');

beforeEach(() => {
  expired = false;
  vi.useFakeTimers();
  setLocale("en");
  calls.length = 0;
  used = 32;
  reset = null;
  weeklyLeft = null;
  driver = "claude";
  codexCredits = undefined;
  failing = false;
  cutShort = false;
  asleep = false;
  answer = null;
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  vi.useRealTimers();
});

it("reads the limits again every 5 minutes while they are on screen, as a quiet background read", async () => {
  await mount();
  expect(calls).toEqual([{ path: "/api/plan-usage", background: false }]);
  expect(meter()).toBe("32");

  used = 57;
  await tick(PLAN_USAGE_REFRESH_MS - 60_000);
  expect(calls).toHaveLength(1);
  await tick(60_000);
  expect(calls).toEqual([{ path: "/api/plan-usage", background: false }, { path: "/api/plan-usage", background: true }]);
  expect(meter()).toBe("57");
  expect(refreshButton()?.disabled).toBe(false);

  await tick(PLAN_USAGE_REFRESH_MS);
  expect(calls).toHaveLength(3);
});

it("asks nothing while the window is hidden, and reads again as soon as it comes back", async () => {
  await mount();
  await show("hidden");
  await tick(3 * PLAN_USAGE_REFRESH_MS);
  expect(calls).toHaveLength(1);

  used = 80;
  await show("visible");
  expect(calls).toEqual([{ path: "/api/plan-usage", background: false }, { path: "/api/plan-usage", background: true }]);
  expect(meter()).toBe("80");

  await show("hidden");
  await show("visible");
  expect(calls).toHaveLength(2);
});

it("keeps the last numbers and shows the error when a background read fails, and clears it on the next good read", async () => {
  await mount();
  failing = true;
  await tick(PLAN_USAGE_REFRESH_MS);
  expect(meter()).toBe("32");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not read the limits.");

  failing = false;
  used = 40;
  await tick(PLAN_USAGE_REFRESH_MS);
  expect(meter()).toBe("40");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("keeps the last numbers and shows an error when a background read comes back without the report", async () => {
  await mount();
  cutShort = true;
  await tick(PLAN_USAGE_REFRESH_MS);
  expect(meter()).toBe("32");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't load plan usage. Try again in a moment.");

  cutShort = false;
  used = 45;
  await tick(PLAN_USAGE_REFRESH_MS);
  expect(meter()).toBe("45");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("keeps the last numbers without an error while a sleeping Cloud refuses the background read, and reads soon after it wakes", async () => {
  await mount();
  asleep = true;
  await tick(PLAN_USAGE_REFRESH_MS);
  expect(calls).toHaveLength(2);
  expect(meter()).toBe("32");
  expect(host.querySelector('[role="alert"]')).toBeNull();

  asleep = false;
  used = 45;
  await tick(30_000);
  expect(calls).toHaveLength(3);
  expect(meter()).toBe("45");
});

it("reads again when the window gets the focus back, at most once per 45 seconds", async () => {
  await mount();
  await tick(60_000);
  used = 50;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(calls).toHaveLength(2);
  expect(meter()).toBe("50");
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(calls).toHaveLength(2);
});

it("never lets a background read replace a Refresh the person pressed, and keeps the spinner until it answers", async () => {
  await mount();
  await tick(60_000);
  await act(async () => { refreshButton()!.click(); });
  expect(calls.at(-1)).toEqual({ path: "/api/plan-usage?refresh=1&manual=1", background: false });
  expect(refreshButton()?.disabled).toBe(true);

  await show("hidden");
  await show("visible");
  await tick(PLAN_USAGE_REFRESH_MS);
  expect(calls).toHaveLength(2);
  expect(refreshButton()?.disabled).toBe(true);

  used = 70;
  await act(async () => { answer!(undefined); });
  expect(meter()).toBe("70");
  expect(refreshButton()?.disabled).toBe(false);
});

it("explains how to retry when Claude access stays expired", async () => {
  expired = true;
  await mount();
  expect(host.textContent).toContain("Open Claude Code, then refresh usage again.");
});

it("pairs both percentages with the local reset date and time", async () => {
  vi.setSystemTime(new Date("2026-12-17T22:30:00Z"));
  reset = "2026-12-18T00:15:00Z";
  used = 0;
  await mount();
  expect(host.textContent).toContain("0% used · 100% left");
  expect(host.textContent).toContain("1h 45m");
  const stamp = host.querySelector("time");
  expect(stamp?.dateTime).toBe(reset);
  expect(stamp?.textContent).toBe(new Date(reset).toLocaleString(intlLocale(), { dateStyle: "medium", timeStyle: "short" }));
  expect(meter()).toBe("0");
});

it("formats the reset in the selected app language", async () => {
  await loadLocale("de");
  try {
    reset = new Date(Date.now() + 3_600_000).toISOString();
    await mount();
    expect(host.querySelector("time")?.textContent).toBe(new Date(reset).toLocaleString("de", { dateStyle: "medium", timeStyle: "short" }));
  } finally {
    setLocale("en");
  }
});

it("keeps rounded percentages complementary and ignores malformed reset dates", async () => {
  used = 32.5;
  reset = "not a date";
  await mount();
  expect(host.textContent).toContain("33% used · 67% left");
  expect(host.querySelector("time")).toBeNull();
  expect(meter()).toBe("33");
});

it("draws weekly allowance outside five-hour allowance and updates both on refresh", async () => {
  weeklyLeft = 20;
  used = 50;
  await mount();
  const arc = (name: string) => host.querySelector(`[data-plan-ring="${name}"] [stroke-dasharray]`);
  const weekly = arc("weekly");
  const short = arc("fiveHour");
  expect(weekly?.getAttribute("stroke-dasharray")).toBe("20 100");
  expect(short?.getAttribute("stroke-dasharray")).toBe("50 100");
  expect(Number(weekly?.getAttribute("r"))).toBeGreaterThan(Number(short?.getAttribute("r")));
  expect(weekly?.closest(".text-warning")).toBeTruthy();
  expect(short?.closest(".text-success")).toBeTruthy();
  expect(host.querySelector('[role="meter"][aria-label="Weekly"]')?.getAttribute("aria-valuetext")).toBe("80% used · 20% left");

  weeklyLeft = 100;
  used = 81;
  await tick(PLAN_USAGE_REFRESH_MS);
  expect(arc("weekly")?.getAttribute("stroke-dasharray")).toBe("100 100");
  expect(arc("fiveHour")?.getAttribute("stroke-dasharray")).toBe("19 100");
  expect(arc("fiveHour")?.closest(".text-danger")).toBeTruthy();
  expect(host.textContent).toContain("19% left");
});

it("distinguishes an exhausted window from an unreported one", async () => {
  used = 100;
  await mount();
  expect(host.querySelector('[data-plan-ring="weekly"]')).toBeNull();
  const ring = host.querySelector('[data-plan-ring="fiveHour"]');
  expect(ring?.classList.contains("text-danger")).toBe(true);
  expect(ring?.querySelector("[stroke-dasharray]")).toBeNull();
  expect(host.textContent).toContain("0% left");
  expect(host.textContent).toContain("Not reported by this plan");
});

it("shows available credits alongside exhausted Codex windows and drops the label on refresh", async () => {
  used = 100;
  weeklyLeft = 0;
  driver = "codex";
  codexCredits = true;
  await mount();
  expect(host.textContent).toContain("Credits available");
  expect(host.textContent?.match(/0% left/g)).toHaveLength(2);

  codexCredits = undefined;
  await tick(PLAN_USAGE_REFRESH_MS);
  expect(host.textContent).not.toContain("Credits available");
});

it("ignores the Codex credit flag on other providers", async () => {
  codexCredits = true;
  await mount();
  expect(host.textContent).not.toContain("Credits available");
});
