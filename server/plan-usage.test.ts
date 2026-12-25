import { describe, beforeEach, expect, it, vi } from "vitest";
import {
  clearPlanUsageCache,
  fetchPlanUsage,
  loadPlanUsage,
  parseClaudeUsage,
  parseCodexUsage,
  parseOpenCodeUsage,
  planAccountsFromInstances,
  planUsageFromEngines,
  type PlanAccount,
  type PlanFetch,
  type PlanResponse,
  type PlanUsageCli,
} from "./plan-usage.ts";
import { chatgptAccountHome } from "./drivers/codex-account-home.ts";

const SECRET = "plan-usage-fixture-secret";
const NOW = 1_800_000_000_000;

beforeEach(() => {
  clearPlanUsageCache();
});

function jsonResponse(body: unknown, status = 200): PlanResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

/** A plan account for one driver, named as the panel names it. */
function account(driver: PlanAccount["driver"], extras: Partial<PlanAccount> = {}): PlanAccount {
  const name = driver === "claude" ? "Claude" : driver === "codex" ? "Codex" : "OpenCode";
  return {
    id: driver,
    name,
    driver,
    environment: {},
    ...extras,
  };
}

/** What the Agent SDK's `get_usage` answers for a claude.ai subscriber. */
const claudeReply = (fiveHour: number, weekly = 40) => ({
  session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: fiveHour, resets_at: "2026-09-26T12:00:00.000Z" },
    seven_day: { utilization: weekly, resets_at: "2026-10-03T00:00:00.000Z" },
  },
  behaviors: null,
});

/** What `codex app-server` answers to `account/rateLimits/read`. */
const codexReply = (primary: number, secondary = 40, extra: Record<string, unknown> = {}) => ({
  rateLimits: {
    limitId: "codex", limitName: null,
    primary: { usedPercent: primary, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: secondary, windowDurationMins: 10_080, resetsAt: 1_800_000_000 },
    credits: null, planType: "plus", ...extra,
  },
  rateLimitsByLimitId: null,
});

const noFetch: PlanFetch = async () => { throw new Error("no HTTP read expected"); };

