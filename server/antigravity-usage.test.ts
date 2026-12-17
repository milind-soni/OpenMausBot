import { mkdtemp, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { antigravityUsageArgs, antigravityUsageHome, AntigravityUsageSignedOut } from "./antigravity-usage.ts";
import { fetchPlanUsage, parseAntigravityUsage, planAccountsFromInstances, type PlanAccount } from "./plan-usage.ts";

// Trimmed from `agy usage --json` (1.5.30).
const REPORT = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [{
        name: "Gemini Models",
        buckets: [
          { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.36, reset_time: "2026-12-13T01:55:31Z" },
          { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "2026-12-12T16:38:21Z" },
        ],
      }],
    },
  },
};

const account: PlanAccount = { id: "antigravity", name: "Antigravity", driver: "antigravity", environment: {} };
const deps = (antigravity: (account: PlanAccount) => Promise<unknown>) => ({
  fetch: () => { throw new Error("no HTTP for Antigravity"); },
  credentials: { read: () => { throw new Error("no credential file for Antigravity"); } },
  antigravity,
});

describe("Antigravity usage", () => {
  it("reads the 5-hour and weekly buckets", () => {
    const parsed = parseAntigravityUsage(REPORT);
    expect(parsed.fiveHour).toEqual({ available: true, usedPercent: 0, remainingPercent: 100, resetsAt: "2026-12-12T16:38:21.000Z", meter: "Gemini Models" });
    expect(parsed.weekly.remainingPercent).toBeCloseTo(36);
    expect(parsed.weekly.resetsAt).toBe("2026-12-13T01:55:31.000Z");
    expect(parsed.models).toEqual([]);
  });

  it("shows the tightest group up top and lists each group when there are several", () => {
    const second = { name: "Other Models", buckets: [{ window: "5h", remaining_fraction: 0.2, reset_time: null }, { window: "weekly", remaining_fraction: 0.9 }] };
    const parsed = parseAntigravityUsage({ command: { data: { groups: [...REPORT.command.data.groups, second] } } });
    expect(parsed.fiveHour.remainingPercent).toBeCloseTo(20);
    expect(parsed.weekly.remainingPercent).toBeCloseTo(36);
    expect(parsed.models.map((model) => model.name)).toEqual(["Gemini Models", "Other Models"]);
  });

  it("finds nothing in an answer without buckets", () => {
    expect(parseAntigravityUsage({}).fiveHour.available).toBe(false);
    expect(parseAntigravityUsage({ command: { data: { groups: [{ buckets: [{ window: "daily", remaining_fraction: 1 }] }] } } }).weekly.available).toBe(false);
  });

  it("asks the CLI with the command its version knows", () => {
    expect(antigravityUsageArgs("1.5.30")).toEqual(["usage", "--json"]);
    expect(antigravityUsageArgs("1.5.22")).toEqual(["usage", "--json"]);
    expect(antigravityUsageArgs("1.5.21")).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(antigravityUsageArgs("1.5.16")).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(antigravityUsageArgs("1.5.15")).toBeNull();
  });

  it("sets up the read's home once when two reads start together", async () => {
    const profile = await mkdtemp(join(tmpdir(), "agy-usage-"));
    try {
      const [first, second] = await Promise.all([antigravityUsageHome(profile), antigravityUsageHome(profile)]);
      expect(first).toBe(second);
      expect(await readlink(join(first, ".gemini", "antigravity-cli"))).toBe(join(profile, "antigravity-acp"));
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  it("lists an Antigravity account with its saved CLI", () => {
    const accounts = planAccountsFromInstances({ antigravity: { driver: "antigravityAgent", config: { cli: "/usr/local/bin/agy" } } } as never);
    expect(accounts).toMatchObject([{ id: "antigravity", driver: "antigravity", name: "Antigravity", cli: "/usr/local/bin/agy" }]);
  });

  it("reports a row from the CLI, a sign-in prompt, or nothing for the Classic runtime", async () => {
    const ok = await fetchPlanUsage([account], deps(async () => REPORT));
    expect(ok.providers[0]).toMatchObject({ driver: "antigravity", ok: true, error: null });
    const out = await fetchPlanUsage([account], deps(async () => { throw new AntigravityUsageSignedOut("Please sign in"); }));
    expect(out.providers[0]).toMatchObject({ ok: false, error: "Sign in again in Antigravity" });
    const failed = await fetchPlanUsage([account], deps(async () => { throw new Error("timed out"); }));
    expect(failed.providers[0]).toMatchObject({ ok: false, error: "Could not reach Antigravity" });
    const classic = await fetchPlanUsage([account], deps(async () => null));
    expect(classic.providers).toEqual([]);
  });
});
