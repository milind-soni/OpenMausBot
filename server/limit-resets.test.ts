import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { codexLimitResetsAt } from "./drivers/codex-errors.ts";
import { engineLabel, engineLimitFromUsage, LimitResetClock, nearLimitNote, UNNAMED_LIMIT_MS } from "./limit-resets.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { parseAntigravityUsage, parseClaudeUsage, parseCodexUsage, parseOpenCodeUsage, planAccountsFromInstances, type PlanProviderRow, type PlanUsageReport, type PlanWindows } from "./plan-usage.ts";

const NOW = Date.parse("2026-10-19T10:00:00Z");
const HOUR = 3_600_000;
/** Past this after its time, a hold is forgotten. */
const REFUSAL_GRACE_FOR_TEST = 10 * 60_000 + 1;
const iso = (at: number) => new Date(at).toISOString();

/** A plan-usage row for one driver, named as the usage panel names it. */
function row(id: string, driver: PlanProviderRow["driver"], windows: PlanWindows): PlanProviderRow {
  const name = driver === "claude" ? "Claude" : driver === "codex" ? "Codex" : driver === "opencode" ? "OpenCode" : "Grok";
  return { id, name, driver, ok: true, error: null, ...windows };
}
/** As the Claude usage endpoint answers (utilization, resets_at). */
const claude = (fiveHour: [number, number | null], weekly: [number, number | null]) => row("claude", "claude", parseClaudeUsage({
  five_hour: { utilization: fiveHour[0], resets_at: fiveHour[1] === null ? null : iso(fiveHour[1]) },
  seven_day: { utilization: weekly[0], resets_at: weekly[1] === null ? null : iso(weekly[1]) },
}));
/** As `codex app-server` answers account/rateLimits/read (usedPercent, resetsAt in epoch seconds, window length). */
const codex = (primary: [number, number], secondary: [number, number]) => row("codex", "codex", parseCodexUsage({
  rateLimits: {
    planType: "plus",
    primary: { usedPercent: primary[0], windowDurationMins: 300, resetsAt: Math.floor(primary[1] / 1000) },
    secondary: { usedPercent: secondary[0], windowDurationMins: 7 * 1440, resetsAt: Math.floor(secondary[1] / 1000) },
  },
}));
const report = (...providers: PlanProviderRow[]): PlanUsageReport => ({ fetchedAt: iso(NOW), providers });

describe("a Claude account's usage", () => {
  it("reaches the app's limits for a Claude instance with no setting, beside the other engines", () => {
    const accounts = planAccountsFromInstances({ claude: { driver: "claudeAgent" }, codex: { driver: "codex" } });
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => NOW });
    instance.noteUsage(report(claude([38, NOW + 2 * HOUR], [12, NOW + 50 * HOUR]), codex([20, NOW + HOUR], [5, NOW + 90 * HOUR])));
    expect(instance.report().engines.map((limit) => [limit.engine, limit.usedPercent])).toEqual([["claude", 38], ["codex", 20]]);
  });

  it("stops a full reading from holding it once its config sets usageMeter to false, and keeps a refusal's hold", () => {
    const account = { id: "claude", name: "Claude", driver: "claude" as const, environment: {} };
    let accounts: Array<typeof account & { noUsage?: true }> = [account];
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => NOW });
    const full = report(claude([100, NOW + 2 * HOUR], [40, NOW + 50 * HOUR]));
    instance.noteUsage(full);
    expect(instance.blockedUntil("claude")).toBe(NOW + 2 * HOUR);
    accounts = [{ ...account, noUsage: true }];
    expect(instance.blockedUntil("claude")).toBeNull();
    instance.noteUsage(full);
    expect(instance.blockedUntil("claude")).toBeNull();
    expect(instance.report().engines).toEqual([]);
    instance.noteRefusal("claude", NOW + HOUR);
    expect(instance.blockedUntil("claude")).toBe(NOW + HOUR);
  });
});

describe("engineLimitFromUsage", () => {
  it("takes Claude's fullest window and its reset when nothing is at the limit", () => {
    expect(engineLimitFromUsage(claude([92, NOW + 2 * HOUR], [40, NOW + 50 * HOUR]))).toEqual({
      engine: "claude", name: "Claude", driver: "claude", window: "5-hour", usedPercent: 92, resetsAt: NOW + 2 * HOUR, blocked: false,
      windows: [{ window: "5-hour", usedPercent: 92, resetsAt: NOW + 2 * HOUR }, { window: "weekly", usedPercent: 40, resetsAt: NOW + 50 * HOUR }],
    });
    expect(engineLimitFromUsage(claude([10, NOW + 2 * HOUR], [95, NOW + 50 * HOUR]))).toMatchObject({ window: "weekly", usedPercent: 95, resetsAt: NOW + 50 * HOUR });
  });

  it("reads OpenCode Go's rolling and weekly allowance for its marker", () => {
    const opencode = row("opencodeGo", "opencode", parseOpenCodeUsage({
      usage: {
        rolling: { percent: 30, resetsAt: iso(NOW + 3 * HOUR) },
        weekly: { percent: 55, resetsAt: iso(NOW + 4 * 24 * HOUR) },
        monthly: { percent: 20, resetsAt: iso(NOW + 20 * 24 * HOUR) },
      },
    }));
    expect(engineLimitFromUsage(opencode)).toMatchObject({
      engine: "opencodeGo", name: "OpenCode", driver: "opencode", window: "weekly", usedPercent: 55, resetsAt: NOW + 4 * 24 * HOUR, blocked: false,
    });
    expect(engineLimitFromUsage(opencode)?.windows?.map((window) => window.window)).toEqual(["5-hour", "weekly"]);
  });

  it("waits for the latest reset of every window at its limit, and knows no time when one has none", () => {
    expect(engineLimitFromUsage(claude([100, NOW + 2 * HOUR], [60, NOW + 50 * HOUR]))).toMatchObject({ blocked: true, window: "5-hour", resetsAt: NOW + 2 * HOUR });
    expect(engineLimitFromUsage(claude([100, NOW + 2 * HOUR], [100, NOW + 50 * HOUR]))).toMatchObject({ blocked: true, window: "weekly", resetsAt: NOW + 50 * HOUR });
    expect(engineLimitFromUsage(claude([100, null], [20, NOW + 50 * HOUR]))).toMatchObject({ blocked: true, resetsAt: null });
  });

  it("does not hold Claude at a full window while its paid extra usage has room", () => {
    const withCredit = (fiveHour: number, extra: Record<string, unknown>, spend?: Record<string, unknown>) => row("claude", "claude", parseClaudeUsage({
      five_hour: { utilization: fiveHour, resets_at: iso(NOW + 2 * HOUR) },
      seven_day: { utilization: 60, resets_at: iso(NOW + 50 * HOUR) },
      extra_usage: extra,
      ...(spend ? { spend } : {}),
    }));
    const room = { is_enabled: true, used_credits: 1_200, monthly_limit: 5_000, utilization: 24, currency: "USD" };
    expect(engineLimitFromUsage(withCredit(100, room))).toMatchObject({ blocked: false, window: "5-hour", usedPercent: 100, resetsAt: NOW + 2 * HOUR });
    expect(engineLimitFromUsage(withCredit(100, { is_enabled: true, utilization: 40 }))).toMatchObject({ blocked: false });
    const spendRoom = { enabled: true, used: { amount_minor: 100, currency: "USD", exponent: 2 }, limit: { amount_minor: 1_000, currency: "USD", exponent: 2 } };
    expect(engineLimitFromUsage(withCredit(100, { is_enabled: false }, spendRoom))).toMatchObject({ blocked: false });
    // Extra usage that is off or used up still holds, as before.
    expect(engineLimitFromUsage(withCredit(100, { ...room, is_enabled: false }))).toMatchObject({ blocked: true, resetsAt: NOW + 2 * HOUR });
    expect(engineLimitFromUsage(withCredit(100, { ...room, used_credits: 5_000, utilization: 100 }))).toMatchObject({ blocked: true });
    expect(engineLimitFromUsage(withCredit(92, room))).toMatchObject({ blocked: false, usedPercent: 92 });
  });

  it("reads Codex's primary and secondary windows by their length", () => {
    expect(engineLimitFromUsage(codex([100, NOW + HOUR], [50, NOW + 90 * HOUR]))).toMatchObject({
      engine: "codex", driver: "codex", blocked: true, window: "5-hour", resetsAt: Math.floor((NOW + HOUR) / 1000) * 1000,
    });
    expect(engineLimitFromUsage(codex([10, NOW + HOUR], [97, NOW + 90 * HOUR]))).toMatchObject({ blocked: false, window: "weekly", usedPercent: 97 });
  });

  it("does not hold Codex at a full window while its ChatGPT credits can pay for more", () => {
    const withCredits = (credits: unknown) => row("codex", "codex", parseCodexUsage({
      rateLimits: {
        planType: "plus",
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor((NOW + HOUR) / 1000) },
        secondary: { usedPercent: 50, windowDurationMins: 7 * 1440, resetsAt: Math.floor((NOW + 90 * HOUR) / 1000) },
        ...(credits === undefined ? {} : { credits }),
      },
    }));
    const resetsAt = Math.floor((NOW + HOUR) / 1000) * 1000;
    expect(engineLimitFromUsage(withCredits({ hasCredits: true, unlimited: false, balance: "12.50" }))).toMatchObject({ blocked: false, window: "5-hour", usedPercent: 100, resetsAt });
    expect(engineLimitFromUsage(withCredits({ hasCredits: false, unlimited: true, balance: null }))).toMatchObject({ blocked: false, usedPercent: 100 });
    expect(engineLimitFromUsage(withCredits({ hasCredits: false, unlimited: false, balance: "0" }))).toMatchObject({ blocked: true, resetsAt });
    expect(engineLimitFromUsage(withCredits({ hasCredits: true, unlimited: false, balance: "0" }))).toMatchObject({ blocked: true });
    for (const odd of [undefined, null, "yes", 1, [], {}, { hasCredits: "true", unlimited: 1 }, { hasCredits: null, unlimited: null }]) {
      expect(engineLimitFromUsage(withCredits(odd))).toMatchObject({ blocked: true, resetsAt });
    }
  });

  it("holds Claude at a full window as before, whatever credits fields it carries", () => {
    const claudeFull = row("claude", "claude", { ...parseClaudeUsage({ five_hour: { utilization: 100, resets_at: iso(NOW + 2 * HOUR) } }), codexCredits: true });
    expect(engineLimitFromUsage(claudeFull)).toMatchObject({ blocked: true });
  });

  it("has nothing to say for a row that could not be read, and no time for a row without windows", () => {
    expect(engineLimitFromUsage({ ...claude([1, NOW], [1, NOW]), ok: false, error: "Sign in again in Claude" })).toBeNull();
    expect(engineLimitFromUsage(row("claude", "claude", parseClaudeUsage({})))).toMatchObject({ usedPercent: null, resetsAt: null, blocked: false, windows: [] });
  });

  it("lists every window it read beside the one that decides, so the app can show both", () => {
    expect(engineLimitFromUsage(claude([100, NOW + 2 * HOUR], [60, NOW + 50 * HOUR]))?.windows).toEqual([
      { window: "5-hour", usedPercent: 100, resetsAt: NOW + 2 * HOUR }, { window: "weekly", usedPercent: 60, resetsAt: NOW + 50 * HOUR },
    ]);
    const weeklyOnly = row("claude", "claude", parseClaudeUsage({ seven_day: { utilization: 30, resets_at: null } }));
    expect(engineLimitFromUsage(weeklyOnly)).toMatchObject({ window: "weekly", windows: [{ window: "weekly", usedPercent: 30, resetsAt: null }] });
  });
});

