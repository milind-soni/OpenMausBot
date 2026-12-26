import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { memberAudience, roomAudience, TEAM_AUDIENCE } from "./audience.ts";
import type { InstanceConfigMap, ProviderSnapshot } from "./contracts.ts";
import { audienceHome } from "./engine-homes/layout.ts";
import { accountReadableFrom, engineLimitsFor, type EngineLimitInstance } from "./engine-limits.ts";
import type { PlanProviderRow, PlanUsageReport } from "./plan-usage.ts";
import { createEngineLimitsRoutes, ENGINE_LIMITS_GUEST } from "./routes/engine-limits.ts";
import { PASS } from "./routes/table.ts";

const DATA = "/data";
const AT = "2026-11-02T10:00:00.000Z";
const closed = { available: false, remainingPercent: null, usedPercent: null, resetsAt: null };
const open = (used: number, resetsAt: string | null = "2026-11-02T12:00:00.000Z") => ({ available: true, usedPercent: used, remainingPercent: 100 - used, resetsAt });
const row = (id: string, extra: Partial<PlanProviderRow> = {}): PlanProviderRow => ({
  id, name: id, driver: "claude", plan: "max", ok: true, error: null, fiveHour: open(40.25), weekly: open(70), extra: [], models: [], ...extra,
});
const instance = (instanceId: string, driverKind = "claudeAgent", displayName: string | undefined = "Claude", enabled = true): EngineLimitInstance => ({ instanceId, driverKind, displayName, enabled });
const ready: ProviderSnapshot = { state: "available", authenticated: true, billing: "subscription" };
const report = (...providers: PlanProviderRow[]): PlanUsageReport => ({ fetchedAt: AT, providers });
const read = (input: Partial<Parameters<typeof engineLimitsFor>[0]> & { instances: EngineLimitInstance[] }) => engineLimitsFor({
  configs: {}, status: () => ready, report: report(), turn: TEAM_AUDIENCE, dataDir: DATA, ...input,
});

