import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { resetUsageTotalsForTests, type CustomerCapsConfig, type UsageCapsConfig } from "../usage-caps.ts";
import { appendUsage, flushUsageLedger } from "../usage-ledger.ts";
import { capResets, createUsageCapGate, marksOf } from "./usage-cap-gate.ts";

describe("the usage cap gate", () => {
  let dataDir: string;
  let now: Date;
  let caps: UsageCapsConfig | undefined;
  let customers: CustomerCapsConfig | undefined;
  let notices: Array<{ about: string | undefined; title: string; body: string }>;
  let log: string[];
  // Ada works for the customer north, and so does what the conversation "ada-thread" hands on; Bo is the owner's own.
  const gate = (env: NodeJS.ProcessEnv = {}, team = false, tellAdmins?: Parameters<typeof createUsageCapGate>[0]["tellAdmins"]) => createUsageCapGate({
    customers: { saved: () => customers, of: (botId, from) => botId === "a" || from === "ada-thread" ? "north" : undefined },
    teamLayout: () => team, dataDir, caps: () => caps, botName: (botId) => ({ a: "Ada", b: "Bo" } as Record<string, string>)[botId], now: () => now, env,
    notice: (about, title, body) => notices.push({ about, title, body }), log: (line) => log.push(line), tellAdmins,
  });
  const spend = async (at: string, botId: string, costUsd: number, tokens = 1_000, tenant?: string) => {
    appendUsage(dataDir, { at, botId, botName: botId, threadId: "t", instanceId: "claude", driverKind: "claudeAgent", model: "m", input: tokens, output: 0, costUsd, trigger: { kind: "owner" }, ...(tenant ? { tenant } : {}) });
    await flushUsageLedger(dataDir);
    resetUsageTotalsForTests();
  };
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "omb-cap-gate-"));
    resetUsageTotalsForTests();
    now = new Date("2026-09-15T12:00:00Z");
    caps = undefined;
    customers = undefined;
    notices = [];
    log = [];
  });
  afterEach(async () => { await removeTempDir(dataDir); });

  it("lets everything through and says nothing while no cap is set", async () => {
    await spend("2026-09-15T08:00:00.000Z", "a", 500);
    const open = gate();
    open.assertTurn("a", false);
    open.booked("a");
    expect([open.refusal("a", false), open.routineSkip("a", "r1"), open.runText("a", "webhook"), open.handoff("a", "outside")]).toEqual([null, null, null, null]);
    expect(open.view()).toEqual({ stops: "unattended", savedStops: "unattended", server: {}, bots: {}, env: { stops: false, server: [], values: { server: {} } }, caps: [] });
    expect([notices, log]).toEqual([[], []]);
  });

  it("says one line in the log at 80%, and one notice when the cap is reached, however often it is asked", async () => {
    caps = { server: { dailyUsd: 10 } };
    const open = gate();
    await spend("2026-09-15T08:00:00.000Z", "a", 7.9);
    open.booked("a");
    expect([notices, log]).toEqual([[], []]);
    await spend("2026-09-15T09:00:00.000Z", "a", 0.2);
    open.booked("a");
    open.booked("a");
    expect(log).toEqual(["usage cap at 81%: server:day:usd $8.10 of $10.00"]);
    expect(notices).toEqual([]);
    expect(open.refusal("a", false)).toBeNull();

    await spend("2026-09-15T10:00:00.000Z", "b", 2);
    open.booked("b");
    for (let i = 0; i < 5; i += 1) expect(open.refusal("a", false)).toContain("the daily usage cap for all bots ($10.00) is reached");
    open.booked("a");
    const resets = capResets(Date.parse("2026-09-16T00:00:00Z"));
    expect(notices).toEqual([{ about: "b", title: "Usage cap reached",
      body: `Unattended work is skipped until ${resets}: the daily usage cap for all bots ($10.00) is reached. Your own messages still run.` }]);
    expect(log).toHaveLength(2);
    expect(log[1]).toBe("usage cap reached: server:day:usd $10.10 of $10.00; unattended work waits until 2026-09-16T00:00:00.000Z");

    // A restart does not repeat the notice; the next day's cap is a new one.
    expect(JSON.parse(readFileSync(join(dataDir, "usage", "cap-notices.json"), "utf8"))).toEqual({ "server:day:usd": { period: "2026-09-15", limit: 10, warn: true, reached: true } });
    const restarted = gate();
    restarted.booked("a");
    expect(restarted.refusal("a", false)).not.toBeNull();
    expect(notices).toHaveLength(1);
    now = new Date("2026-09-16T00:00:01Z");
    resetUsageTotalsForTests();
    expect(restarted.refusal("a", false)).toBeNull();
    await spend("2026-09-16T00:00:02.000Z", "a", 11);
    now = new Date("2026-09-16T00:00:03Z");
    restarted.booked("a");
    expect(notices).toHaveLength(2);
  });

  it("refuses unattended work with a 409 that names the cap and its reset, and lets a person's own message run", async () => {
    caps = { bots: { a: { monthlyTokens: 5_000 } } };
    await spend("2026-09-10T08:00:00.000Z", "a", 0, 6_000);
    const open = gate();
    open.assertTurn("a", true);
    open.assertTurn("b", false);
    let refused: unknown;
    try { open.assertTurn("a", false); } catch (error) { refused = error; }
    expect(refused).toMatchObject({ status: 409, code: "spend_cap", resetsAt: Date.parse("2026-10-01T00:00:00Z"),
      message: `Not started: Ada’s monthly usage cap (5,000 tokens) is reached. New work starts again by itself after ${capResets(Date.parse("2026-10-01T00:00:00Z"))}, or sooner if the owner raises the cap in Settings → Spending.` });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ about: "a" });

    caps = { stops: "everything", bots: { a: { monthlyTokens: 5_000 } } };
    expect(() => open.assertTurn("a", true)).toThrow(/Ada’s monthly usage cap/);
    caps = { bots: { a: { monthlyTokens: 50_000 } } };
    open.assertTurn("a", false);
  });

  it("says a team's limit without its amount, its place or the hour it resets", async () => {
    caps = { stops: "everything", server: { monthlyUsd: 10 }, bots: { b: { dailyUsd: 1 } } };
    await spend("2026-09-15T08:00:00.000Z", "b", 2);
    const open = gate({}, true);
    expect(open.refusal("b", true)).toBe("Bo's limit is reached. It starts again tomorrow.");
    expect(open.refusal("a", true)).toBeNull();
    await spend("2026-09-15T09:00:00.000Z", "a", 9);
    open.booked("a");
    const line = "The team's limit is reached. Bots start again on Oct 1.";
    expect(() => open.assertTurn("a", true)).toThrow(line);
    expect(notices.at(-1)).toMatchObject({ title: "Limit reached", body: line });
    expect(open.handoff("a", "outside")).toContain(`"${line}"`);

    caps = { server: { monthlyUsd: 10 } };
    expect(open.refusal("a", true)).toBeNull();
    expect(open.refusal("a", false)).toBe("The team's limit is reached. Automations start again on Oct 1.");
  });

  it("has a team's admins told once, and says to every open page that all bots stopped", async () => {
    caps = { stops: "everything", server: { monthlyUsd: 10 }, bots: { b: { dailyUsd: 1 } } };
    const told: unknown[] = [];
    let reached = 0, someone = true, team = true;
    const open = createUsageCapGate({
      teamLayout: () => team, dataDir, caps: () => caps, botName: () => "Bo", now: () => now, env: {}, log: () => {},
      notice: (about, title, body) => notices.push({ about, title, body }), tellAdmins: (limit) => { told.push(limit); return someone; }, reached: () => { reached += 1; },
    });
    await spend("2026-09-15T08:00:00.000Z", "b", 2);
    open.booked("b");
    expect(told).toEqual([{ period: "day", resetsAt: Date.parse("2026-09-16T00:00:00Z"), bot: "Bo", automationsOnly: false }]);
    expect(open.stopped(), "one bot's own limit stops only that bot").toBeUndefined();
    await spend("2026-09-15T09:00:00.000Z", "a", 9);
    open.booked("a");
    open.booked("a");
    expect(told).toHaveLength(2);
    expect([reached, notices]).toEqual([2, []]);
    expect(open.stopped()).toEqual({ resetsAt: Date.parse("2026-10-01T00:00:00Z") });

    caps = { stops: "everything", server: { monthlyUsd: 11 } };
    someone = false;
    expect(open.refusal("a", true)).not.toBeNull();
    expect(notices, "nobody could be told in their own chat").toMatchObject([{ title: "Limit reached" }]);
    caps = { server: { monthlyUsd: 11 } };
    expect(open.stopped(), "only automations stop").toBeUndefined();
    caps = { stops: "everything", server: { monthlyUsd: 11 } };
    team = false;
    expect(open.stopped(), "off a team's layout").toBeUndefined();
  });

  it("gives a routine one counted row a period, a queued run its line, and a bot handing work on what to say", async () => {
    caps = { server: { dailyTokens: 1_000 } };
    await spend("2026-09-15T08:00:00.000Z", "a", 0, 1_000);
    const open = gate();
    const skip = open.routineSkip("a", "r1")!;
    const resets = capResets(Date.parse("2026-09-16T00:00:00Z"));
    // Each routine under the cap keeps its own row: the routine's id is part of the row's cause.
    expect([skip.behind, skip.resetsAt]).toEqual(["cap:r1:server:day:tokens:2026-09-15", Date.parse("2026-09-16T00:00:00Z")]);
    expect(open.routineSkip("b", "r2")!.behind).toBe("cap:r2:server:day:tokens:2026-09-15");
    expect(skip.words(1)).toEqual({ text: `Skipped: the daily usage cap for all bots (1,000 tokens) is reached. Runs start again after ${resets}`,
      codes: { errorCode: "routines.server.capSkippedOne", errorParams: { why: "routines.server.part.capServerDay", amount: "1,000 tokens", resets } } });
    expect(skip.words(3).text).toBe(`Skipped 3 runs: the daily usage cap for all bots (1,000 tokens) is reached. Runs start again after ${resets}`);
    expect(open.runText("a", "webhook")).toContain("Not started: the daily usage cap for all bots (1,000 tokens) is reached.");
    expect(open.runText("a", "manual")).toBeNull();
    expect(open.handoff("b", "user")).toBeNull();
    expect(open.handoff("b", "outside")).toBe(`Nothing was handed to @Bo: the daily usage cap for all bots (1,000 tokens) is reached, and nobody is waiting on this work. Work like this starts again by itself after ${resets}. `
      + "Say that in one line and stop. Do not retry, and do not hand this to another bot to work around the cap.");
    expect(notices).toHaveLength(1);
  });

  it("shows the owner each cap with its use, and which values the environment holds", async () => {
    caps = { stops: "unattended", server: { dailyUsd: 4 }, bots: { a: { dailyUsd: 1 } } };
    await spend("2026-09-15T08:00:00.000Z", "a", 0.5);
    const view = gate({ OMB_USAGE_CAP_DAILY_USD: "2", OMB_USAGE_CAP_STOPS: "everything" }).view();
    expect(view).toMatchObject({ stops: "everything", savedStops: "unattended", server: { dailyUsd: 4 }, bots: { a: { dailyUsd: 1 } },
      env: { stops: true, server: ["dailyUsd"], values: { stops: "everything", server: { dailyUsd: 2 } } } });
    expect(view.caps.map((cap) => [cap.id, cap.limit, cap.used, cap.percent])).toEqual([["server:day:usd", 2, 0.5, 25], ["bot:a:day:usd", 1, 0.5, 50]]);
  });

  it("stops at an SDK customer's own cap the work nobody in the app waits for, whatever the owner's caps stop, and no one else's", async () => {
    customers = { north: { monthlyUsd: 5 } };
    await spend("2026-09-15T08:00:00.000Z", "b", 5, 1_000, "north");
    const resetsAt = Date.parse("2026-10-01T00:00:00Z"), line = "Ada's limit is reached. It starts again on Oct 1.";
    for (const stops of [undefined, "everything"] as const) {
      caps = stops && { stops };
      const open = gate();
      open.assertTurn("a", true);
      expect([open.refusal("b", false), open.handoff("a", "user"), open.handoff("b", "user", "ada-thread"), open.stopped()]).toEqual([null, null, null, undefined]);
      let refused: unknown;
      try { open.assertTurn("a", false); } catch (error) { refused = error; }
      expect(refused).toMatchObject({ status: 409, code: "spend_cap", customer: true, resetsAt, message: line });
      expect(open.runText("a", "webhook")).toBe(line);
    }
    // The owner's own cap is met too, and lasts longer: the refusal is that one's.
    caps = { bots: { a: { monthlyUsd: 1 } } };
    customers = { north: { dailyUsd: 5 } };
    await spend("2026-09-15T08:00:00.000Z", "a", 1);
    expect(() => gate().assertTurn("a", false)).toThrow(/^Not started: Ada’s monthly usage cap/);
  });

  it("names the customer and its amount to the owner alone, once a period", async () => {
    customers = { north: { dailyTokens: 5_000, monthlyUsd: 5 } };
    const open = gate();
    await spend("2026-09-15T08:00:00.000Z", "a", 1, 4_500, "north");
    open.booked("a", "north");
    expect(notices).toEqual([]);
    await spend("2026-09-15T09:00:00.000Z", "b", 1, 500, "north");
    open.booked("b", "north");
    open.booked("a", "north");
    const resets = capResets(Date.parse("2026-09-16T00:00:00Z"));
    expect(notices).toEqual([{ about: "b", title: "Usage cap reached",
      body: `Unattended work is skipped until ${resets}: north’s daily usage cap (5,000 tokens) is reached. Your own messages still run.` }]);
    expect(log).toEqual(["usage cap at 90%: customer:day:tokens (bot a) 4,500 tokens of 5,000 tokens",
      "usage cap reached: customer:day:tokens (bot b) 5,000 tokens of 5,000 tokens; unattended work waits until 2026-09-16T00:00:00.000Z"]);

    const skip = open.routineSkip("a", "r1")!;
    expect(skip).toMatchObject({ behind: "cap:r1:customer:day:tokens:2026-09-15", resetsAt: Date.parse("2026-09-16T00:00:00Z") });
    expect(skip.words(1)).toEqual({ text: "Skipped because this customer’s usage cap is reached", codes: { errorCode: "routines.server.skippedOne", errorParams: { why: "routines.server.part.capCustomer" } } });
    expect(skip.words(3)).toEqual({ text: "Skipped 3 scheduled runs because this customer’s usage cap is reached", codes: { errorCode: "routines.server.skippedMany", errorParams: { count: 3, why: "routines.server.part.capCustomer" } } });
    const handedOn = `Nothing was handed to @Bo: the usage cap of the customer this work is for is reached, and nobody is waiting on this work. Work like this starts again by itself after ${resets}. `
      + "Say that in one line and stop. Do not retry, and do not hand this to another bot to work around the cap.";
    expect(open.handoff("b", "outside", "ada-thread")).toBe(handedOn);
    expect(open.handoff("b", "outside", "bo-thread")).toBeNull();
    for (const said of [open.refusal("a", false), open.runText("a", "webhook"), handedOn, JSON.stringify([skip, skip.words(3)])]) expect(said).not.toMatch(/north|5,000|\$/);

    expect(open.view().caps, "the app's caps, which a bot can read too").toEqual([]);
    expect([open.customerCapped("a"), open.customerCapped("b")]).toEqual([true, false]);
    expect(open.customers()).toEqual([{ tenant: "north", limits: { dailyTokens: 5_000, monthlyUsd: 5 }, used: { dailyUsd: 2, monthlyUsd: 2, dailyTokens: 5_000, monthlyTokens: 5_000 },
      reached: true, resetsAt: Date.parse("2026-09-16T00:00:00Z") }]);
    customers = { west: { monthlyUsd: 1 } };
    expect(open.customerCapped("a")).toBe(false);
    customers = { north: { dailyTokens: 6_000 }, west: { monthlyUsd: 1 } };
    open.assertTurn("a", false);
    expect(open.customers()).toMatchObject([{ tenant: "north", reached: false }, { tenant: "west", used: { dailyUsd: 0, monthlyUsd: 0, dailyTokens: 0, monthlyTokens: 0 }, reached: false }]);
    expect(notices).toHaveLength(1);
  });

  it("says that only unattended work waits for a customer's cap, also where the owner's caps stop everything, and in a team's words without the amount", async () => {
    caps = { stops: "everything" };
    customers = { north: { monthlyUsd: 5 } };
    await spend("2026-09-15T08:00:00.000Z", "a", 5, 1_000, "north");
    gate().booked("a", "north");
    expect(notices).toMatchObject([{ body: expect.stringMatching(/^Unattended work is skipped until .+ Your own messages still run\.$/) }]);
    expect(log).toEqual([expect.stringContaining("unattended work waits until")]);
    customers = { north: { monthlyUsd: 4 } };
    notices = [];
    gate({}, true).booked("a", "north");
    expect(notices).toMatchObject([{ title: "Limit reached", body: "north's limit is reached. It starts again on Oct 1." }]);
    customers = { north: { monthlyUsd: 3 } };
    const told: unknown[] = [];
    gate({}, true, (limit) => { told.push(limit); return true; }).booked("a", "north");
    expect(told).toEqual([{ period: "month", resetsAt: Date.parse("2026-10-01T00:00:00Z"), bot: "north", automationsOnly: true }]);
    const refused = [gate({}, true).refusal("a", false), gate({}, true).handoff("b", "outside", "ada-thread")];
    expect(refused).toEqual(["Ada's limit is reached. It starts again on Oct 1.", expect.stringContaining("the usage cap of the customer this work is for is reached")]);
    expect(refused.join()).not.toMatch(/north|\$/);
  });

  it("reads a notices file out of shape as far as it is good, and never throws at the start of a turn", async () => {
    expect(marksOf({ ok: { period: "2026-09-15", limit: 10, warn: true }, noPeriod: { limit: 1 }, badPeriod: { period: 7, limit: 1 }, oddPeriod: { period: "soon", limit: 1 },
      noLimit: { period: "2026-09" }, nothing: null, text: "x", list: [1] })).toEqual({ ok: { period: "2026-09-15", limit: 10, warn: true } });
    for (const value of [null, [], "x", 3]) expect(marksOf(value)).toEqual({});
    caps = { server: { dailyTokens: 1_000 } };
    await spend("2026-09-15T08:00:00.000Z", "a", 0, 1_000);
    mkdirSync(join(dataDir, "usage"), { recursive: true });
    writeFileSync(join(dataDir, "usage", "cap-notices.json"), JSON.stringify({ "server:day:tokens": { period: null }, other: 5 }));
    const open = gate();
    expect(() => open.assertTurn("a", false)).toThrow(/is reached/);
    open.booked("a");
    expect(notices).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dataDir, "usage", "cap-notices.json"), "utf8"))).toEqual({ "server:day:tokens": { period: "2026-09-15", limit: 1_000, warn: true, reached: true } });
  });
});