describe("LimitResetClock", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.OMB_TEST_PLAN_USAGE_FILE;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const accounts = [{ id: "claude", name: "Claude", driver: "claude" as const, environment: {} }];
  const clock = (options: Partial<ConstructorParameters<typeof LimitResetClock>[0]> = {}) => {
    let now = NOW;
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => now, ...options });
    return { instance, at: (next: number) => { now = next; } };
  };

  it("derives the reset from usage, and recomputes when usage moves it", () => {
    const changed = vi.fn();
    const { instance } = clock({ onChange: changed });
    expect(instance.resetAt("claude")).toBeNull();
    instance.noteUsage(report(claude([95, NOW + 2 * HOUR], [10, NOW + 90 * HOUR])));
    expect(instance.resetAt("claude")).toBe(NOW + 2 * HOUR);
    instance.noteUsage(report(claude([96, NOW + 3 * HOUR], [10, NOW + 90 * HOUR])));
    expect(instance.resetAt("claude")).toBe(NOW + 3 * HOUR);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("trusts a refusal's own reset over the fullest window, unless usage shows a later window at its limit", () => {
    const { instance, at } = clock();
    instance.noteUsage(report(claude([80, NOW + 4 * HOUR], [60, NOW + 90 * HOUR])));
    instance.noteRefusal("claude", NOW + HOUR);
    expect(instance.resetAt("claude")).toBe(NOW + HOUR);
    expect(instance.blockedUntil("claude")).toBe(NOW + HOUR);
    instance.noteUsage(report(claude([100, NOW + HOUR], [100, NOW + 90 * HOUR])));
    expect(instance.resetAt("claude")).toBe(NOW + 90 * HOUR);
    at(NOW + 91 * HOUR);
    expect(instance.blockedUntil("claude")).toBeNull();
  });

  it("keeps a passed refusal briefly, then forgets it", () => {
    const { instance, at } = clock();
    instance.noteRefusal("claude", NOW + HOUR);
    at(NOW + HOUR + 60_000);
    expect(instance.blockedUntil("claude")).toBeNull();
    expect(instance.resetAt("claude")).toBe(NOW + HOUR);
    at(NOW + 2 * HOUR);
    expect(instance.resetAt("claude")).toBeNull();
  });

  it("blocks Codex only until its reset minute ends when it refuses within that minute", () => {
    const minute = new Date(2026, 9, 19, 17, 23, 0).getTime();
    const { instance, at } = clock();
    at(minute + 20_000);
    instance.noteRefusal("codex", codexLimitResetsAt("You've hit your usage limit. Try again at 5:23 PM.", minute + 20_000));
    expect(instance.blockedUntil("codex")).toBe(minute + 59_999);
    at(minute + 60_000);
    expect(instance.blockedUntil("codex")).toBeNull();
  });

  it("ignores a refusal that names no engine, and holds one that names no reset or a time already past", () => {
    const { instance } = clock();
    instance.noteRefusal(undefined, NOW + HOUR);
    expect(instance.report().engines, "no engine, nothing held").toEqual([]);
    instance.noteRefusal("claude", undefined);
    instance.noteRefusal("codex", NOW - 1);
    expect(instance.blockedUntil("claude")).toBe(NOW + UNNAMED_LIMIT_MS);
    expect(instance.blockedUntil("codex")).toBe(NOW + UNNAMED_LIMIT_MS);
    expect(instance.report().engines.map((limit) => limit.resetsAt), "a guess is never shown as a reset").toEqual([null, null]);
  });

  it("reports a refused engine as blocked even before its usage was read", () => {
    const { instance } = clock();
    instance.noteRefusal("claude", NOW + HOUR);
    expect(instance.report().engines).toEqual([expect.objectContaining({ engine: "claude", name: "Claude", blocked: true, usedPercent: 100, resetsAt: NOW + HOUR })]);
  });

  it("keeps every window it read while a refusal holds the engine", async () => {
    const { instance } = clock({ loadUsage: async () => report(claude([70, NOW + 2 * HOUR], [20, NOW + 90 * HOUR])) });
    await instance.refresh(true);
    instance.noteRefusal("claude", NOW + HOUR);
    expect(instance.limit("claude")).toMatchObject({ blocked: true, window: "5-hour", resetsAt: NOW + HOUR, windows: [
      { window: "5-hour", usedPercent: 70, resetsAt: NOW + 2 * HOUR }, { window: "weekly", usedPercent: 20, resetsAt: NOW + 90 * HOUR },
    ] });
  });

  it("reads usage at most once while it is fresh, and through the test fixture file when one is set", async () => {
    const load = vi.fn(async () => report(claude([50, NOW + HOUR], [5, NOW + 90 * HOUR])));
    const { instance, at } = clock({ loadUsage: load });
    await Promise.all([instance.ensureFresh(), instance.ensureFresh()]);
    await instance.ensureFresh();
    expect(load).toHaveBeenCalledTimes(1);
    at(NOW + 10 * 60_000);
    await instance.ensureFresh();
    expect(load).toHaveBeenCalledTimes(2);

    const dir = mkdtempSync(join(tmpdir(), "omb-limit-fixture-"));
    dirs.push(dir);
    process.env.OMB_TEST_PLAN_USAGE_FILE = join(dir, "usage.json");
    writeFileSync(process.env.OMB_TEST_PLAN_USAGE_FILE, JSON.stringify(report(claude([91, NOW + 5 * HOUR], [1, NOW + 90 * HOUR]))));
    const fixture = clock().instance;
    await fixture.refresh(true);
    expect(fixture.limit("claude")).toMatchObject({ usedPercent: 91, resetsAt: NOW + 5 * HOUR });
  });

  it("keeps the last reading through a failed read, for an hour at most and only until one of its windows resets", async () => {
    const failed: PlanProviderRow = { ...claude([0, null], [0, null]), ok: false, error: "Claude's usage could not be reached",
      fiveHour: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null }, weekly: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null } };
    let next = report(claude([38, NOW + 3 * HOUR], [12, NOW + 90 * HOUR]));
    const { instance, at } = clock({ loadUsage: async () => next });
    await instance.refresh(true);
    expect(instance.limit("claude")).toMatchObject({ usedPercent: 38 });
    expect(instance.limit("claude")?.checkedAt).toBeUndefined();

    next = report(failed);
    at(NOW + 10 * 60_000);
    await instance.refresh(true);
    expect(instance.report().checkedAt).toBe(NOW + 10 * 60_000);
    expect(instance.limit("claude")).toMatchObject({ usedPercent: 38, window: "5-hour", checkedAt: NOW, windows: [
      { window: "5-hour", usedPercent: 38, resetsAt: NOW + 3 * HOUR }, { window: "weekly", usedPercent: 12, resetsAt: NOW + 90 * HOUR },
    ] });
    at(NOW + HOUR);
    await instance.refresh(true);
    expect(instance.limit("claude")).toMatchObject({ usedPercent: 38, checkedAt: NOW });
    at(NOW + HOUR + 60_000);
    await instance.refresh(true);
    expect(instance.report().engines).toEqual([]);

    next = report(claude([100, NOW + 2 * HOUR], [12, NOW + 90 * HOUR]));
    await instance.refresh(true);
    expect(instance.limit("claude")).toMatchObject({ usedPercent: 100, blocked: true });
    expect(instance.blockedUntil("claude")).toBe(NOW + 2 * HOUR);
    next = report(failed);
    await instance.refresh(true);
    expect(instance.limit("claude")).toMatchObject({ usedPercent: 100, blocked: false, checkedAt: NOW + HOUR + 60_000 });
    // Shown only: a kept reading never holds the engine, as before.
    expect(instance.blockedUntil("claude")).toBeNull();
    next = report(failed);
    at(NOW + 2 * HOUR);
    await instance.refresh(true);
    expect(instance.report().engines).toEqual([]);
  });

  it("drops an engine whose account is no longer read, failed read or not", async () => {
    let current: Array<(typeof accounts)[number] & { noUsage?: true }> = accounts;
    let next = report(claude([38, NOW + 3 * HOUR], [12, NOW + 90 * HOUR]));
    const instance = new LimitResetClock({ accounts: () => current, now: () => NOW, loadUsage: async () => next });
    await instance.refresh(true);
    next = report();
    await instance.refresh(true);
    expect(instance.report().engines).toEqual([]);
    next = report(claude([38, NOW + 3 * HOUR], [12, NOW + 90 * HOUR]));
    await instance.refresh(true);
    current = [{ ...accounts[0]!, noUsage: true }];
    expect(instance.report().engines).toEqual([]);
  });

  it("reads usage once an account is added after a refresh that had none", async () => {
    const load = vi.fn(async () => report(claude([50, NOW + HOUR], [5, NOW + 90 * HOUR])));
    let current: typeof accounts = [];
    const instance = new LimitResetClock({ accounts: () => current, now: () => NOW, loadUsage: load });
    await instance.refresh(true);
    current = accounts;
    await instance.refresh(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

});

describe("an Antigravity account's usage", () => {
  const antigravity = (fiveHourLeft: number, weeklyLeft: number) => row("antigravity", "antigravity", parseAntigravityUsage({ command: { data: { groups: [
    { name: "Gemini", buckets: [{ window: "5h", remaining_fraction: fiveHourLeft, reset_time: iso(NOW + 2 * HOUR) }, { window: "weekly", remaining_fraction: weeklyLeft, reset_time: iso(NOW + 90 * HOUR) }] },
  ] } } }));

  it("is read and shown like the others, but never holds the engine: only the runtime's own refusal does", async () => {
    const accounts = planAccountsFromInstances({ claude: { driver: "claudeAgent" }, antigravity: { driver: "antigravityAgent" } });
    expect(accounts.map((account) => account.id)).toEqual(["claude", "antigravity"]);
    const load = vi.fn(async (_asked: Array<{ id: string }>) => report(claude([50, NOW + HOUR], [5, NOW + 90 * HOUR]), antigravity(0, 0.5)));
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => NOW, loadUsage: load });
    await instance.refresh(true);
    expect(load.mock.calls.map(([asked]) => asked.map((account) => account.id))).toEqual([["claude", "antigravity"]]);
    expect(instance.limit("antigravity")).toMatchObject({ driver: "antigravity", meter: "Gemini", window: "5-hour", usedPercent: 100, resetsAt: NOW + 2 * HOUR, blocked: false,
      windows: [{ window: "5-hour", usedPercent: 100, resetsAt: NOW + 2 * HOUR }, { window: "weekly", usedPercent: 50, resetsAt: NOW + 90 * HOUR }] });
    expect(instance.blockedUntil("antigravity")).toBeNull();
    expect(instance.resetAt("antigravity")).toBeNull();
    expect(nearLimitNote(instance.limit("antigravity"), "Antigravity", "UTC")).toBe("");
    instance.noteRefusal("antigravity", NOW + 5 * HOUR);
    expect(instance.blockedUntil("antigravity")).toBe(NOW + 5 * HOUR);
    expect(instance.limit("antigravity")).toMatchObject({ blocked: true, held: true, resetsAt: NOW + 5 * HOUR });
    // A refusal holds the whole engine, so its row is the engine's own and carries no meter.
    expect(instance.limit("antigravity")?.meter).toBeUndefined();
  });

  it("names the group each window came from and keeps every group's buckets when another group than Gemini is tightest", () => {
    const limit = engineLimitFromUsage(row("antigravity", "antigravity", parseAntigravityUsage({ command: { data: { groups: [
      { name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.9, reset_time: iso(NOW + 2 * HOUR) }, { window: "weekly", remaining_fraction: 0.4, reset_time: iso(NOW + 90 * HOUR) }] },
      { name: "Other Models", buckets: [{ window: "5h", remaining_fraction: 0.1, reset_time: iso(NOW + 3 * HOUR) }, { window: "weekly", remaining_fraction: 0.8, reset_time: iso(NOW + 80 * HOUR) }] },
    ] } } })));
    expect(limit).toMatchObject({ meter: "Other Models", window: "5-hour", usedPercent: 90, resetsAt: NOW + 3 * HOUR, blocked: false, windows: [
      { window: "5-hour", usedPercent: 10, resetsAt: NOW + 2 * HOUR, meter: "Gemini Models" },
      { window: "weekly", usedPercent: 60, resetsAt: NOW + 90 * HOUR, meter: "Gemini Models" },
      { window: "5-hour", usedPercent: 90, resetsAt: NOW + 3 * HOUR, meter: "Other Models" },
      { window: "weekly", usedPercent: 20, resetsAt: NOW + 80 * HOUR, meter: "Other Models" },
    ] });
    expect(nearLimitNote(limit!, "Antigravity", "UTC")).toBe("");
  });

  it("keeps an exhausted Claude and GPT bucket from hiding Gemini's remaining quota", () => {
    const limit = engineLimitFromUsage(row("antigravity", "antigravity", parseAntigravityUsage({ command: { data: { groups: [
      { name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.863, reset_time: iso(NOW + 2 * HOUR) }, { window: "weekly", remaining_fraction: 0.5, reset_time: iso(NOW + 90 * HOUR) }] },
      { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0.8, reset_time: iso(NOW + 3 * HOUR) }, { window: "weekly", remaining_fraction: 0, reset_time: iso(NOW + 4 * HOUR) }] },
    ] } } })));
    expect(limit).toMatchObject({ meter: "Claude and GPT models", window: "weekly", usedPercent: 100, resetsAt: NOW + 4 * HOUR, blocked: false });
    expect(limit!.windows).toHaveLength(4);
    expect(limit!.windows![0]).toMatchObject({ window: "5-hour", resetsAt: NOW + 2 * HOUR, meter: "Gemini Models" });
    expect(limit!.windows![0]!.usedPercent).toBeCloseTo(13.7, 5);
    expect(limit!.windows![3]).toEqual({ window: "weekly", usedPercent: 100, resetsAt: NOW + 4 * HOUR, meter: "Claude and GPT models" });
  });

  it("does not mix reset times between Antigravity allowances when both are at their limit", () => {
    const bothFull = (geminiReset: number | null, claudeReset: number | null) => engineLimitFromUsage(row("antigravity", "antigravity", parseAntigravityUsage({ command: { data: { groups: [
      { name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0, reset_time: geminiReset === null ? null : iso(geminiReset) }] },
      { name: "Claude and GPT models", buckets: [{ window: "weekly", remaining_fraction: 0, reset_time: claudeReset === null ? null : iso(claudeReset) }] },
    ] } } })));
    // The latest known reset of one meter decides, and the other meter's missing reset does not erase it.
    expect(bothFull(NOW + 2 * HOUR, NOW + 4 * HOUR)).toMatchObject({ meter: "Claude and GPT models", window: "weekly", resetsAt: NOW + 4 * HOUR, blocked: false });
    expect(bothFull(NOW + 2 * HOUR, null)).toMatchObject({ meter: "Gemini Models", window: "5-hour", resetsAt: NOW + 2 * HOUR, blocked: false });
    expect(bothFull(null, NOW + 4 * HOUR)).toMatchObject({ meter: "Claude and GPT models", window: "weekly", resetsAt: NOW + 4 * HOUR, blocked: false });
  });

  it("never ends a refusal's hold or sends a conversation back, however much room it shows", async () => {
    let usage = report(antigravity(0, 0.5));
    const accounts = planAccountsFromInstances({ antigravity: { driver: "antigravityAgent" } });
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => NOW, loadUsage: async () => usage });
    instance.noteRefusal("antigravity", NOW + 5 * HOUR);
    usage = { ...report(antigravity(1, 1)), fetchedAt: iso(NOW + 1) };
    await instance.refresh(true);
    expect(instance.blockedUntil("antigravity")).toBe(NOW + 5 * HOUR);
    expect(instance.roomSince("antigravity", undefined, NOW)).toBe(false);
  });

  it("is named Antigravity when the instance has no name of its own", () => {
    expect(engineLabel("antigravity", { driverKind: "antigravityAgent" })).toBe("Antigravity");
    expect(engineLabel("antigravity", { driverKind: "antigravityAgent", displayName: "Work Google" })).toBe("Work Google");
  });

  it("reads each Antigravity allowance's own exhausted reset time without blocking on the meter alone", async () => {
    const geminiWeekly = NOW + 96 * HOUR;
    const sharedFiveHour = NOW + 3 * HOUR;
    const sharedWeekly = NOW + 90 * HOUR;
    const accounts = planAccountsFromInstances({ antigravity: { driver: "antigravityAgent" } });
    const usage = report(row("antigravity", "antigravity", parseAntigravityUsage({ command: { data: { groups: [
      { name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.2, reset_time: iso(NOW + 2 * HOUR) }, { window: "weekly", remaining_fraction: 0, reset_time: iso(geminiWeekly) }] },
      { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0, reset_time: iso(sharedFiveHour) }, { window: "weekly", remaining_fraction: 0.31, reset_time: iso(sharedWeekly) }] },
    ] } } })));
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => NOW, loadUsage: async () => usage });
    await instance.refresh(true);
    expect(instance.blockedUntil("antigravity", "gemini-4-argon")).toBeNull();
    expect(instance.allowanceResetAt("antigravity", "gemini-4-argon"), "falls back to Gemini Models when no separate Argon meter exists").toBe(geminiWeekly);
    expect(instance.allowanceResetAt("antigravity", "gemini-3.8-pro")).toBe(geminiWeekly);
    expect(instance.allowanceResetAt("antigravity", "claude-sonnet-5-5"), "uses Claude & GPT's 5h reset, not Gemini's weekly reset").toBe(sharedFiveHour);
    expect(instance.allowanceResetAt("antigravity", "gpt-6")).toBe(sharedFiveHour);

    const separateArgon = NOW + 5 * HOUR;
    const split = report(row("antigravity", "antigravity", parseAntigravityUsage({ command: { data: { groups: [
      { name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: 0, reset_time: iso(geminiWeekly) }] },
      { name: "Gemini Argon models", buckets: [{ window: "5h", remaining_fraction: 0, reset_time: iso(separateArgon) }] },
      { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: iso(sharedFiveHour) }] },
    ] } } })));
    instance.noteUsage(split);
    expect(instance.allowanceResetAt("antigravity", "gemini-4-argon"), "prefers the dedicated Argon meter when present").toBe(separateArgon);
    expect(instance.allowanceResetAt("antigravity", "gemini-3.8-pro")).toBe(geminiWeekly);
    expect(instance.allowanceResetAt("antigravity", "claude-sonnet-5-5"), "returns null when that allowance still has room").toBeNull();
  });
});