describe("usage limits a bot reads", () => {
  it("gives percent, reset and when it was checked, for every window the account reports", () => {
    const [account] = read({
      instances: [instance("claude")],
      report: report(row("claude", {
        extra: [{ label: "Extra Usage", usedPercent: 5, remainingPercent: 95, resetsAt: null }],
        models: [{ name: "Opus", windows: [{ label: "Weekly", usedPercent: 80, remainingPercent: 20, resetsAt: AT }] }],
      })),
    });
    expect(account).toEqual({
      account: "Claude", engine: "claudeAgent", status: "ok", plan: "max", checkedAt: AT,
      windows: [
        { name: "5-hour", usedPercent: 40.3, resetsAt: "2026-11-02T12:00:00.000Z" },
        { name: "weekly", usedPercent: 70, resetsAt: "2026-11-02T12:00:00.000Z" },
        { name: "Extra Usage", usedPercent: 5, resetsAt: null },
        { name: "Opus Weekly", usedPercent: 80, resetsAt: AT },
      ],
    });
  });

  it("reads an Antigravity account's limits from its CLI report", () => {
    const antigravity = instance("antigravity", "antigravityAgent", "Antigravity");
    const base = { account: "Antigravity", engine: "antigravityAgent" };
    expect(read({ instances: [antigravity], report: report(row("antigravity", { name: "Antigravity", driver: "antigravity", plan: null })) })).toEqual([{
      ...base, status: "ok", checkedAt: AT,
      windows: [{ name: "5-hour", usedPercent: 40.3, resetsAt: "2026-11-02T12:00:00.000Z" }, { name: "weekly", usedPercent: 70, resetsAt: "2026-11-02T12:00:00.000Z" }],
    }]);
    expect(read({ instances: [antigravity] })).toEqual([{ ...base, status: "unsupported", checkedAt: null, windows: [], why: "This AI does not report usage limits to this app." }]);
    expect(read({ instances: [antigravity], report: report(row("antigravity", { driver: "antigravity", ok: false, error: "Sign in again in Antigravity", fiveHour: closed, weekly: closed })) }))
      .toEqual([{ ...base, status: "unknown", checkedAt: AT, windows: [], why: "Sign in again in Antigravity" }]);
  });

  it("reads a Copilot account's monthly limit", () => {
    const monthly = { label: "Monthly", usedPercent: 60, remainingPercent: 40, resetsAt: AT };
    expect(read({
      instances: [instance("copilot", "copilotAgent", "GitHub Copilot")],
      report: report(row("copilot", { driver: "copilot", plan: "Copilot Business", fiveHour: closed, weekly: closed, extra: [monthly] })),
    })).toEqual([{ account: "GitHub Copilot", engine: "copilotAgent", status: "ok", plan: "Copilot Business", checkedAt: AT, windows: [{ name: "Monthly", usedPercent: 60, resetsAt: AT }] }]);
  });

  it("tells unknown from unsupported", () => {
    const accounts = read({
      instances: [instance("signed-out", "claudeAgent", "Signed out"), instance("quiet", "codex", "Quiet"), instance("kimi", "kimiAgent", "Kimi"), instance("key", "claudeAgent", "Key"), instance("local", "codex", "Local")],
      status: (id) => id === "key" ? { ...ready, billing: "metered" } : id === "local" ? { ...ready, billing: "local" } : ready,
      report: report(
        row("signed-out", { ok: false, error: "Sign in again in Claude", fiveHour: closed, weekly: closed }),
        row("quiet", { fiveHour: closed, weekly: closed, plan: null }),
        row("key"),
        row("local"),
      ),
    });
    expect(accounts.map(({ account, status, checkedAt, windows, why }) => ({ account, status, checkedAt, windows: windows.length, why }))).toEqual([
      { account: "Signed out", status: "unknown", checkedAt: AT, windows: 0, why: "Sign in again in Claude" },
      { account: "Quiet", status: "unknown", checkedAt: AT, windows: 0, why: "The account answered but reported no usage windows." },
      { account: "Kimi", status: "unsupported", checkedAt: null, windows: 0, why: "This AI does not report usage limits to this app." },
      { account: "Key", status: "unsupported", checkedAt: null, windows: 0, why: "This AI does not report usage limits to this app." },
      { account: "Local", status: "unsupported", checkedAt: null, windows: 0, why: "This AI does not report usage limits to this app." },
    ]);
  });

  it("explains a direct ChatGPT plan's unavailable quota without borrowing another account's row", () => {
    const accounts = read({
      instances: [instance("codex", "codex", "Codex"), instance("student", "codex", "student")],
      configs: { student: { driver: "codex", config: { authMode: "chatgpt-plan" } } },
      status: (id) => id === "student" ? { ...ready, chatgptPlan: true } : ready,
      report: report(row("codex", { driver: "codex" })),
    });
    expect(accounts[0]).toMatchObject({ account: "Codex", status: "ok" });
    expect(accounts[1]).toEqual({
      account: "student", engine: "codex", status: "unsupported", checkedAt: null, windows: [],
      why: "OpenAI does not expose remaining ChatGPT plan usage to apps signed in with Continue with ChatGPT. ChatGPT shows it on its own Usage page: https://chatgpt.com/#settings/Usage",
    });
  });

  it("shows a Grok subscription's reported weekly limit and no guessed window when absent", () => {
    const instances = [instance("personal", "grokAgent", "Grok")];
    expect(read({ instances, report: report(row("personal", { driver: "grok", plan: null, fiveHour: closed })) })).toEqual([{
      account: "Grok", engine: "grokAgent", status: "ok", checkedAt: AT,
      windows: [{ name: "weekly", usedPercent: 70, resetsAt: "2026-11-02T12:00:00.000Z" }],
    }]);
    expect(read({ instances })[0]).toMatchObject({ status: "unsupported", windows: [] });
  });

  it("does not borrow a cached provider timestamp for pending Grok reads", () => {
    const instances = [instance("personal", "grokAgent"), instance("claude")];
    const pending = row("personal", { driver: "grok", ok: false });
    const result = read({ instances, report: { ...report(pending, row("claude")), grokPending: true } });
    expect(result.map(item => item.checkedAt)).toEqual([null, AT]);
  });

  it("reports failed billing as unknown with retry guidance", () => {
    const instances = [instance("personal", "grokAgent", "Grok")];
    const failed = row("personal", { driver: "grok", ok: false, error: "Try again later.", fetchedAt: AT });
    expect(read({ instances, report: report(failed) })).toMatchObject([{ status: "unknown", why: "Try again later.", windows: [] }]);
  });

  it("omits a signed-out Grok subscription even with a cached report", () => {
    const instances = [instance("personal", "grokAgent", "Grok")];
    expect(read({ instances, status: () => ({ ...ready, authenticated: false }),
      report: report(row("personal", { driver: "grok" })) })).toEqual([]);
  });

  it("calls a Grok Build account unsupported and points to Cursor's dashboard, reading nothing", () => {
    const [account] = read({ instances: [instance("grokBuild", "grokBuild", "Grok Build")], report: report() });
    expect(account).toEqual({
      account: "Grok Build", engine: "grokBuild", status: "unsupported", checkedAt: null, windows: [],
      why: "Grok Build does not report usage limits to this app. Cursor shows the account's usage on its own dashboard: https://cursor.com/dashboard",
    });
  });

  it("lists an OpenCode Go account's allowance like the other plans", () => {
    const [account] = read({
      instances: [instance("oc", "opencodeGo", "OpenCode")],
      report: report(row("oc", { driver: "opencode", plan: "Go", fiveHour: open(30), weekly: open(55) })),
    });
    expect(account).toMatchObject({ account: "OpenCode", engine: "opencodeGo", status: "ok", plan: "Go" });
    expect(account?.windows.map((window) => window.name)).toEqual(["5-hour", "weekly"]);
  });

  it("says unknown, not unsupported, when the read itself failed", () => {
    expect(read({ instances: [instance("claude"), instance("kimi", "kimiAgent", "Kimi")], report: null }).map((account) => account.status)).toEqual(["unknown", "unsupported"]);
  });

  it("leaves out an engine that is off, not installed, or a signed-out one that reports nothing", () => {
    const accounts = read({
      instances: [instance("off", "claudeAgent", "Off", false), instance("missing"), instance("kimi", "kimiAgent", "Kimi")],
      status: (id) => id === "missing" ? { state: "unavailable", reason: "no CLI" } : id === "kimi" ? { ...ready, authenticated: false } : ready,
      report: report(row("off"), row("missing")),
    });
    expect(accounts).toEqual([]);
  });

  it("carries no credential, account id, sign-in folder or address", () => {
    const secret = "sk-ant-oat01-secret";
    const text = JSON.stringify(read({
      instances: [instance("claude-5f1c9a", "claudeAgent", "ada@example.com"), instance("second", "claudeAgent", "ada@example.com")],
      configs: { "claude-5f1c9a": { driver: "claudeAgent", environment: { ANTHROPIC_API_KEY: secret }, config: { configDir: "/home/ada/.claude-work" } } },
      status: () => ({ ...ready, account: { email: "ada@example.com", organization: "Acme" } }),
      report: report(row("claude-5f1c9a"), row("second")),
    }));
    for (const leak of [secret, "claude-5f1c9a", ".claude-work", "@", "Acme"]) expect(text).not.toContain(leak);
    expect(JSON.parse(text).map((account: { account: string }) => account.account)).toEqual(["claudeAgent", "claudeAgent 2"]);
  });
});