describe("plan usage parsers", () => {
  describe("a Claude budget in money", () => {
    const enterprise = {
      five_hour: null,
      seven_day: null,
      spend: { enabled: true, used: { amount_minor: 4_631, currency: "USD", exponent: 2 }, limit: { amount_minor: 50_000, currency: "USD", exponent: 2 }, percent: 9 },
      extra_usage: { is_enabled: true, used_credits: 4_631, monthly_limit: 50_000, utilization: 9.262, currency: "USD", decimal_places: 2 },
    };
    const line = (label: string, used: number, spend?: object) => ({ label, usedPercent: expect.closeTo(used, 2), remainingPercent: expect.closeTo(100 - used, 2), resetsAt: null, ...(spend ? { spend } : {}) });

    it("shows an Enterprise seat's monthly spend with its amounts, once", () => {
      const parsed = parseClaudeUsage(enterprise);
      expect(parsed.extra).toEqual([line("Monthly spend", 9.262, { usedMinor: 4_631, limitMinor: 50_000, currency: "USD", exponent: 2 })]);
      expect(parsed.fiveHour.available).toBe(false);
      expect(parsed.weekly.available).toBe(false);
    });

    it("reads the budget from extra usage when the spend block is missing, off or its money does not add up", () => {
      const fallback = line("Monthly spend", 9.262, { usedMinor: 4_631, limitMinor: 50_000, currency: "USD", exponent: 2 });
      expect(parseClaudeUsage({ extra_usage: enterprise.extra_usage }).extra).toEqual([fallback]);
      expect(parseClaudeUsage({ ...enterprise, spend: { ...enterprise.spend, enabled: false } }).extra).toEqual([fallback]);
      const unmatched = { ...enterprise.spend, used: { amount_minor: 9_000, currency: "USD", exponent: 2 } };
      expect(parseClaudeUsage({ ...enterprise, spend: { ...unmatched, limit: { amount_minor: 50_000, currency: "EUR", exponent: 2 } } }).extra).toEqual([fallback]);
      expect(parseClaudeUsage({ ...enterprise, spend: { ...unmatched, limit: { amount_minor: 50_000, currency: "USD", exponent: 3 } } }).extra).toEqual([fallback]);
    });

    it("prefers the spend block over extra usage, and needs nothing else", () => {
      const spend = { ...enterprise.spend, used: { amount_minor: 25_000, currency: "USD", exponent: 2 } };
      const line50 = line("Monthly spend", 50, { usedMinor: 25_000, limitMinor: 50_000, currency: "USD", exponent: 2 });
      expect(parseClaudeUsage({ ...enterprise, spend }).extra).toEqual([line50]);
      expect(parseClaudeUsage({ spend }).extra).toEqual([line50]);
    });

    it("takes the digits from the currency when Claude does not say", () => {
      const { decimal_places: _digits, ...usd } = enterprise.extra_usage;
      expect(parseClaudeUsage({ extra_usage: usd }).extra[0]?.spend?.exponent).toBe(2);
      expect(parseClaudeUsage({ extra_usage: { ...usd, currency: "JPY" } }).extra[0]?.spend?.exponent).toBe(0);
    });

    it("keeps only the percent without usable amounts", () => {
      expect(parseClaudeUsage({ extra_usage: { is_enabled: true, utilization: 30, monthly_limit: null, used_credits: null } }).extra).toEqual([line("Monthly spend", 30)]);
      expect(parseClaudeUsage({ extra_usage: { is_enabled: true, utilization: 30, monthly_limit: 500, used_credits: 150, currency: "not money" } }).extra).toEqual([line("Monthly spend", 30)]);
      expect(parseClaudeUsage({ extra_usage: { is_enabled: true, utilization: 30, monthly_limit: 0, used_credits: 0, currency: "USD" } }).extra).toEqual([line("Monthly spend", 30)]);
    });

    it("calls it extra usage on a plan with rolling windows", () => {
      const parsed = parseClaudeUsage({ five_hour: { utilization: 10, resets_at: null }, seven_day: { utilization: 20, resets_at: null }, extra_usage: { is_enabled: true, used_credits: 500, monthly_limit: 1_000, utilization: 50, currency: "USD" } });
      expect(parsed.extra).toEqual([line("Extra Usage", 50, { usedMinor: 500, limitMinor: 1_000, currency: "USD", exponent: 2 })]);
    });

    it("shows nothing for a budget that is off", () => {
      expect(parseClaudeUsage({ extra_usage: { ...enterprise.extra_usage, is_enabled: false } }).extra).toEqual([]);
      expect(parseClaudeUsage({ spend: { ...enterprise.spend, enabled: false } }).extra).toEqual([]);
    });
  });

  it("turns Claude utilization into remaining percent and keeps opus as a model window", () => {
    const parsed = parseClaudeUsage({
      five_hour: { utilization: 25, resets_at: "2026-09-26T12:00:00.000Z" },
      seven_day: { utilization: 40, resets_at: "2026-10-03T00:00:00.000Z" },
      five_hour_opus: { utilization: 10, resets_at: "2026-09-26T12:00:00.000Z" },
      seven_day_opus: { utilization: 15, resets_at: "2026-10-03T00:00:00.000Z" },
      seven_day_sonnet: { utilization: 8, resets_at: "2026-10-03T00:00:00.000Z" },
      access_token: SECRET,
      claudeAiOauth: { accessToken: SECRET },
    });
    expect(parsed.fiveHour).toMatchObject({ available: true, usedPercent: 25, remainingPercent: 75, resetsAt: "2026-09-26T12:00:00.000Z" });
    expect(parsed.weekly).toMatchObject({ available: true, usedPercent: 40, remainingPercent: 60 });
    expect(parsed.extra).toEqual([]);
    expect(parsed.models).toEqual([
      {
        name: "Opus",
        windows: [
          expect.objectContaining({ label: "5-hour", usedPercent: 10, remainingPercent: 90 }),
          expect.objectContaining({ label: "Weekly", usedPercent: 15, remainingPercent: 85, resetsAt: "2026-10-03T00:00:00.000Z" }),
        ],
      },
      {
        name: "Sonnet",
        windows: [
          expect.objectContaining({ label: "Weekly", usedPercent: 8, remainingPercent: 92 }),
        ],
      },
    ]);
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
  });

  it("keeps seven_day_oauth_apps on an extra line instead of a model row", () => {
    const parsed = parseClaudeUsage({
      seven_day_oauth_apps: { utilization: 12, resets_at: "2026-10-03T00:00:00.000Z" },
    });
    expect(parsed.extra).toEqual([
      expect.objectContaining({ label: "Oauth Apps", usedPercent: 12, remainingPercent: 88 }),
    ]);
    expect(parsed.models).toEqual([]);
  });

  it("reads the Agent SDK's get_usage reply: its rate_limits and the plan it names", () => {
    const parsed = parseClaudeUsage({
      ...claudeReply(25),
      rate_limits: { ...claudeReply(25).rate_limits, seven_day_opus: { utilization: 15, resets_at: null }, seven_day_sonnet: null, extra_usage: { is_enabled: true, used_credits: 500, monthly_limit: 1_000, utilization: 50, currency: "USD" } },
    });
    expect(parsed.plan).toBe("max");
    expect(parsed.fiveHour).toMatchObject({ available: true, usedPercent: 25, remainingPercent: 75, resetsAt: "2026-09-26T12:00:00.000Z" });
    expect(parsed.weekly).toMatchObject({ available: true, usedPercent: 40 });
    expect(parsed.models).toEqual([{ name: "Opus", windows: [expect.objectContaining({ label: "Weekly", usedPercent: 15 })] }]);
    expect(parsed.extra).toEqual([expect.objectContaining({ label: "Extra Usage", usedPercent: 50 })]);
  });

  it("shows a per-model weekly limit that arrives in model_scoped", () => {
    const resetsAt = "2026-12-01T15:00:00.000Z";
    const parsed = parseClaudeUsage({
      subscription_type: "max",
      rate_limits: {
        five_hour: null,
        seven_day: { utilization: 79, resets_at: resetsAt },
        model_scoped: [{ display_name: "Fable", utilization: 95, resets_at: resetsAt }],
      },
    });
    expect(parsed.weekly).toMatchObject({ available: true, usedPercent: 79, remainingPercent: 21 });
    expect(parsed.models).toEqual([
      { name: "Fable", windows: [expect.objectContaining({ label: "Weekly", usedPercent: 95, remainingPercent: 5, resetsAt })] },
    ]);
    expect(parsed.extra).toEqual([]);
  });

  it("lists a model's weekly limit once when it comes both as a key and in model_scoped", () => {
    const parsed = parseClaudeUsage({
      rate_limits: {
        seven_day_opus: { utilization: 40, resets_at: "2026-12-01T15:00:00.000Z" },
        seven_day_fable: { utilization: 94 },
        model_scoped: [
          { display_name: "Opus 4.5", utilization: 41, resets_at: 1_800_000_000 },
          { display_name: "Fable", utilization: 95 },
          { display_name: "Haiku\nsk-ant-abc", utilization: 7 },
          { display_name: "Sonnet", utilization: "high" },
          { utilization: 5 },
          null,
        ],
      },
    });
    expect(parsed.models).toEqual([
      { name: "Opus", windows: [expect.objectContaining({ label: "Weekly", usedPercent: 40 })] },
    ]);
    expect(parsed.extra).toEqual([expect.objectContaining({ label: "Fable", usedPercent: 94 })]);
  });

  it("still shows a model's weekly limit from model_scoped when only its 5-hour window comes as a key", () => {
    const parsed = parseClaudeUsage({ rate_limits: { five_hour_fable: { utilization: 30 }, model_scoped: [{ display_name: "Fable", utilization: 95 }] } });
    expect(parsed.models).toEqual([
      { name: "Fable", windows: [expect.objectContaining({ label: "Weekly", usedPercent: 95 })] },
    ]);
    expect(parsed.extra).toEqual([expect.objectContaining({ label: "Fable", usedPercent: 30 })]);
  });

  it("classifies Codex windows by duration and does not stuff a 30-day window into weekly", () => {
    const parsed = parseCodexUsage({
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_000 },
        secondary: { usedPercent: 5, windowDurationMins: 30 * 1440, resetsAt: 1_800_000_000 },
        planType: "plus",
      },
    });
    expect(parsed.plan).toBe("plus");
    expect(parsed.fiveHour).toMatchObject({ available: true, usedPercent: 10, remainingPercent: 90, resetsAt: new Date(1_800_000_000_000).toISOString() });
    expect(parsed.weekly.available).toBe(false);
    expect(parsed.extra).toEqual([expect.objectContaining({ label: "30-day", usedPercent: 5, remainingPercent: 95 })]);
    expect(parsed.models).toEqual([]);
  });

  it("marks Codex credits only for a positive balance or an unlimited account", () => {
    const flag = (credits: unknown) => parseCodexUsage({ rateLimits: { planType: "plus", ...(credits === undefined ? {} : { credits }) } }).codexCredits;
    expect(flag({ hasCredits: true, unlimited: false, balance: "12.50" })).toBe(true);
    expect(flag({ hasCredits: false, unlimited: true, balance: null })).toBe(true);
    const odd = [
      undefined, null, "yes", 1, [], {},
      { hasCredits: "true", unlimited: 1 }, { hasCredits: null, unlimited: null },
      { hasCredits: false, unlimited: false, balance: "0" },
      { hasCredits: true, unlimited: false, balance: "0" },
      { hasCredits: true, balance: null },
      { hasCredits: true, balance: "abc" },
      { hasCredits: true, balance: true },
      { hasCredits: true, balance: "1,234.00" },
      { has_credits: true, unlimited: false, balance: "12.50" },
    ];
    for (const credits of odd) expect(flag(credits)).toBeUndefined();
  });

  it("keeps Codex's other metered limits as model rows, without repeating the account's own", () => {
    const own = codexReply(10).rateLimits;
    const parsed = parseCodexUsage({
      rateLimits: own,
      rateLimitsByLimitId: {
        codex: own,
        codex_spark: {
          limitId: "codex_spark", limitName: "GPT-5.3-Codex-Spark",
          primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1_800_000_000 },
          secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 1_800_000_000 },
        },
        unnamed: { primary: { usedPercent: 3, windowDurationMins: 60 } },
      },
    });
    expect(parsed.fiveHour.usedPercent).toBe(10);
    expect(parsed.weekly.usedPercent).toBe(40);
    expect(parsed.models).toEqual([
      { name: "GPT-5.3-Codex-Spark", windows: [
        expect.objectContaining({ label: "5-hour", usedPercent: 5, remainingPercent: 95 }),
        expect.objectContaining({ label: "Weekly", usedPercent: 12, remainingPercent: 88 }),
      ] },
      { name: "unnamed", windows: [expect.objectContaining({ label: "1-hour", usedPercent: 3 })] },
    ]);
  });
});