describe("codexLimitResetsAt", () => {
  it("reads Codex's local clock time as today, and a full date as given", () => {
    const morning = new Date(2026, 9, 19, 9, 0, 0).getTime();
    const today = new Date(2026, 9, 19, 17, 23, 0).getTime();
    expect(codexLimitResetsAt("You've hit your usage limit. Upgrade to Pro or try again at 5:23 PM.", morning)).toBe(today);
    expect(codexLimitResetsAt("You've hit your usage limit for gpt-6.1-sol. Switch to another model now, or try again at Oct 17th, 2026 5:23 PM.", morning))
      .toBe(new Date(2026, 9, 17, 17, 23, 0).getTime());
  });

  it("reads a clock time whose minute has begun as the end of that minute, not tomorrow", () => {
    // Codex prints only the time when the reset is on its own date, and drops the seconds.
    const minute = new Date(2026, 9, 19, 17, 23, 0).getTime();
    const said = "You've hit your usage limit. Try again at 5:23 PM.";
    expect(codexLimitResetsAt(said, minute)).toBe(minute + 59_999);
    expect(codexLimitResetsAt(said, minute + 20_000)).toBe(minute + 59_999);
    expect(codexLimitResetsAt(said, minute + 90_000)).toBe(minute + 59_999);
  });

  // America/New_York repeats 1:00-1:59 AM on 2026-11-01 (05:00Z EDT, then 06:00Z EST).
  it("reads a clock time in the repeated hour after a DST change as the later one once the first has passed", () => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const said = (time: string) => `You've hit your usage limit. Try again at ${time}.`;
      // In the second 1:30 AM, a reset at 1:50 AM is the second 1:50 AM, 20 minutes away.
      expect(iso(codexLimitResetsAt(said("1:50 AM"), Date.parse("2026-11-01T06:30:00Z"))!)).toBe("2026-11-01T06:50:00.000Z");
      // In the first 1:40 AM, a reset 40 minutes away is printed as 1:20 AM.
      expect(iso(codexLimitResetsAt(said("1:20 AM"), Date.parse("2026-11-01T05:40:00Z"))!)).toBe("2026-11-01T06:20:00.000Z");
      // A time still ahead in the first hour stays there.
      expect(iso(codexLimitResetsAt(said("1:50 AM"), Date.parse("2026-11-01T05:30:00Z"))!)).toBe("2026-11-01T05:50:00.000Z");
    } finally {
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    }
  });

  it("names no time when Codex gives none or the words are not a usage limit", () => {
    expect(codexLimitResetsAt("You've hit your usage limit. Try again later.")).toBeUndefined();
    expect(codexLimitResetsAt("Please try again at 5:23 PM.")).toBeUndefined();
  });
});