describe("a Team Cloud's audience rule", () => {
  const ada = memberAudience("ada"), bob = memberAudience("bob");
  const adaHome = audienceHome(DATA, ada);
  const inHome: InstanceConfigMap[string] = { driver: "claudeAgent", config: { configDir: join(adaHome, ".claude") } };
  const inEnv: InstanceConfigMap[string] = { driver: "codex", environment: { CODEX_HOME: join(adaHome, ".codex") } };
  const inPeople: InstanceConfigMap[string] = { driver: "claudeAgent", config: { configDir: join(DATA, "people", "ada", "claude") } };

  it("a member's turn reads their own account and the team's, never another member's", () => {
    for (const entry of [inHome, inEnv, inPeople]) {
      expect(accountReadableFrom(entry, ada, DATA)).toBe(true);
      expect(accountReadableFrom(entry, bob, DATA)).toBe(false);
      expect(accountReadableFrom(entry, TEAM_AUDIENCE, DATA)).toBe(false);
      expect(accountReadableFrom(entry, roomAudience("r1"), DATA)).toBe(false);
    }
    const team: InstanceConfigMap[string] = { driver: "claudeAgent", config: { configDir: join(audienceHome(DATA, TEAM_AUDIENCE), ".claude") } };
    expect(accountReadableFrom(team, bob, DATA)).toBe(true);
    expect(accountReadableFrom({ driver: "claudeAgent" }, bob, DATA)).toBe(true);
    expect(accountReadableFrom(undefined, bob, DATA)).toBe(true);
  });

  it("leaves another member's account out of what a bot reads", () => {
    const instances = [instance("ada", "claudeAgent", "Ada's Claude"), instance("team", "claudeAgent", "Team Claude")];
    const configs = { ada: inHome, team: { driver: "claudeAgent" } } as InstanceConfigMap;
    const input = { instances, configs, report: report(row("ada"), row("team")) };
    expect(read({ ...input, turn: bob }).map((account) => account.account)).toEqual(["Team Claude"]);
    expect(read({ ...input, turn: ada }).map((account) => account.account)).toEqual(["Ada's Claude", "Team Claude"]);
  });
});