/** OpenCode Go's meters as the panel shows them: the running window, the week and the month. */
describe("an OpenCode Go allowance", () => {
  const body = {
    usage: {
      rolling: { status: "ok", percent: 5, resetsAt: "2026-11-04T22:20:18.000Z" },
      weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-11-09T00:00:00.000Z" },
      monthly: { status: "ok", percent: 17, resetsAt: "2026-11-24T21:32:14.000Z" },
    },
  };

  it("reads the running window, the week and the month", () => {
    const parsed = parseOpenCodeUsage(body);
    expect(parsed.plan).toBe("Go");
    expect(parsed.fiveHour).toEqual({ available: true, usedPercent: 5, remainingPercent: 95, resetsAt: "2026-11-04T22:20:18.000Z" });
    expect(parsed.weekly).toMatchObject({ usedPercent: 100, remainingPercent: 0 });
    expect(parsed.extra).toEqual([{ label: "Monthly", usedPercent: 17, remainingPercent: 83, resetsAt: "2026-11-24T21:32:14.000Z" }]);
  });

  it("says nothing it was not given", () => {
    expect(parseOpenCodeUsage({}).plan).toBeNull();
    expect(parseOpenCodeUsage({ usage: {} }).fiveHour.available).toBe(false);
    expect(parseOpenCodeUsage({ usage: { rolling: { status: "ok", percent: "5" } } }).fiveHour.available).toBe(false);
  });

  it("reads the CLI's data.go meters with numeric reset stamps", () => {
    const parsed = parseOpenCodeUsage({
      data: {
        go: {
          rolling: { percent: 8, limited: false, resetsAt: 1_797_593_811_000 },
          weekly: { percent: 23, limited: false, resetsAt: 1_797_811_200_000 },
          monthly: { percent: 11, limited: false, resetsAt: 1_799_976_712_000 },
        },
      },
    });
    expect(parsed.plan).toBe("Go");
    expect(parsed.fiveHour).toEqual({ available: true, usedPercent: 8, remainingPercent: 92, resetsAt: "2026-12-18T11:36:51.000Z" });
    expect(parsed.weekly).toMatchObject({ usedPercent: 23, resetsAt: new Date(1_797_811_200_000).toISOString() });
    expect(parsed.extra).toEqual([expect.objectContaining({ label: "Monthly", usedPercent: 11, resetsAt: new Date(1_799_976_712_000).toISOString() })]);
  });
});