describe("nearLimitNote", () => {
  it("tells the turn when its engine is at 90% or more, with the reset", () => {
    const limit = engineLimitFromUsage(claude([92, Date.UTC(2026, 9, 19, 15, 40)], [10, NOW + 90 * HOUR]))!;
    expect(nearLimitNote(limit, "Claude", "UTC")).toBe(" Claude's usage limit is 92% used; it resets Mon 3:40 PM (UTC).");
    expect(nearLimitNote({ ...limit, usedPercent: 89 }, "Claude", "UTC")).toBe("");
    expect(nearLimitNote(undefined, "Claude", "UTC")).toBe("");
  });
});

describe("LimitResetClock and the turns that follow a refusal", () => {
  const accounts = [{ id: "claude", name: "Claude", driver: "claude" as const, environment: {} }];
  const base = { eventId: "e", provider: "claudeAgent", createdAt: "2026-10-19T10:00:00Z" };
  const started = (threadId: string) => ({ ...base, threadId, type: "turn.started" }) as RuntimeEvent;
  const refused = (threadId: string, limitResetsAt?: number) => ({ ...base, threadId, type: "runtime.error", message: "You've hit your usage limit.", ...(limitResetsAt ? { limitResetsAt } : {}) }) as RuntimeEvent;
  const completed = (threadId: string, ok: boolean) => ({ ...base, threadId, type: "turn.completed", ok }) as RuntimeEvent;
  const clock = (onChange = vi.fn()) => ({ onChange, instance: new LimitResetClock({ accounts: () => accounts, now: () => NOW, onChange }) });

  it("ends the hold when a later turn on the same engine works, even after the engine's turn map forgot it", () => {
    const { instance, onChange } = clock();
    instance.noteRuntimeEvent("claude", started("t1"));
    instance.noteRuntimeEvent(undefined, refused("t1", NOW + 11 * 24 * HOUR));
    instance.noteRuntimeEvent(undefined, completed("t1", false));
    expect(instance.blockedUntil("claude")).toBe(NOW + 11 * 24 * HOUR);
    onChange.mockClear();
    instance.noteRuntimeEvent("claude", started("t2"));
    instance.noteRuntimeEvent(undefined, completed("t2", true));
    expect(instance.blockedUntil("claude")).toBeNull();
    expect(instance.report().engines).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("keeps the hold through a failed turn, a working turn on another engine, or a turn whose engine is unknown", () => {
    const { instance } = clock();
    instance.noteRuntimeEvent("claude", refused("t1", NOW + HOUR));
    instance.noteRuntimeEvent("claude", started("t2"));
    instance.noteRuntimeEvent(undefined, completed("t2", false));
    instance.noteRuntimeEvent("codex", started("t3"));
    instance.noteRuntimeEvent(undefined, completed("t3", true));
    instance.noteRuntimeEvent(undefined, completed("t4", true));
    expect(instance.blockedUntil("claude")).toBe(NOW + HOUR);
  });

  it("holds an engine an hour when its refusal names no reset, without needing the driver's limit flag", () => {
    const { instance } = clock();
    instance.noteRuntimeEvent("claude", started("t1"));
    instance.noteRuntimeEvent(undefined, refused("t1"));
    expect(instance.blockedUntil("claude"), "a refusal with no reset still holds the engine").toBe(NOW + UNNAMED_LIMIT_MS);
    expect(instance.resetAt("claude"), "a guess is no reset time").toBeNull();
  });

  it("holds nothing for a failed turn that is no usage limit", () => {
    const { instance } = clock();
    instance.noteRuntimeEvent("claude", started("t1"));
    instance.noteRuntimeEvent(undefined, { ...base, threadId: "t1", type: "runtime.error", message: "The tool returned no output." } as RuntimeEvent);
    expect(instance.blockedUntil("claude")).toBeNull();
  });

  it("holds an engine an hour when its own limit names no reset, never showing that guess as a reset, until one is named or a turn works", () => {
    let now = NOW;
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => now });
    const limited = (threadId: string) => ({ ...refused(threadId), limit: "engine" }) as RuntimeEvent;
    instance.noteRuntimeEvent("claude", started("t1"));
    instance.noteRuntimeEvent(undefined, limited("t1"));
    expect(instance.blockedUntil("claude")).toBe(NOW + UNNAMED_LIMIT_MS);
    expect(instance.resetAt("claude"), "a guess is no reset time").toBeNull();
    expect(instance.report().engines).toEqual([expect.objectContaining({ engine: "claude", blocked: true, resetsAt: null })]);
    instance.noteRefusal("claude", NOW + 3 * HOUR);
    expect(instance.resetAt("claude"), "a reset the engine names replaces the guess").toBe(NOW + 3 * HOUR);
    instance.noteLimit("claude", undefined);
    expect(instance.blockedUntil("claude"), "and a refusal naming none never shortens it").toBe(NOW + 3 * HOUR);
    instance.noteRuntimeEvent("claude", started("t2"));
    instance.noteRuntimeEvent(undefined, completed("t2", true));
    expect(instance.blockedUntil("claude")).toBeNull();

    instance.noteLimit("claude", undefined);
    now = NOW + UNNAMED_LIMIT_MS + 1;
    expect(instance.blockedUntil("claude"), "the guess runs out on its own").toBeNull();
  });

  it("keeps a refusal's hold through a restart, so a new conversation does not go to the limited engine first", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-limit-holds-"));
    try {
      const file = join(dir, "limit-holds.json");
      let now = NOW;
      const boot = () => new LimitResetClock({ accounts: () => accounts, now: () => now, file });
      const first = boot();
      first.noteRuntimeEvent("claude", started("t1"));
      first.noteRuntimeEvent(undefined, { ...refused("t1", NOW + 50 * HOUR), limit: "engine" } as RuntimeEvent);
      first.noteLimit("codex", undefined);
      now = NOW + 10 * 60_000;
      const restarted = boot();
      expect(restarted.blockedUntil("claude"), "the engine is still held after the restart").toBe(NOW + 50 * HOUR);
      expect(restarted.resetAt("claude")).toBe(NOW + 50 * HOUR);
      expect(restarted.blockedUntil("codex"), "a hold that named no reset keeps its re-check time").toBe(NOW + UNNAMED_LIMIT_MS);
      expect(restarted.resetAt("codex"), "and stays a guess").toBeNull();
      restarted.noteRuntimeEvent("claude", started("t2"));
      restarted.noteRuntimeEvent(undefined, completed("t2", true));
      expect(boot().blockedUntil("claude"), "a turn that worked ends it for good").toBeNull();
      now = NOW + UNNAMED_LIMIT_MS + REFUSAL_GRACE_FOR_TEST;
      expect(boot().blockedUntil("codex")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds the engine until it is checked again when its refusal names a reset that already passed", () => {
    const { instance } = clock();
    instance.noteRuntimeEvent("claude", started("t1"));
    instance.noteRuntimeEvent(undefined, { ...refused("t1", NOW - 5 * 60_000), limit: "engine" } as RuntimeEvent);
    expect(instance.blockedUntil("claude")).toBe(NOW + UNNAMED_LIMIT_MS);
    expect(instance.resetAt("claude"), "a past time is no reset time").toBeNull();
  });

  it("ends a Codex hold once fresh usage shows room and no window resetting at the hold's time, as after a plan upgrade", () => {
    const codexAccounts = [{ id: "codex", name: "Codex", driver: "codex" as const, environment: {} }];
    const dir = mkdtempSync(join(tmpdir(), "omb-limit-holds-"));
    try {
      const file = join(dir, "limit-holds.json");
      const boot = () => new LimitResetClock({ accounts: () => codexAccounts, now: () => NOW, file });
      const first = boot();
      first.noteRefusal("codex", NOW + 23 * HOUR);
      first.noteUsage(report(codex([99, NOW + 2 * HOUR], [99, NOW + 23 * HOUR + 30_000])));
      expect(first.blockedUntil("codex"), "usage still showing the window that refused keeps the hold").toBe(NOW + 23 * HOUR);
      const restarted = boot();
      expect(restarted.blockedUntil("codex"), "the hold outlives a restart").toBe(NOW + 23 * HOUR);
      restarted.noteUsage(report(codex([3, NOW + 4 * HOUR], [8, NOW + 5 * 24 * HOUR])));
      expect(restarted.blockedUntil("codex")).toBeNull();
      expect(restarted.limit("codex")).toEqual(expect.objectContaining({ blocked: false, usedPercent: 8 }));
      expect(boot().blockedUntil("codex"), "and stays gone after the next restart").toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a Codex hold when the usage was read before the refusal, as a cached read can be", () => {
    const { instance } = clock();
    instance.noteRefusal("codex", NOW + 23 * HOUR);
    const room = codex([3, NOW + 4 * HOUR], [8, NOW + 5 * 24 * HOUR]);
    instance.noteUsage({ fetchedAt: iso(NOW - 30_000), providers: [room] });
    expect(instance.blockedUntil("codex"), "a read from before the refusal").toBe(NOW + 23 * HOUR);
    instance.noteUsage({ fetchedAt: iso(NOW), providers: [room] });
    expect(instance.blockedUntil("codex"), "a read from after it").toBeNull();
  });

  it("still ignores a usage read from before the refusal after a restart, including a hold saved without its start", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-limit-held-at-"));
    try {
      const file = join(dir, "limit-holds.json");
      let now = NOW;
      const codexAccounts = () => [{ id: "codex", name: "Codex", driver: "codex" as const, environment: {} }];
      const boot = () => new LimitResetClock({ accounts: codexAccounts, now: () => now, file });
      boot().noteRefusal("codex", NOW + 23 * HOUR);
      now = NOW + 5 * 60_000;
      const restarted = boot();
      const room = codex([3, NOW + 4 * HOUR], [8, NOW + 5 * 24 * HOUR]);
      restarted.noteUsage({ fetchedAt: iso(NOW - 30_000), providers: [room] });
      expect(restarted.blockedUntil("codex"), "a cached read from before the refusal").toBe(NOW + 23 * HOUR);
      restarted.noteUsage({ fetchedAt: iso(NOW + 30_000), providers: [room] });
      expect(restarted.blockedUntil("codex"), "a read from after it").toBeNull();
      // A file an earlier version wrote names no start: the hold counts from this start.
      writeFileSync(file, JSON.stringify({ codex: { until: NOW + 23 * HOUR, guessed: false } }));
      const legacy = boot();
      legacy.noteUsage({ fetchedAt: iso(NOW + 60_000), providers: [room] });
      expect(legacy.blockedUntil("codex"), "a read from before this start").toBe(NOW + 23 * HOUR);
      legacy.noteUsage({ fetchedAt: iso(now), providers: [room] });
      expect(legacy.blockedUntil("codex")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts a Codex hold from its latest refusal, so a read between two refusals with the same reset does not end it", () => {
    let now = NOW;
    const instance = new LimitResetClock({ accounts: () => [{ id: "codex", name: "Codex", driver: "codex" as const, environment: {} }], now: () => now });
    instance.noteRefusal("codex", NOW + 23 * HOUR);
    now = NOW + 60_000;
    instance.noteRefusal("codex", NOW + 23 * HOUR);
    const room = codex([3, NOW + 4 * HOUR], [8, NOW + 5 * 24 * HOUR]);
    instance.noteUsage({ fetchedAt: iso(NOW + 30_000), providers: [room] });
    expect(instance.blockedUntil("codex"), "a read from before the second refusal").toBe(NOW + 23 * HOUR);
    instance.noteUsage({ fetchedAt: iso(NOW + 60_000), providers: [room] });
    expect(instance.blockedUntil("codex"), "a read from after it").toBeNull();
  });

  it("judges a hold by when a kept reading was taken, not by when the report around it was made", () => {
    let now = NOW;
    const instance = new LimitResetClock({ accounts: () => [{ id: "codex", name: "Codex", driver: "codex" as const, environment: {} }], now: () => now });
    now = NOW + 60_000;
    instance.noteRefusal("codex", NOW + 23 * HOUR);
    const room = codex([3, NOW + 4 * HOUR], [8, NOW + 5 * 24 * HOUR]);
    instance.noteUsage({ fetchedAt: iso(NOW + 120_000), providers: [{ ...room, fetchedAt: iso(NOW) }] });
    expect(instance.blockedUntil("codex"), "a reading kept from before the refusal").toBe(NOW + 23 * HOUR);
    instance.noteUsage({ fetchedAt: iso(NOW + 120_000), providers: [room] });
    expect(instance.blockedUntil("codex")).toBeNull();
  });

  it("reads in the background on its own, and as a read someone waits on when someone looks", async () => {
    vi.useFakeTimers({ now: NOW });
    const loadUsage = vi.fn(async (_accounts: unknown, _refresh: boolean, _background: boolean) => ({ ...report(claude([40, NOW + 3 * HOUR], [8, NOW + 5 * 24 * HOUR])), fetchedAt: iso(Date.now()) }));
    const instance = new LimitResetClock({ accounts: () => accounts, loadUsage, waiting: () => false });
    instance.start();
    instance.noteLimit("claude", undefined);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    instance.recheck();
    await vi.advanceTimersByTimeAsync(0);
    expect(loadUsage.mock.calls.length).toBeGreaterThan(0);
    expect(loadUsage.mock.calls.every(([, , background]) => background), "the clock's own reads").toBe(true);
    loadUsage.mockClear();
    await instance.ensureFresh();
    expect(loadUsage.mock.calls.map(([, refresh, background]) => [refresh, background]), "the limits page asking, just after a background read").toEqual([[false, false]]);
    await instance.ensureFresh();
    expect(loadUsage, "a read someone waited on keeps five minutes").toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(31_000);
    await instance.ensureFresh(30_000, { refresh: true });
    expect(loadUsage.mock.calls.at(-1)?.slice(1), "Check again").toEqual([true, false]);
    instance.stop();
    vi.useRealTimers();
  });

  it("ends a Claude hold too once fresh usage shows room, but not while a window is still at its limit (emails 1a1c2500, 1a1c136d)", () => {
    const { instance } = clock();
    instance.noteRefusal("claude", NOW + 23 * HOUR);
    instance.noteUsage(report(claude([100, NOW + 2 * HOUR], [8, NOW + 5 * 24 * HOUR])));
    expect(instance.blockedUntil("claude"), "a window still full keeps it held").not.toBeNull();
    instance.noteUsage(report(claude([3, NOW + 4 * HOUR], [8, NOW + 5 * 24 * HOUR])));
    expect(instance.blockedUntil("claude")).toBeNull();
  });

  it("re-reads usage every few minutes while an engine is held and turns run, with nothing else waiting, and so ends a hold that reset early", async () => {
    vi.useFakeTimers({ now: NOW });
    let usage = report(claude([100, NOW + 23 * HOUR], [8, NOW + 5 * 24 * HOUR]));
    const loadUsage = vi.fn(async () => ({ ...usage, fetchedAt: iso(Date.now()) }));
    const instance = new LimitResetClock({ accounts: () => accounts, loadUsage, waiting: () => false });
    instance.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(loadUsage, "nothing held, nothing waiting: no reads").not.toHaveBeenCalled();
    // A turn on Claude meets its limit: the home is in use.
    instance.noteRuntimeEvent("claude", { eventId: "e", provider: "claudeAgent", createdAt: iso(Date.now()), threadId: "t1", type: "runtime.error",
      message: "You've hit your usage limit.", limitResetsAt: Date.now() + 23 * HOUR } as RuntimeEvent);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(instance.blockedUntil("claude"), "the read soon after the refusal still shows the full window").not.toBeNull();
    usage = report(claude([2, NOW + 5 * HOUR], [8, NOW + 5 * 24 * HOUR]));
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(instance.blockedUntil("claude")).toBeNull();
    instance.stop();
  });

  it("stops re-reading usage once the last hold ran out, a guessed one included", async () => {
    vi.useFakeTimers({ now: NOW });
    const loadUsage = vi.fn(async () => ({ ...report(claude([40, NOW + 3 * HOUR], [8, NOW + 5 * 24 * HOUR])), fetchedAt: iso(Date.now()) }));
    const instance = new LimitResetClock({ accounts: () => accounts, loadUsage, waiting: () => false });
    instance.start();
    instance.noteLimit("claude", undefined);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(loadUsage, "a guessed hold is polled too").toHaveBeenCalled();
    // Nothing reads the hold meanwhile, so only the poll itself can notice it ran out.
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    loadUsage.mockClear();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(loadUsage).not.toHaveBeenCalled();
    expect(instance.blockedUntil("claude"), "the guessed hold ran out").toBeNull();
    instance.stop();
    vi.useRealTimers();
  });

  it("keeps an OpenCode Go hold while its month is full, even with room in its rolling and weekly windows", () => {
    const goAccounts = [{ id: "opencodeGo", name: "OpenCode", driver: "opencode" as const, environment: {} }];
    const instance = new LimitResetClock({ accounts: () => goAccounts, now: () => NOW });
    const go = (monthly: number) => row("opencodeGo", "opencode", parseOpenCodeUsage({ usage: {
      rolling: { percent: 3, resetsAt: iso(NOW + 4 * HOUR) },
      weekly: { percent: 8, resetsAt: iso(NOW + 5 * 24 * HOUR) },
      monthly: { percent: monthly, resetsAt: iso(NOW + 20 * 24 * HOUR) },
    } }));
    instance.noteRefusal("opencodeGo", NOW + 23 * HOUR);
    instance.noteUsage(report(go(100)));
    expect(instance.blockedUntil("opencodeGo"), "a full month keeps it held").not.toBeNull();
    instance.noteUsage(report(go(40)));
    expect(instance.blockedUntil("opencodeGo")).toBeNull();
  });

  it("holds only OpenCode Go's own models at a full Go meter, so Zen's free models on the same login keep working", () => {
    const goAccounts = [{ id: "opencodeGo", name: "OpenCode", driver: "opencode" as const, environment: {} }];
    const instance = new LimitResetClock({ accounts: () => goAccounts, now: () => NOW });
    instance.noteUsage(report(row("opencodeGo", "opencode", parseOpenCodeUsage({ usage: {
      rolling: { percent: 100, resetsAt: iso(NOW + 4 * HOUR) },
      weekly: { percent: 60, resetsAt: iso(NOW + 5 * 24 * HOUR) },
    } }))));
    expect(instance.blockedUntil("opencodeGo", "opencode-go/kimi-k2")).toBe(NOW + 4 * HOUR);
    expect(instance.blockedUntil("opencodeGo", "typed::opencode-go/new-model"), "a Go model typed by hand").toBe(NOW + 4 * HOUR);
    expect(instance.blockedUntil("opencodeGo"), "no model named: the whole engine, as before").toBe(NOW + 4 * HOUR);
    expect(instance.blockedUntil("opencodeGo", "opencode/big-pickle")).toBeNull();
    expect(instance.holdScope("opencodeGo", "opencode-go/kimi-k2"), "a meter that covers some models holds them as model scope").toBe("model");
    expect(instance.holdScope("opencodeGo", "opencode/big-pickle")).toBeNull();
    instance.noteRefusal("opencodeGo", NOW + 2 * HOUR);
    expect(instance.blockedUntil("opencodeGo", "opencode/big-pickle"), "a refusal of the whole account still holds every model").not.toBeNull();
    expect(instance.holdScope("opencodeGo", "opencode-go/kimi-k2"), "a refusal of the whole account is engine scope").toBe("engine");
    expect(instance.resetAt("opencodeGo", "opencode/big-pickle"), "a free model resets with the refusal, not the Go meter").toBeLessThan(NOW + 4 * HOUR);
    expect(instance.resetAt("opencodeGo", "opencode-go/kimi-k2")).toBe(NOW + 4 * HOUR);
  });

  it("keeps the Go plan's own free models running at a full Go meter", () => {
    const goAccounts = [{ id: "opencodeGo", name: "OpenCode", driver: "opencode" as const, environment: {} }];
    const instance = new LimitResetClock({ accounts: () => goAccounts, now: () => NOW,
      freeOfPlanLimit: (engine, model) => engine === "opencodeGo" && model === "opencode-go/beam-contributor" });
    instance.noteUsage(report(row("opencodeGo", "opencode", parseOpenCodeUsage({ usage: {
      rolling: { percent: 100, resetsAt: iso(NOW + 4 * HOUR) },
      weekly: { percent: 60, resetsAt: iso(NOW + 5 * 24 * HOUR) },
    } }))));
    expect(instance.blockedUntil("opencodeGo", "opencode-go/beam-contributor")).toBeNull();
    expect(instance.blockedUntil("opencodeGo", "typed::opencode-go/beam-contributor"), "typed by hand").toBeNull();
    expect(instance.holdScope("opencodeGo", "opencode-go/beam-contributor")).toBeNull();
    expect(instance.blockedUntil("opencodeGo", "opencode-go/kimi-k2"), "a paid Go model waits for the reset").toBe(NOW + 4 * HOUR);
    instance.noteRefusal("opencodeGo", NOW + 2 * HOUR);
    expect(instance.blockedUntil("opencodeGo", "opencode-go/beam-contributor"), "a refusal of the whole account still holds it").toBe(NOW + 2 * HOUR);
  });

  it("sends a conversation back to a free Go model once usage shows room", () => {
    const goAccounts = [{ id: "opencodeGo", name: "OpenCode", driver: "opencode" as const, environment: {} }];
    const instance = new LimitResetClock({ accounts: () => goAccounts, now: () => NOW, freeOfPlanLimit: () => true });
    instance.noteUsage(report(row("opencodeGo", "opencode", parseOpenCodeUsage({ usage: {
      rolling: { percent: 5, resetsAt: iso(NOW + 4 * HOUR) },
      weekly: { percent: 60, resetsAt: iso(NOW + 5 * 24 * HOUR) },
    } }))));
    expect(instance.roomSince("opencodeGo", "opencode-go/beam-contributor", NOW - HOUR)).toBe(true);
  });

  it("still holds every model of an engine other than OpenCode at a full window", () => {
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => NOW });
    instance.noteUsage(report(claude([100, NOW + 2 * HOUR], [40, NOW + 3 * 24 * HOUR])));
    expect(instance.blockedUntil("claude", "claude-sonnet-5")).toBe(NOW + 2 * HOUR);
    expect(instance.holdScope("claude", "claude-sonnet-5"), "a meter that covers the whole account is engine scope").toBe("engine");
  });

  it("ends a hold at once on Try again now, saved across a restart, and a new refusal holds it again", () => {
    const dir = mkdtempSync(join(tmpdir(), "limit-release-"));
    try {
      const file = join(dir, "holds.json");
      const changed = vi.fn();
      const boot = () => new LimitResetClock({ accounts: () => accounts, now: () => NOW, file, onChange: changed });
      const instance = boot();
      expect(instance.release("claude"), "nothing held").toBe(false);
      instance.noteRefusal("claude", NOW + 23 * HOUR);
      expect(instance.limit("claude")?.held, "only a hold offers Try again now").toBe(true);
      changed.mockClear();
      expect(instance.release("claude")).toBe(true);
      expect(changed).toHaveBeenCalled();
      expect(instance.blockedUntil("claude")).toBeNull();
      expect(boot().blockedUntil("claude"), "still released after a restart").toBeNull();
      instance.noteRefusal("claude", NOW + 23 * HOUR);
      expect(instance.blockedUntil("claude")).toBe(NOW + 23 * HOUR);
      instance.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never holds the engine for one model's own limit", () => {
    const { instance } = clock();
    instance.noteRuntimeEvent("claude", { ...refused("t1", NOW + 50 * HOUR), limit: "model" } as RuntimeEvent);
    instance.noteRuntimeEvent("claude", { ...refused("t1"), limit: "credits" } as RuntimeEvent);
    expect(instance.blockedUntil("claude")).toBeNull();
    expect(instance.report().engines).toEqual([]);
  });

  it("tells the failovers when fresh usage ends a Codex refusal before its reset", () => {
    const codexAccounts = [{ id: "codex", name: "Codex", driver: "codex" as const, environment: {} }];
    const released: Array<[string, number]> = [];
    const instance = new LimitResetClock({ accounts: () => codexAccounts, now: () => NOW, onHoldReleased: (engine, heldUntil) => released.push([engine, heldUntil]) });
    instance.noteRefusal("codex", NOW + 23 * HOUR);
    instance.noteUsage(report(codex([99, NOW + 2 * HOUR], [99, NOW + 23 * HOUR + 30_000])));
    expect(released, "usage still showing the window that refused keeps the hold").toEqual([]);
    instance.noteUsage({ fetchedAt: iso(NOW - 30_000), providers: [codex([3, NOW + 4 * HOUR], [8, NOW + 5 * 24 * HOUR])] });
    expect(released, "a read from before the refusal says nothing").toEqual([]);
    instance.noteUsage(report(codex([3, NOW + 4 * HOUR], [8, NOW + 5 * 24 * HOUR])));
    expect(released).toEqual([["codex", NOW + 23 * HOUR]]);
    expect(instance.blockedUntil("codex")).toBeNull();
    instance.stop();
  });
  it("ends a hold once a window that refused is emptied early, though it keeps its reset time or names none, and not while it is still near its limit", () => {
    const weekly = NOW + 3 * 24 * HOUR;
    const held = (fiveHour: [number, number | null], week: [number, number | null]) => {
      const { instance } = clock();
      instance.noteRefusal("claude", weekly);
      instance.noteUsage(report(claude(fiveHour, week)));
      return instance.blockedUntil("claude");
    };
    expect(held([3, NOW + 4 * HOUR], [95, weekly]), "the window that refused, still near its limit").toBe(weekly);
    expect(held([3, NOW + 4 * HOUR], [0, weekly]), "the same window emptied by a reset used early").toBeNull();
    expect(held([0, null], [2, weekly + 60_000]), "an empty window with no reset yet").toBeNull();
    expect(held([95, null], [2, NOW + 6 * 24 * HOUR]), "a window near its limit with no reset named").toBe(weekly);
  });

  it("tells the failovers when Try again now or a turn that works ends a hold before its reset", () => {
    const released: Array<[string, number]> = [];
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => NOW, onHoldReleased: (engine, heldUntil) => released.push([engine, heldUntil]) });
    instance.noteRefusal("claude", NOW + 3 * HOUR);
    expect(instance.release("claude")).toBe(true);
    instance.noteRefusal("claude", NOW + 4 * HOUR);
    instance.noteRuntimeEvent("claude", started("t1"));
    instance.noteRuntimeEvent(undefined, completed("t1", true));
    expect(released).toEqual([["claude", NOW + 3 * HOUR], ["claude", NOW + 4 * HOUR]]);
    expect(instance.blockedUntil("claude")).toBeNull();
    instance.stop();
  });

  it("shows room since a conversation moved only from usage read after the move, while nothing holds the engine", () => {
    let now = NOW;
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => now });
    instance.noteRefusal("claude", NOW + 3 * HOUR);
    const room = claude([4, NOW + 4.5 * HOUR], [20, NOW + 5 * 24 * HOUR]);
    expect(instance.roomSince("claude", undefined, NOW), "never read").toBe(false);
    now = NOW + 6 * 60_000;
    instance.noteUsage({ fetchedAt: iso(NOW - 60_000), providers: [room] });
    expect(instance.roomSince("claude", undefined, NOW), "a cached read from before the move keeps the hold").toBe(false);
    instance.noteUsage({ fetchedAt: iso(now), providers: [room] });
    expect(instance.roomSince("claude", undefined, NOW)).toBe(true);
    expect(instance.roomSince("claude", undefined, now + 1), "a move after that read").toBe(false);
    instance.noteUsage({ fetchedAt: iso(now), providers: [claude([100, NOW + 4.5 * HOUR], [20, NOW + 5 * 24 * HOUR])] });
    expect(instance.roomSince("claude", undefined, NOW), "usage at its limit again").toBe(false);
    instance.stop();
  });

  it("stops ending a hold on usage once the engine refused again for the same reset, so a backup is not given up on every message", () => {
    let now = NOW;
    const instance = new LimitResetClock({ accounts: () => accounts, now: () => now });
    const room = () => ({ fetchedAt: iso(now), providers: [claude([4, NOW + 4.5 * HOUR], [20, NOW + 5 * 24 * HOUR])] });
    instance.noteRefusal("claude", NOW + 3 * HOUR);
    now += 60_000;
    instance.noteUsage(room());
    expect(instance.blockedUntil("claude"), "usage shows room: the hold ends").toBeNull();
    now += 60_000;
    instance.noteRefusal("claude", NOW + 3 * HOUR + 30_000);
    now += 60_000;
    instance.noteUsage(room());
    expect(instance.blockedUntil("claude"), "refused again for that reset: usage does not show this limit").toBe(NOW + 3 * HOUR + 30_000);
    expect(instance.roomSince("claude", undefined, NOW)).toBe(false);
    expect(instance.release("claude"), "Try again now still ends it").toBe(true);
    instance.noteRefusal("claude", NOW + 9 * HOUR);
    now += 60_000;
    instance.noteUsage(room());
    expect(instance.blockedUntil("claude"), "a later stretch with another reset is read from usage again").toBeNull();
    instance.stop();
  });
});