describe("the internal route", () => {
  const route = (over: Partial<Parameters<typeof createEngineLimitsRoutes>[0]> = {}) => {
    const load = vi.fn(async () => report(row("claude")));
    const deps = { instances: () => [instance("claude")], configs: () => ({ claude: { driver: "claudeAgent" } }) as InstanceConfigMap, status: () => ready, load, audienceOf: () => TEAM_AUDIENCE, guestDriven: () => false, dataDir: DATA, ...over };
    return { load, run: createEngineLimitsRoutes(deps) };
  };
  const call = async (run: ReturnType<typeof route>["run"], method = "GET", path = "/api/internal/engine-limits") => {
    const json = vi.fn();
    const passed = await run({ method, path, res: {} as never, json: json as never, threadId: "t" });
    return { passed, status: json.mock.calls[0]?.[1], body: json.mock.calls[0]?.[2] as { text?: string; error?: string } | undefined };
  };

  it("answers the accounts as text the tool hands to the bot", async () => {
    const { run, load } = route();
    const { status, body } = await call(run);
    expect(status).toBe(200);
    expect(JSON.parse(body!.text!).accounts[0]).toMatchObject({ account: "Claude", status: "ok" });
    expect(load).toHaveBeenCalledWith([expect.objectContaining({ id: "claude", driver: "claude" })]);
  });

  it("asks for the Antigravity account's usage too", async () => {
    const { run, load } = route({
      instances: () => [instance("claude"), instance("antigravity", "antigravityAgent", "Antigravity")],
      configs: () => ({ claude: { driver: "claudeAgent" }, antigravity: { driver: "antigravityAgent" } }) as InstanceConfigMap,
    });
    await call(run);
    expect(load).toHaveBeenCalledWith([expect.objectContaining({ id: "claude", driver: "claude" }), expect.objectContaining({ id: "antigravity", driver: "antigravity" })]);
  });

  it("checks the live CLI when a queued billing read starts", async () => {
    let cli = "/original";
    const checks: Array<boolean | undefined> = [];
    const { run } = route({
      instances: () => [instance("personal", "grokAgent")],
      configs: () => ({ personal: { driver: "grokAgent", config: { cli } } }) as InstanceConfigMap,
      load: async accounts => {
        const stillCurrent = accounts[0]?.stillCurrent;
        checks.push(stillCurrent?.());
        cli = "/replacement";
        checks.push(stillCurrent?.());
        return report(row("personal", { driver: "grok", plan: "old" }));
      },
    });
    const { body } = await call(run);
    expect(checks).toEqual([true, false]);
    expect(JSON.parse(body!.text!).accounts[0]?.status).toBe("unknown");
  });

  it("only starts billing reads for visible, available subscriptions", async () => {
    const ids = ["visible", "private", "out", "missing", "paid"];
    const { run, load } = route({
      instances: () => ids.map(id => instance(id, "grokAgent")),
      configs: () => Object.fromEntries(ids.map(id => [id, { driver: "grokAgent", environment: id === "private"
        ? { GROK_HOME: join(audienceHome(DATA, memberAudience("other")), ".grok") } : {} }])) as InstanceConfigMap,
      status: id => id === "missing" ? undefined : id === "paid" ? { ...ready, billing: "metered" } : { ...ready, billing: undefined, authenticated: id !== "out" },
    });
    await call(run);
    expect(load).toHaveBeenCalledWith([expect.objectContaining({ id: "visible" })]);
  });

  it("refuses a turn someone else started, without reading anything", async () => {
    const { run, load } = route({ guestDriven: () => true });
    const { status, body } = await call(run);
    expect(status).toBe(403);
    expect(body?.error).toBe(ENGINE_LIMITS_GUEST);
    expect(load).not.toHaveBeenCalled();
  });

  it("a failed read still answers, as unknown", async () => {
    const { run } = route({ load: async () => { throw new Error("offline"); } });
    const { body } = await call(run);
    expect(JSON.parse(body!.text!).accounts[0]).toMatchObject({ status: "unknown", checkedAt: null });
  });

  it("leaves other paths and methods alone", async () => {
    const { run } = route();
    expect((await call(run, "POST")).passed).toBe(PASS);
    expect((await call(run, "GET", "/api/internal/other")).passed).toBe(PASS);
  });
});
