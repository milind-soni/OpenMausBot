import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearPlanUsageCache, fetchPlanUsage, loadPlanUsage, planAccountsFromInstances, type PlanAccount } from "./plan-usage.ts";
import * as procs from "./procs.ts";
import { distrustHomePrograms } from "./bot-box/program-trust.ts";
import { engineLimitFromUsage, LimitResetClock } from "./limit-resets.ts";

const at = "2026-12-17T06:00:00.000Z";
const account: PlanAccount = { id: "personal", name: "Personal", driver: "grok", environment: {} };
const secret = "usage-fixture-private";
const cli = vi.fn(async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 17 } } }));
const fetch = vi.fn(async () => { throw new Error("unexpected network read"); });
// grok-build's own sample for the reply (crates/codegen/xai-grok-shell/src/extensions/billing.rs tests), with the
// subscription_tier its handler adds beside `config`.
const BILLING = {
  config: {
    creditUsagePercent: 42.5,
    currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-06-01T00:00:00Z", end: "2026-06-08T00:00:00Z" },
    onDemandCap: { val: 5000 }, onDemandUsed: { val: 300 }, prepaidBalance: { val: 1250 }, isUnifiedBillingUser: true,
    productUsage: [{ product: "PRODUCT_GROK_BUILD", usagePercent: 61.2 }],
    history: [{ period: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-05-25T00:00:00Z", end: "2026-06-01T00:00:00Z" }, onDemandUsed: { val: 120 } }],
  },
  subscription_tier: "SuperGrok Heavy",
};
const read = async (body: unknown) => (await fetchPlanUsage([account], { grok: async () => body, cli, fetch })).providers;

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

  it("reads SuperGrok's weekly pool from Grok's x.ai/billing reply, with no five-hour window and no hold", async () => {
    const rows = await read(BILLING);
    expect(rows).toEqual([{
      id: account.id, name: account.name, driver: "grok", ok: true, error: null, plan: "SuperGrok Heavy", extra: [], models: [],
      weekly: { available: true, usedPercent: 42.5, remainingPercent: 57.5, resetsAt: "2026-06-08T00:00:00.000Z" },
      fiveHour: { available: false, usedPercent: null, remainingPercent: null, resetsAt: null },
    }]);
    expect(engineLimitFromUsage(rows[0]!)).toBeNull();
    expect(cli).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("counts a unified-billing weekly period with no percent as 0% used and accepts the reply wrapped in result", async () => {
    const config = { isUnifiedBillingUser: true, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-06-01T00:00:00Z", end: "2026-06-08T00:00:00Z" } };
    expect((await read({ config }))[0]?.weekly).toEqual({ available: true, usedPercent: 0, remainingPercent: 100, resetsAt: "2026-06-08T00:00:00.000Z" });
    expect(await read({ config: { currentPeriod: config.currentPeriod } })).toEqual([]);
    expect((await read({ result: BILLING }))[0]?.weekly.usedPercent).toBe(42.5);
  });

  it("leaves out legacy monthly, unrecognized and failed replies", async () => {
    const weekly = BILLING.config.currentPeriod;
    for (const body of [{}, { config: null }, { weekly: { usedPercent: 42 } },
      // grok-build's legacy GetGrokBuildBillingConfig sample: a monthly credit budget, not SuperGrok's weekly pool.
      { config: { monthlyLimit: { val: 2000 }, used: { val: 1234 }, billingPeriodStart: "2025-04-01T00:00:00Z", billingPeriodEnd: "2025-05-01T00:00:00Z" } },
      { config: { creditUsagePercent: 40, currentPeriod: { ...weekly, type: "USAGE_PERIOD_TYPE_MONTHLY" } } },
      { config: { creditUsagePercent: 40, currentPeriod: { ...weekly, type: "USAGE_PERIOD_TYPE_BIWEEKLY" } } },
      { config: { creditUsagePercent: 40, currentPeriod: { ...weekly, type: "NOT_WEEKLY" } } },
      { config: { creditUsagePercent: 40 } },
      { config: { creditUsagePercent: "40", currentPeriod: weekly } },
      { config: { creditUsagePercent: -1, currentPeriod: weekly } },
      { config: { creditUsagePercent: Number.NaN, currentPeriod: weekly } }]) {
      expect(await read(body)).toEqual([]);
    }
    const report = await fetchPlanUsage([account], { grok: async () => { throw new Error(secret); }, cli, fetch });
    expect(report.providers).toMatchObject([{ ok: false, error: expect.stringContaining("Try again") }]);
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(await read(null)).toMatchObject([{ ok: false }]);
  });

  it("never launches Grok for a background check or lets it suppress a foreground read", async () => {
    const grok = vi.fn(async () => BILLING);
    const input = { accounts: [account], grok, waitForGrok: true };
    const background = await loadPlanUsage({ ...input, background: true });
    expect(grok).not.toHaveBeenCalled();
    expect(background.providers).toEqual([]);
    expect((await loadPlanUsage(input)).providers[0]?.weekly.usedPercent).toBe(42.5);
    expect(grok).toHaveBeenCalledTimes(1);
  });

  it("returns a Grok-only primary report before queued agents finish", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const accounts = [account, { ...account, id: "two" }];
    const grok = vi.fn(async () => pending);
    const input = { accounts, grok, cli, fetch };
    try {
      const first = await loadPlanUsage(input);
      expect(first.grokPending).toBe(true);
      expect(grok).toHaveBeenCalledTimes(1);
    } finally {
      finish(BILLING);
    }
    const complete = await loadPlanUsage({ ...input, waitForGrok: true });
    expect(complete.providers.map(row => row.weekly.usedPercent)).toEqual([42.5, 42.5]);
    expect(grok).toHaveBeenCalledTimes(2);
  }, 3000);

  it("skips a replaced CLI at dequeue and drops results from a replaced account", async () => {
    let finish!: (value: unknown) => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise(resolve => { finish = resolve; });
    const grok = vi.fn(async () => { started(); return pending; });
    let current = true;
    const accounts = [account, { ...account, id: "second" }].map(item => ({ ...item, stillCurrent: () => current }));
    const result = loadPlanUsage({ accounts, grok, cli, fetch, waitForGrok: true });
    await ready;
    current = false;
    finish(BILLING);
    expect((await result).providers).toEqual([]);
    expect(grok).toHaveBeenCalledTimes(1);
    current = true;
    await loadPlanUsage({ accounts, grok, cli, fetch, waitForGrok: true });
    expect(grok).toHaveBeenCalledTimes(3);
  });

  it("shares simultaneous reads without delaying other providers or mixing homes", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => { finish = resolve; });
    const grok = vi.fn(async () => pending);
    const input = { accounts: [account], waitForGrok: true, cli, fetch, grok };
    const first = loadPlanUsage(input);
    const second = loadPlanUsage({ ...input, refresh: true });
    const mixed = await loadPlanUsage({ ...input, accounts: [account, { ...account, id: "other", driver: "claude" }] });
    expect(mixed.providers.find(row => row.id === "other")?.fiveHour.usedPercent).toBe(17);
    expect(mixed.providers.find(row => row.id === account.id)?.ok).toBe(false);
    finish(BILLING);
    for (const report of await Promise.all([first, second])) expect(report.providers[0]?.weekly.usedPercent).toBe(42.5);
    expect(grok).toHaveBeenCalledTimes(1);
    await loadPlanUsage({ ...input, accounts: [{ ...account, environment: { GROK_HOME: "/different" } }] });
    expect(grok).toHaveBeenCalledTimes(2);
    await loadPlanUsage({ ...input, env: { HOME: "/separate" } });
    expect(grok).toHaveBeenCalledTimes(3);
  });

  it("asks the configured CLI over ACP with the account's sign-in and no API key, and hides what it cannot read", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "grok-usage-")));
    try {
      const file = join(home, "acp fixture.cjs");
      const agent = (answer: string) => writeFileSync(file, `
        if (process.argv.slice(2).join(" ") !== "agent --no-leader stdio" || process.env.GROK_HOME !== __dirname || process.env.XAI_API_KEY) process.exit(1);
        const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
        let pending = "";
        process.stdin.on("data", (chunk) => {
          pending += chunk;
          for (let at = pending.indexOf("\\n"); at >= 0; at = pending.indexOf("\\n")) {
            const request = JSON.parse(pending.slice(0, at));
            pending = pending.slice(at + 1);
            if (request.method === "initialize") {
              // The agent's own traffic can reuse our ids before the reply.
              send({ id: 2, method: "session/request_permission", params: {} });
              send({ method: "_x.ai/models/update", params: {} });
              send({ id: request.id, result: { protocolVersion: 1, agentInfo: { name: "grok" } } });
            }
            else { ${answer} }
          }
        });
      `);
      const billing = JSON.stringify(BILLING);
      const accounts = [{ ...account, cli: `"${process.execPath}" "${file}"`, environment: { GROK_HOME: home, XAI_API_KEY: secret } }];
      const load = async () => (await loadPlanUsage({ accounts, waitForGrok: true, refresh: true, cli, fetch, timeoutMs: 3_000 })).providers;

      agent(`send({ id: request.id, result: ${billing} });`);
      expect(await load()).toMatchObject([{ ok: false }]);
      writeFileSync(join(home, "auth.json"), "{}");
      distrustHomePrograms(home);
      try {
        expect((await load()).some(row => row.ok)).toBe(false);
      } finally {
        distrustHomePrograms(null);
      }
      expect((await load())[0]?.weekly.usedPercent).toBe(42.5);

      const stop = procs.killCliTree;
      const unconfirmed = vi.spyOn(procs, "killCliTree").mockResolvedValue(false);
      try {
        const first = await load();
        const next = await load();
        expect(unconfirmed).toHaveBeenCalledTimes(1);
        expect(first).toMatchObject([{ ok: false }]);
        expect(next).toMatchObject([{ ok: false }]);
      } finally {
        const children = unconfirmed.mock.calls.map(([child]) => child);
        unconfirmed.mockRestore();
        // The reader frees its slot on each child's close, which can follow the stop under load.
        const closed = children.map(child => new Promise(resolve => child.once("close", resolve)));
        await Promise.all(children.map(child => stop(child, 1000)));
        await Promise.all(closed);
      }

      agent(`if (request.method === "_x.ai/billing") send({ id: request.id, error: { code: -32601, message: "Method not found" } });
        else if (request.method === "x.ai/billing") send({ id: request.id, result: ${billing} });`);
      expect((await load())[0]?.weekly.usedPercent).toBe(42.5);

      for (const answer of [
        `send({ id: request.id, error: { code: -32000, message: "Billing data requires auth with grok.com." } });`,
        `send({ id: request.id, error: { code: -32601, message: "Method not found" } });`,
        `process.stdout.write("not JSON\\n"); process.exit(0);`,
        "",
      ]) {
        agent(answer);
        const rows = await load();
        if (answer.includes("-32601")) expect(rows).toEqual([]);
        else expect(rows).toMatchObject([{ ok: false }]);
      }
      expect(cli).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