describe("plan usage fetcher", () => {
  it("reads Claude and Codex through their CLIs and nothing else", async () => {
    const fetch = vi.fn(noFetch);
    const cli = vi.fn<PlanUsageCli>(async (entry) => entry.driver === "claude" ? claudeReply(25) : codexReply(10));
    const report = await fetchPlanUsage([account("claude"), account("codex")], { fetch, cli, now: () => NOW });
    expect(cli.mock.calls.map(([entry]) => entry.id)).toEqual(["claude", "codex"]);
    expect(fetch).not.toHaveBeenCalled();
    expect(report.providers.map((row) => [row.id, row.ok, row.plan, row.fiveHour.usedPercent, row.fetchedAt])).toEqual([
      ["claude", true, "max", 25, undefined],
      ["codex", true, "plus", 10, undefined],
    ]);
  });

  it("leaves out an account whose CLI has no plan to report, and names one that could not answer", async () => {
    const replies: Record<string, () => Promise<unknown>> = {
      old: async () => null,
      key: async () => ({ ...claudeReply(1), subscription_type: null, rate_limits_available: false, rate_limits: null }),
      down: async () => ({ ...claudeReply(1), rate_limits: null }),
      crashed: async () => { throw new Error(SECRET); },
      apiKey: async () => ({ rateLimits: { limitId: "codex", primary: null, secondary: null }, rateLimitsByLimitId: null }),
      refused: async () => null,
    };
    const accounts = [
      account("claude", { id: "old" }), account("claude", { id: "key" }), account("claude", { id: "down" }),
      account("claude", { id: "crashed" }), account("codex", { id: "apiKey" }), account("codex", { id: "refused" }),
    ];
    const report = await fetchPlanUsage(accounts, { fetch: noFetch, cli: (entry) => replies[entry.id]!(), now: () => NOW });
    expect(report.providers.map((row) => [row.id, row.ok, row.error])).toEqual([
      ["down", false, "Could not reach Claude"],
      ["crashed", false, "Could not reach Claude"],
    ]);
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });

  it("asks the registry's engine for its reading, and none for an engine it does not have", async () => {
    const readPlanUsage = vi.fn(async () => codexReply(10));
    const cli = planUsageFromEngines((id) => id === "codex" ? { readPlanUsage } : null);
    expect(await cli(account("codex"))).toEqual(codexReply(10));
    expect(await cli(account("claude"))).toBeNull();
    expect(readPlanUsage).toHaveBeenCalledOnce();
  });

  it("keeps a CLI reading five minutes, retakes it on Refresh after 30 seconds, and shares a read already running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const cli = vi.fn<PlanUsageCli>(async () => { calls += 1; await gate; return claudeReply(calls); });
    const accounts = [account("claude")];
    const first = loadPlanUsage({ accounts, cli, now: NOW, refresh: true });
    const second = loadPlanUsage({ accounts, cli, now: NOW, refresh: true });
    release();
    expect((await first).providers[0]!.fiveHour.usedPercent).toBe(1);
    expect((await second).providers[0]!.fiveHour.usedPercent).toBe(1);
    expect(cli).toHaveBeenCalledTimes(1);
    expect((await loadPlanUsage({ accounts, cli, now: NOW + 10_000, refresh: true })).providers[0]!.fiveHour.usedPercent).toBe(1);
    const kept = await loadPlanUsage({ accounts, cli, now: NOW + 4 * 60_000 });
    expect(kept.providers[0]).toMatchObject({ fetchedAt: new Date(NOW).toISOString() });
    expect(cli).toHaveBeenCalledTimes(1);
    await loadPlanUsage({ accounts, cli, now: NOW + 4 * 60_000 + 1, refresh: true });
    expect(cli).toHaveBeenCalledTimes(2);
    await loadPlanUsage({ accounts, cli, now: NOW + 10 * 60_000 });
    expect(cli).toHaveBeenCalledTimes(3);
  });

  it("starts no CLI for a background read: it serves the last reading with its own time, and none past an hour", async () => {
    const cli = vi.fn<PlanUsageCli>(async () => claudeReply(30));
    const accounts = [account("claude")];
    const unread = await loadPlanUsage({ accounts, cli, now: NOW, background: true });
    expect(unread.providers).toEqual([expect.objectContaining({ id: "claude", ok: false, error: "Usage has not been read yet" })]);
    expect(cli).not.toHaveBeenCalled();
    await loadPlanUsage({ accounts, cli, now: NOW + 1_000 });
    expect(cli).toHaveBeenCalledTimes(1);
    const kept = await loadPlanUsage({ accounts, cli, now: NOW + 30 * 60_000, background: true, refresh: true });
    expect(kept.providers[0]).toMatchObject({ ok: true, fetchedAt: new Date(NOW + 1_000).toISOString() });
    expect((await loadPlanUsage({ accounts, cli, now: NOW + 2 * 60 * 60_000, background: true, refresh: true })).providers[0]).toMatchObject({ ok: false });
    expect(cli).toHaveBeenCalledTimes(1);
  });

  it("never serves a background report to a read someone waits on", async () => {
    const cli = vi.fn<PlanUsageCli>(async () => claudeReply(30));
    const accounts = [account("claude")];
    await loadPlanUsage({ accounts, cli, now: NOW, background: true });
    const waited = await loadPlanUsage({ accounts, cli, now: NOW + 1_000 });
    expect(waited.providers[0]).toMatchObject({ ok: true });
    expect(cli).toHaveBeenCalledTimes(1);
  });

  it("on a manual Refresh, signs a signed-out Claude account in again once its CLI reads the plan, and names one that reads none", async () => {
    const renewed = vi.fn();
    const signIn = { signedOut: (id: string) => id !== "fine", renewed };
    const replies: Record<string, unknown> = { back: claudeReply(5), still: { ...claudeReply(5), rate_limits_available: false, rate_limits: null }, fine: claudeReply(7) };
    const accounts = ["back", "still", "fine"].map((id) => account("claude", { id }));
    const report = await loadPlanUsage({ accounts, refresh: true, now: NOW, cli: async (entry) => replies[entry.id], signIn });
    expect(report.providers.map((row) => [row.id, row.ok, row.error])).toEqual([["back", true, null], ["still", false, "claude_access_expired"], ["fine", true, null]]);
    expect(renewed.mock.calls).toEqual([["back", NOW]]);
    clearPlanUsageCache();
    await loadPlanUsage({ accounts, refresh: true, now: NOW, cli: async (entry) => replies[entry.id] });
    expect(renewed, "only a manual Refresh checks").toHaveBeenCalledTimes(1);
  });

  it("caches a report for 45 seconds unless refresh is set", async () => {
    const antigravity = vi.fn(async () => null);
    const accounts = [account("antigravity", { id: "agy", name: "Antigravity" })];
    await loadPlanUsage({ accounts, now: NOW, antigravity });
    await loadPlanUsage({ accounts, now: NOW + 10_000, antigravity });
    expect(antigravity).toHaveBeenCalledTimes(1);
    await loadPlanUsage({ accounts, refresh: true, now: NOW + 11_000, antigravity });
    expect(antigravity).toHaveBeenCalledTimes(2);
    await loadPlanUsage({ accounts, now: NOW + 11_000 + 45_000, antigravity });
    expect(antigravity).toHaveBeenCalledTimes(3);
  });

  it("serves a caller that asks for some of a report's accounts from that read, and reads again for one it does not hold", async () => {
    const cli = vi.fn<PlanUsageCli>(async () => claudeReply(25));
    const both = [account("claude"), account("claude", { id: "second", name: "Second" })];
    await loadPlanUsage({ accounts: both, now: NOW, cli });
    expect(cli).toHaveBeenCalledTimes(2);
    const some = await loadPlanUsage({ accounts: [both[1]!], now: NOW + 1_000, cli });
    expect(some.providers.map((row) => row.id)).toEqual(["second"]);
    await loadPlanUsage({ accounts: [account("claude", { id: "third", name: "Third" })], now: NOW + 3_000, cli });
    expect(cli).toHaveBeenCalledTimes(3);
    await loadPlanUsage({ accounts: [{ ...both[1]!, configDir: "/elsewhere" }], now: NOW + 4_000, cli });
    expect(cli).toHaveBeenCalledTimes(4);
  });

  it("reads again when an account's environment changes", async () => {
    const cli = vi.fn<PlanUsageCli>(async () => claudeReply(25));
    await loadPlanUsage({ accounts: [account("claude", { id: "same", environment: { GROK_HOME: "/tmp/one" } })], now: NOW, cli });
    await loadPlanUsage({ accounts: [account("claude", { id: "same", environment: { GROK_HOME: "/tmp/two" } })], now: NOW + 1_000, cli });
    expect(cli).toHaveBeenCalledTimes(2);
  });

  it("lists configured Claude and Codex accounts and skips other engines, Grok Build among them", () => {
    expect(planAccountsFromInstances({
      claude: { driver: "claudeAgent", displayName: "  Personal Claude  ", config: { configDir: "/tmp/claude" } },
      codex: { driver: "codex" },
      grokBuild: { driver: "grokBuild" },
      api: { driver: "grok", displayName: "Grok API" },
    })).toEqual([
      { id: "claude", name: "Personal Claude", driver: "claude", environment: {}, configDir: "/tmp/claude" },
      { id: "codex", name: "Codex", driver: "codex", environment: {} },
    ]);
  });

  it.each(["opencodeGo", "copilotAgent"])("rereads a %s login after the selected executable changes", async (driver) => {
    const cli = vi.fn(async () => null);
    for (const path of ["first", "first", "second"]) {
      const accounts = planAccountsFromInstances({ engine: { driver, config: { cli: path } } });
      await loadPlanUsage({ accounts, cli, now: NOW, env: {} });
    }
    expect(cli).toHaveBeenCalledTimes(2);
    expect(cli).toHaveBeenLastCalledWith(expect.objectContaining({ cli: "second" }));
  });

  it("lists an OpenCode instance under the key its environment carries", () => {
    expect(planAccountsFromInstances({
      open: { driver: "opencodeGo", environment: { OPENCODE_API_KEY: SECRET } },
    })).toEqual([{ id: "open", name: "OpenCode", driver: "opencode", environment: { OPENCODE_API_KEY: SECRET } }]);
  });

  it("reads OpenCode Go's allowance with the key saved in settings, and leaves a CLI login to the CLI", async () => {
    const fetchImpl = vi.fn<PlanFetch>(async () => jsonResponse({
      usage: {
        rolling: { status: "ok", percent: 5, resetsAt: "2026-11-04T22:20:18.000Z" },
        weekly: { status: "ok", percent: 15, resetsAt: "2026-11-09T00:00:00.000Z" },
        monthly: { status: "ok", percent: 17, resetsAt: "2026-11-24T21:32:14.000Z" },
      },
    }));
    const cli = vi.fn<PlanUsageCli>(async () => codexReply(10));
    const report = await fetchPlanUsage([account("opencode", { environment: { OPENCODE_API_KEY: SECRET } })], { fetch: fetchImpl, cli, now: () => NOW, env: {} });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://opencode.ai/zen/go/v1/usage");
    expect(fetchImpl.mock.calls[0]?.[1].headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(report.providers[0]).toMatchObject({
      driver: "opencode", ok: true, error: null, plan: "Go",
      fiveHour: { available: true, usedPercent: 5, remainingPercent: 95 },
      weekly: { available: true, usedPercent: 15 },
    });
    expect(report.providers[0]?.extra[0]).toMatchObject({ label: "Monthly", usedPercent: 17 });
    expect(JSON.stringify(report)).not.toContain(SECRET);
    expect(cli).not.toHaveBeenCalled();
    // A CLI login is OpenCode's own: with no saved key and no CLI reading, there is no row whatever its environment holds.
    const signedIn = account("opencode", { environment: { OPENCODE_AUTH_CONTENT: JSON.stringify({ "opencode-go": { type: "api", key: SECRET } }), XDG_DATA_HOME: "/tmp/fixture" } });
    expect((await fetchPlanUsage([signedIn], { fetch: fetchImpl, now: () => NOW, env: {} })).providers).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reads an OpenCode CLI login through the CLI when no key is saved", async () => {
    const cliReply = {
      data: {
        go: {
          rolling: { percent: 8, limited: false, resetsAt: 1_797_593_811_000 },
          weekly: { percent: 23, limited: false, resetsAt: 1_797_811_200_000 },
          monthly: { percent: 11, limited: false, resetsAt: 1_799_976_712_000 },
        },
      },
    };
    const cli = vi.fn<PlanUsageCli>(async () => cliReply);
    const fetchImpl = vi.fn(noFetch);
    const report = await fetchPlanUsage([account("opencode", { id: "go-cli", environment: { XDG_DATA_HOME: "/tmp/fixture" } })], { fetch: fetchImpl, cli, now: () => NOW, env: {} });
    expect(cli).toHaveBeenCalledOnce();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(report.providers[0]).toMatchObject({
      id: "go-cli", driver: "opencode", ok: true, error: null, plan: "Go",
      fiveHour: { available: true, usedPercent: 8, remainingPercent: 92 },
      weekly: { available: true, usedPercent: 23 },
    });
    expect(report.providers[0]?.extra[0]).toMatchObject({ label: "Monthly", usedPercent: 11 });
    // A CLI login with no Go meters, or an older CLI with no usage route, leaves no row.
    const noGo = vi.fn<PlanUsageCli>(async () => ({ data: {} }));
    expect((await fetchPlanUsage([account("opencode", { id: "go-none" })], { fetch: fetchImpl, cli: noGo, now: () => NOW, env: {} })).providers).toEqual([]);
    const unsupported = vi.fn<PlanUsageCli>(async () => null);
    expect((await fetchPlanUsage([account("opencode", { id: "go-old" })], { fetch: fetchImpl, cli: unsupported, now: () => NOW, env: {} })).providers).toEqual([]);
  });

  it("reads a Copilot plan's monthly limits, and leaves out an account with none", async () => {
    const accounts = planAccountsFromInstances({ githubCopilot: { driver: "copilotAgent" } });
    const limits = [{ label: "Monthly", usedPercent: 60, resetsAt: "2026-12-01T00:00:00.000Z" }];
    const cli = vi.fn<PlanUsageCli>(async () => ({ login: "octo", plan: "Copilot Business", limits }));
    const read = (reply = cli) => fetchPlanUsage(accounts, { fetch: noFetch, cli: reply, now: () => NOW });
    const report = await read();
    expect(report.providers).toEqual([{
      id: "githubCopilot", name: "GitHub Copilot", driver: "copilot", plan: "Copilot Business", ok: true, error: null, models: [],
      fiveHour: expect.objectContaining({ available: false }), weekly: expect.objectContaining({ available: false }),
      extra: [{ label: "Monthly", usedPercent: 60, remainingPercent: 40, resetsAt: "2026-12-01T00:00:00.000Z" }],
    }]);
    expect(JSON.stringify(report)).not.toContain("octo");
    clearPlanUsageCache();
    expect((await read(vi.fn(async () => null))).providers).toEqual([]);
  });

  /** A 200 that carries no meter is an unreadable answer, not an empty allowance. */
  it("does not call a 200 without meters a working row", async () => {
    const report = await fetchPlanUsage([account("opencode", { environment: { OPENCODE_API_KEY: SECRET } })], { fetch: async () => jsonResponse({}), now: () => NOW });
    expect(report.providers[0]).toMatchObject({ ok: false, error: "OpenCode returned an unexpected usage response" });
  });

  /** No Go plan is a quiet row; a refused key is named. */
  it("keeps the OpenCode row when there is no Go plan, and names a refused key", async () => {
    const instances = [account("opencode", { environment: { OPENCODE_API_KEY: SECRET } })];
    const noGo = await fetchPlanUsage(instances, { fetch: async () => jsonResponse({ _tag: "Forbidden" }, 403), now: () => NOW });
    expect(noGo.providers[0]).toMatchObject({ ok: true, error: null, plan: null, fiveHour: { available: false }, extra: [] });
    const refused = await fetchPlanUsage(instances, { fetch: async () => jsonResponse({ error: "unauthorized" }, 401), now: () => NOW });
    expect(refused.providers[0]).toMatchObject({ ok: false, error: "OpenCode refused the saved credentials" });
  });

  it("reads no usage for a ChatGPT-plan provider, whose sign-in is not the shared Codex login", async () => {
    const accounts = planAccountsFromInstances({
      codex: { driver: "codex" },
      chatgpt: { driver: "codex", displayName: "ChatGPT plan", config: { authMode: "chatgpt-plan" } },
    });
    // Still listed, so a refusal-based hold names it properly.
    expect(accounts).toEqual([
      { id: "codex", name: "Codex", driver: "codex", environment: {} },
      { id: "chatgpt", name: "ChatGPT plan", driver: "codex", environment: {}, noUsage: true },
    ]);
    const cli = vi.fn<PlanUsageCli>(async () => codexReply(100));
    const report = await fetchPlanUsage(accounts, { fetch: noFetch, cli, now: () => NOW });
    expect(cli.mock.calls.map(([entry]) => entry.id)).toEqual(["codex"]);
    expect(report.providers.map((row) => row.id)).toEqual(["codex"]);
  });

  it("lists each Cloud ChatGPT account under its own Codex home", () => {
    const accounts = planAccountsFromInstances({
      codex: { driver: "codex" },
      chatgpt: { driver: "codex", displayName: "ChatGPT plan", config: { authMode: "chatgpt-plan" } },
      "chatgpt-work": { driver: "codex", displayName: "Work", config: { authMode: "chatgpt-plan" } },
    }, { OMB_CLOUD_ROLE: "home" });
    expect(accounts).toEqual([
      { id: "codex", name: "Codex", driver: "codex", environment: {} },
      { id: "chatgpt", name: "ChatGPT plan", driver: "codex", environment: { CODEX_HOME: chatgptAccountHome("chatgpt") } },
      { id: "chatgpt-work", name: "Work", driver: "codex", environment: { CODEX_HOME: chatgptAccountHome("chatgpt-work") } },
    ]);
  });

  it("reads every Claude instance with no setting, and none whose config sets usageMeter to false or runs on its API key", async () => {
    const accounts = planAccountsFromInstances({
      claude: { driver: "claudeAgent" },
      work: { driver: "claudeAgent", displayName: "Work", config: { configDir: "/tmp/claude-work" } },
      quiet: { driver: "claudeAgent", displayName: "Quiet", config: { usageMeter: false } },
      api: { driver: "claudeAgent", displayName: "Claude (API key)", config: { requireApiKey: true } },
    });
    // Still listed, so a refused turn's hold names the account and fails over.
    expect(accounts).toEqual([
      { id: "claude", name: "Claude", driver: "claude", environment: {} },
      { id: "work", name: "Work", driver: "claude", environment: {}, configDir: "/tmp/claude-work" },
      { id: "quiet", name: "Quiet", driver: "claude", environment: {}, noUsage: true },
      { id: "api", name: "Claude (API key)", driver: "claude", environment: {}, noUsage: true },
    ]);
    const cli = vi.fn<PlanUsageCli>(async () => claudeReply(38));
    const report = await fetchPlanUsage(accounts, { fetch: noFetch, cli, now: () => NOW });
    expect(cli.mock.calls.map(([entry]) => entry.id)).toEqual(["claude", "work"]);
    expect(report.providers.map((row) => [row.id, row.ok])).toEqual([["claude", true], ["work", true]]);
  });

  it("never serves a cached report across a usageMeter change", async () => {
    const cli = vi.fn<PlanUsageCli>(async () => claudeReply(1));
    const load = (config: Record<string, unknown>) => loadPlanUsage({
      accounts: planAccountsFromInstances({ claude: { driver: "claudeAgent", config } }), cli, now: NOW,
    });
    expect((await load({})).providers.map((row) => row.id)).toEqual(["claude"]);
    expect((await load({ usageMeter: false })).providers).toEqual([]);
    expect((await load({})).providers.map((row) => row.id)).toEqual(["claude"]);
  });
});
