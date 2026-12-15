import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearPlanUsageCache, fetchPlanUsage, loadPlanUsage, planAccountsFromInstances, type PlanAccount } from "./plan-usage.ts";
import { engineLimitFromUsage, LimitResetClock } from "./limit-resets.ts";

const at = "2026-12-17T06:00:00.000Z";
const account: PlanAccount = { id: "personal", name: "Personal", driver: "grok", environment: {} };
const secret = "usage-fixture-private";
const credentials = { read: vi.fn(async () => ({ token: secret, accountId: null, expired: false })) };
const fetch = vi.fn(async () => { throw new Error("unexpected network read"); });
const read = async (body: unknown) => (await fetchPlanUsage([account], { grok: async () => body, credentials, fetch })).providers;

afterEach(() => {
  clearPlanUsageCache();
  vi.clearAllMocks();
});

describe("Grok plan usage", () => {
  it("uses only the subscription driver and keeps its CLI and account environment", () => {
    expect(planAccountsFromInstances({
      personal: { driver: "grokAgent", displayName: "Personal", config: { cli: "/opt/grok" }, environment: { GROK_HOME: "/test/personal" } },
      disabled: { driver: "grokAgent", enabled: false },
      optedOut: { driver: "grokAgent", config: { usageMeter: false } },
      build: { driver: "grokBuild" },
      api: { driver: "grok" },
    })).toEqual([{ ...account, cli: "/opt/grok", environment: { GROK_HOME: "/test/personal" } }]);
  });

  it("keeps the subscription probe out of background hold checks", async () => {
    const loadUsage = vi.fn(async () => ({ providers: [], fetchedAt: at }));
    const clock = new LimitResetClock({ accounts: () => [account], loadUsage });
    await clock.refresh(true);
    expect(loadUsage).not.toHaveBeenCalled();
  });

  it("reports explicit weekly use without inventing a short window, leaking output or blocking turns", async () => {
    const rows = await read({ weekly: { used_percent: 67.5, resets_at: at }, plan: secret, account: secret });
    expect(rows).toEqual([{
      id: account.id, name: account.name, driver: "grok", ok: true, error: null, plan: null, extra: [], models: [],
      weekly: { available: true, usedPercent: 67.5, remainingPercent: 32.5, resetsAt: at },
      fiveHour: { available: false, usedPercent: null, remainingPercent: null, resetsAt: null },
    }]);
    expect(engineLimitFromUsage(rows[0]!)).toBeNull();
    expect(credentials.read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("handles named windows with explicit percentages left, including zero and an absent reset", async () => {
    const [row] = await read({ usage: { weekly: { remainingPercent: 0 }, fiveHour: { usedPercent: 0, resetsAt: Date.parse(at) / 1000 } } });
    expect(row?.weekly).toEqual({ available: true, usedPercent: 100, remainingPercent: 0, resetsAt: null });
    expect(row?.fiveHour).toEqual({ available: true, usedPercent: 0, remainingPercent: 100, resetsAt: at });
    expect(engineLimitFromUsage(row!)).toBeNull();
  });

  it("omits unrecognized or failed reports and never interprets token counts or ambiguous fractions as percentages", async () => {
    for (const body of [null, [], {}, { usage: { tokens: 900 } }, { used_percent: 75 }, { weekly: { usage: 0.6 } },
      { weekly: { usedPercent: "0" } }, { weekly: { used_percent: -1 } }, { weekly: { remaining_percent: 101 } },
      { weekly: { used_percent: Number.NaN } }, { weekly: { used_percent: 70, remaining_percent: 60 } },
      { status: "failed", weekly: { used_percent: 25 } }, { limits: { ok: false, weekly: { used_percent: 25 } } },
      { weekly: { ok: false, usedPercent: 50 } }, { weekly: { usedPercent: 45, used_percent: 67 } },
      { error: secret, weekly: { used_percent: 25 } }]) {
      expect(await read(body)).toEqual([]);
    }
    const report = await fetchPlanUsage([account], { grok: async () => { throw new Error(secret); }, credentials, fetch });
    expect(report.providers).toEqual([]);
    expect(credentials.read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("passes usage --json to the configured CLI with the right sign-in and no API key", async () => {
    const home = mkdtempSync(join(tmpdir(), "grok-usage-"));
    try {
      const file = join(home, "usage fixture.cjs");
      writeFileSync(file, `
        if (process.argv.slice(2).join(" ") !== "usage --json" || process.env.GROK_HOME !== __dirname || process.env.XAI_API_KEY) process.exit(1);
        process.stdout.write(JSON.stringify({ weekly: { usedPercent: 42 } }));
      `);
      const accounts = [{ ...account, cli: `"${process.execPath}" "${file}"`, environment: { GROK_HOME: home, XAI_API_KEY: secret } }];
      const load = () => loadPlanUsage({ accounts, refresh: true, credentials, fetch });
      expect((await load()).providers).toEqual([]);
      writeFileSync(join(home, "auth.json"), "{}");
      expect((await load()).providers[0]?.weekly.usedPercent).toBe(42);
      writeFileSync(file, 'process.stdout.write("not JSON")');
      expect((await load()).providers).toEqual([]);
      writeFileSync(file, 'process.stdout.write(JSON.stringify({ weekly: { usedPercent: 75 } })); process.exitCode = 1');
      expect((await load()).providers).toEqual([]);
      expect(credentials.read).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
