import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { EngineMemory, type EngineCap } from "../engine-memory.ts";
import { serverEnvironmentAllowed } from "../cloud-home-start.ts";
import { EXCLUDED } from "../workspace-backup.ts";
import { CLOUD_LIMITS_FILE, CLOUD_TURN_CAP_ENV, createCloudTurnCap, TurnCapLedger, turnCapSaid, turnCapSetting, turnCapSize, useCloudTurnCap } from "./cloud-turn-cap.ts";

const MB = 1024 * 1024, GB = 1024 * MB, HOUR = 3_600_000, MINUTE = 60_000;
/** The top of an hour, so a test's minutes stay inside it. */
const START = 1_800_000_000_000 - (1_800_000_000_000 % HOUR);

const folders: string[] = [];
const folder = () => { const made = mkdtempSync(join(tmpdir(), "turn-cap-")); folders.push(made); return made; };
afterEach(() => { for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true }); });

describe("how many turns a Cloud runs at once", () => {
  it("is what the memory less a tenth holds at 700 MB a turn, no more than the CPUs, never under two", () => {
    expect(turnCapSize(8 * GB, 8)).toBe(8);
    expect(turnCapSize(7_800 * MB, 8)).toBe(8);
    expect(turnCapSize(4 * GB, 4)).toBe(4);
    expect(turnCapSize(3_900 * MB, 4)).toBe(4);
    expect(turnCapSize(2 * GB, 2)).toBe(2);
    // Memory is the smaller: 16 GB less a tenth holds 21.
    expect(turnCapSize(16 * GB, 32)).toBe(21);
    expect(turnCapSize(4 * GB, 16)).toBe(5);
    // CPUs are the smaller.
    expect(turnCapSize(32 * GB, 4)).toBe(4);
    // Never under two, however small the machine, and two where its memory can't be read.
    expect(turnCapSize(1 * GB, 1)).toBe(2);
    expect(turnCapSize(512 * MB, 8)).toBe(2);
    expect(turnCapSize(8 * GB, 1)).toBe(2);
    expect(turnCapSize(null, 8)).toBe(2);
    expect(turnCapSize(8 * GB, 2.5)).toBe(2);
  });

  it("reads the mode, and a number after a colon, from the environment's word", () => {
    expect(turnCapSetting("off")).toEqual({ mode: "off" });
    expect(turnCapSetting("report")).toEqual({ mode: "report" });
    expect(turnCapSetting(" ON ")).toEqual({ mode: "on" });
    expect(turnCapSetting("on:6")).toEqual({ mode: "on", max: 6 });
    expect(turnCapSetting("report:12")).toEqual({ mode: "report", max: 12 });
    // A number under two is held to two, and one past the most to the most.
    expect(turnCapSetting("on:1")).toEqual({ mode: "on", max: 2 });
    expect(turnCapSetting("on:500")).toEqual({ mode: "on", max: 64 });
    for (const unread of [undefined, "", "yes", "on:", "on:0", "on:-3", "on:1.5", "off:4", "enforce", "report:abc", "on:1000"]) expect(turnCapSetting(unread), String(unread)).toBeUndefined();
  });

  it("reads the Admin's part the same way, and nothing it does not know", () => {
    expect(turnCapSaid({ mode: "on" })).toEqual({ mode: "on" });
    expect(turnCapSaid({ mode: "report", max: 5, later: true })).toEqual({ mode: "report", max: 5 });
    expect(turnCapSaid({ mode: "off", max: null })).toEqual({ mode: "off" });
    expect(turnCapSaid({ mode: "on", max: 1 })).toEqual({ mode: "on", max: 2 });
    expect(turnCapSaid({ mode: "on", max: 900 })).toEqual({ mode: "on", max: 64 });
    for (const unread of [null, "on", 3, [], {}, { mode: "enforce" }, { max: 4 }, { mode: "on", max: "4" }, { mode: "on", max: 2.5 }, { mode: "on", max: 0 }]) expect(turnCapSaid(unread), JSON.stringify(unread)).toBeUndefined();
  });

  it("is a name a Cloud home's server may be given, and never one a bot's box sees", () => {
    expect(CLOUD_TURN_CAP_ENV).toBe("OMB_CLOUD_TURN_CAP");
    expect(serverEnvironmentAllowed(CLOUD_TURN_CAP_ENV)).toBe(true);
  });
});

function ledger(max = 2) {
  let clock = START;
  const idle = new Set<string>(), logs: string[] = [];
  const made = new TurnCapLedger({ max: () => max, idle: (threadId) => idle.has(threadId), now: () => clock, log: (line) => logs.push(line) });
  return { ledger: made, idle, logs, advance: (ms: number) => { clock += ms; }, setMax: (next: number) => { max = next; } };
}
const zero = { turns: 0, personWaits: 0, personWaitMs: 0, botWaits: 0, botWaitMs: 0, botHeld: 0 };

describe("what the limit would have done, counted without holding a turn", () => {
  it("counts every turn at once and the hour's most, and nothing as waiting while there are places", () => {
    const h = ledger(3);
    h.ledger.started("a", true);
    h.ledger.started("b", false);
    h.ledger.started("c", false);
    expect(h.ledger.read()).toEqual({ running: 3, hour: { at: START, peak: 3, ...zero, turns: 3 }, last: null, boot: { ...zero, turns: 3 } });
    h.ledger.ended("a"); h.ledger.ended("b");
    expect(h.ledger.read()).toMatchObject({ running: 1, hour: { peak: 3, turns: 3 } });
    expect(h.logs).toEqual([]);
  });

  it("counts a turn that started with every place taken as one that would have waited, until a turn with a place ended", () => {
    const h = ledger(2);
    h.ledger.started("a", true);
    h.ledger.started("b", true);
    h.advance(MINUTE);
    h.ledger.started("person", true);
    h.advance(MINUTE);
    h.ledger.started("bot", false);
    expect(h.ledger.read().hour).toMatchObject({ peak: 4, turns: 4, personWaits: 1, botWaits: 1, botHeld: 0, personWaitMs: 0, botWaitMs: 0 });
    h.advance(3 * MINUTE);
    // One place comes free: the person's own turn would have had it, four minutes after it began.
    h.ledger.ended("a");
    expect(h.ledger.read().hour).toMatchObject({ personWaitMs: 4 * MINUTE, botWaitMs: 0 });
    h.advance(2 * MINUTE);
    h.ledger.ended("b");
    expect(h.ledger.read().hour).toMatchObject({ personWaits: 1, personWaitMs: 4 * MINUTE, botWaits: 1, botWaitMs: 5 * MINUTE });
    expect(h.ledger.read().boot).toEqual({ turns: 4, personWaits: 1, personWaitMs: 4 * MINUTE, botWaits: 1, botWaitMs: 5 * MINUTE, botHeld: 0 });
  });

  it("gives a place that comes free to a person's own turn before work that arrived earlier", () => {
    const h = ledger(2);
    h.ledger.started("a", true);
    h.ledger.started("b", true);
    h.ledger.started("bot", false);
    h.advance(MINUTE);
    h.ledger.started("person", true);
    h.advance(MINUTE);
    h.ledger.ended("a");
    expect(h.ledger.read().hour).toMatchObject({ personWaitMs: MINUTE, botWaitMs: 0 });
  });

  it("counts apart the work only the place kept for people would have held back", () => {
    const h = ledger(3);
    h.ledger.started("routine", false);
    h.ledger.started("webhook", false);
    // Two of three places hold work that is not a person's own: a third such turn would be held, a person's would not.
    h.ledger.started("handoff", false);
    h.ledger.started("person", true);
    expect(h.ledger.read().hour).toMatchObject({ peak: 4, botHeld: 1, botWaits: 0, personWaits: 0 });
    h.advance(2 * MINUTE);
    // The person's turn ending frees a place, but not one such work may take.
    h.ledger.ended("person");
    expect(h.ledger.read().hour).toMatchObject({ botHeld: 1, botWaitMs: 0 });
    h.advance(MINUTE);
    h.ledger.ended("routine");
    expect(h.ledger.read().hour).toMatchObject({ botHeld: 1, botWaits: 0, botWaitMs: 3 * MINUTE });
  });

  it("leaves a single place for people where the limit is two", () => {
    const h = ledger(2);
    h.ledger.started("routine", false);
    h.ledger.started("webhook", false);
    h.ledger.started("person", true);
    expect(h.ledger.read().hour).toMatchObject({ botHeld: 1, personWaits: 0, botWaits: 0 });
  });

  it("counts no place for a turn waiting on work it handed out, so the work it waits on would not have waited", () => {
    const h = ledger(2);
    h.ledger.started("parent", true);
    h.ledger.started("other", true);
    h.idle.add("parent");
    h.ledger.started("child", false);
    expect(h.ledger.read()).toMatchObject({ running: 2, hour: { peak: 2, botWaits: 0, botHeld: 0 } });
  });

  it("counts a turn that ended before a place came free as having waited all its time", () => {
    const h = ledger(2);
    h.ledger.started("a", true); h.ledger.started("b", true);
    h.ledger.started("short", false);
    h.advance(30_000);
    h.ledger.ended("short");
    expect(h.ledger.read()).toMatchObject({ running: 2, hour: { botWaits: 1, botWaitMs: 30_000 } });
  });

  it("starts each hour's numbers again, keeps the hour before, and never lets the counts since start fall", () => {
    const h = ledger(2);
    h.ledger.started("a", true); h.ledger.started("b", true); h.ledger.started("c", true);
    h.advance(HOUR);
    const next = h.ledger.read();
    expect(next.last).toMatchObject({ at: START, peak: 3, turns: 3, personWaits: 1 });
    // The turns still running count toward the new hour's most; none started in it.
    expect(next.hour).toEqual({ at: START + HOUR, peak: 3, ...zero });
    expect(next.boot).toMatchObject({ turns: 3, personWaits: 1 });
    h.ledger.ended("a");
    expect(h.ledger.read()).toMatchObject({ hour: { personWaitMs: HOUR }, boot: { personWaitMs: HOUR } });
    // Two hours on with nothing between: the hour before is not this one.
    h.advance(2 * HOUR);
    expect(h.ledger.read()).toMatchObject({ last: null, hour: { at: START + 3 * HOUR, peak: 2, turns: 0 }, boot: { turns: 3 } });
  });

  it("says once an hour that more turns ran at once than the limit is for", () => {
    const h = ledger(2);
    h.ledger.started("a", true); h.ledger.started("b", true);
    expect(h.logs).toEqual([]);
    h.ledger.started("c", true); h.ledger.started("d", true);
    expect(h.logs).toEqual(["3 turns at once this hour, more than the 2 this Cloud's limit is for"]);
    h.advance(HOUR);
    h.ledger.started("e", true);
    expect(h.logs).toHaveLength(2);
    expect(h.logs[1]).toContain("5 turns at once this hour");
  });

  it("asks who waits on handed-out work only once more turns run than there are places or than the hour has seen", () => {
    let clock = START, asked = 0;
    const made = new TurnCapLedger({ max: () => 4, idle: () => { asked += 1; return false; }, now: () => clock, log: () => {} });
    made.started("a", true);
    // The hour's first turn sets its most: one look, at the one turn running.
    expect(asked).toBe(1);
    for (const threadId of ["b", "c"]) made.started(threadId, false);
    expect(asked).toBe(1 + 2 + 3);
    for (const threadId of ["a", "b", "c"]) made.ended(threadId);
    for (let round = 0; round < 50; round++) { for (const threadId of ["a", "b", "c"]) made.started(threadId, round % 2 === 0); for (const threadId of ["a", "b", "c"]) made.ended(threadId); clock += 1_000; }
    // A home under its number, at or under the hour's most so far: nobody is asked, however many turns come and go.
    expect(asked).toBe(6);
    // The fourth takes the last place (the three with places are asked, and it for the hour's new most); the fifth finds
    // every place held after asking the four that hold them, and is asked itself for the new most.
    for (const threadId of ["a", "b", "c", "d", "e"]) made.started(threadId, true);
    expect(asked).toBe(6 + 4 + 5);
    made.ended("a");
    expect(asked).toBe(6 + 4 + 5 + 3);
  });

  it("on a home at its number asks about as many turns as there are places for each start and end, not as many as run", () => {
    let clock = START, asked = 0;
    const made = new TurnCapLedger({ max: () => 2, idle: () => { asked += 1; return false; }, now: () => clock, log: () => {} });
    for (let at = 0; at < 40; at++) made.started(`t${at}`, at % 3 === 0);
    // Forty at once on a home sized for two. From here turns come and go without passing the hour's most.
    asked = 0;
    for (let round = 0; round < 100; round++) {
      made.ended(`t${round % 40}`);
      clock += 1_000;
      made.started(`t${round % 40}`, round % 3 === 0);
    }
    // 200 starts and ends with 39 or 40 turns running: two asked each, where asking every running turn would be 7,900.
    expect(asked).toBeLessThanOrEqual(200 * 2);
    expect(made.read().hour).toMatchObject({ peak: 40, turns: 140 });
  });

  it("counts a thread once, however often its start is told, and ignores an end it never saw start", () => {
    const h = ledger(2);
    h.ledger.started("a", true); h.ledger.started("a", true);
    h.ledger.ended("ghost");
    expect(h.ledger.read()).toMatchObject({ running: 1, hour: { turns: 1, peak: 1 } });
  });
});

function plan(most?: number): EngineCap & { waiting: Set<string>; lanes: Set<string> } {
  const waiting = new Set<string>(), lanes = new Set<string>();
  return { most: () => most, waitsOnOthers: (threadId) => waiting.has(threadId), laneOwned: (threadId) => lanes.has(threadId), waiting, lanes };
}

function home(input: { env?: string; dataDir?: string; cloudHome?: boolean; most?: number; memoryBytes?: number; cpus?: number } = {}) {
  let clock = START, changed = 0;
  const logs: string[] = [], own = plan(input.most), dataDir = input.dataDir ?? folder();
  const cap = createCloudTurnCap({ cloudHome: input.cloudHome ?? true, dataDir, plan: own, env: input.env, memoryBytes: () => input.memoryBytes ?? 8 * GB, cpus: () => input.cpus ?? 8,
    now: () => clock, log: (line) => logs.push(line), changed: () => { changed += 1; } });
  return { cap, logs, plan: own, dataDir, changed: () => changed, advance: (ms: number) => { clock += ms; } };
}

describe("a Cloud home's limit on turns", () => {
  it("only reports unless told otherwise: the gate gets the plan's limit as it is", () => {
    const h = home();
    expect(h.cap.state()).toEqual({ mode: "report", max: 8, source: "default" });
    expect(h.cap.engine.most()).toBeUndefined();
    expect(h.cap.engine.strict?.()).toBe(false);
    expect(home({ most: 2 }).cap.engine.most()).toBe(2);
    expect(h.logs).toEqual(["report, 8 at once (default)"]);
  });

  it("holds turns to its number only when on, and to the plan's where that is lower", () => {
    const on = home({ env: "on" });
    expect(on.cap.state()).toEqual({ mode: "on", max: 8, source: "env" });
    expect([on.cap.engine.most(), on.cap.engine.strict?.()]).toEqual([8, true]);
    expect(home({ env: "on:3" }).cap.engine.most()).toBe(3);
    expect(home({ env: "on", most: 2 }).cap.engine.most()).toBe(2);
    expect(home({ env: "on:2", most: 5 }).cap.engine.most()).toBe(2);
    expect(home({ env: "on", memoryBytes: 2 * GB, cpus: 2 }).cap.engine.most()).toBe(2);
    const off = home({ env: "off" });
    expect([off.cap.engine.most(), off.cap.engine.strict?.(), off.cap.state().mode]).toEqual([undefined, false, "off"]);
    // A word it can't read is the default, never a limit by accident.
    expect(home({ env: "enforce" }).cap.state()).toEqual({ mode: "report", max: 8, source: "default" });
  });

  it("passes the gate's questions about a thread on to the plan's own", () => {
    const h = home({ env: "on" });
    h.plan.waiting.add("parent"); h.plan.lanes.add("lane");
    expect([h.cap.engine.waitsOnOthers("parent"), h.cap.engine.waitsOnOthers("x"), h.cap.engine.laneOwned?.("lane"), h.cap.engine.laneOwned?.("x")]).toEqual([true, false, true, false]);
  });

  it("takes the Admin's word over the environment's, at once, and keeps it across a restart", () => {
    const h = home({ env: "report:6" });
    expect(h.cap.limits({ turnCap: { mode: "on", max: 4 } })).toEqual({ turnCap: { mode: "on", max: 4, source: "admin", taken: true } });
    expect([h.cap.engine.most(), h.cap.engine.strict?.(), h.changed()]).toEqual([4, true, 1]);
    expect(JSON.parse(readFileSync(join(h.dataDir, CLOUD_LIMITS_FILE), "utf8"))).toEqual({ v: 1, turnCap: { mode: "on", max: 4 } });
    expect(h.logs.at(-1)).toBe("on, 4 at once (admin), was report, 6 at once (env)");
    // The same word again changes nothing and wakes nobody.
    h.cap.limits({ turnCap: { mode: "on", max: 4 } });
    expect(h.changed()).toBe(1);
    const restarted = home({ env: "report:6", dataDir: h.dataDir });
    expect(restarted.cap.state()).toEqual({ mode: "on", max: 4, source: "admin" });
    // The mode alone: the number is this machine's own.
    expect(restarted.cap.limits({ turnCap: { mode: "off" } })).toEqual({ turnCap: { mode: "off", max: 8, source: "admin", taken: true } });
    expect(restarted.cap.engine.most()).toBeUndefined();
  });

  it("stays off when the environment says off, whatever the Admin said or says: the switch on the machine itself", () => {
    const dataDir = folder();
    const before = home({ dataDir });
    before.cap.limits({ turnCap: { mode: "on", max: 3 } });
    expect(before.cap.engine.most()).toBe(3);
    // Restarted with the switch set: the saved word is still there, and not in force.
    const h = home({ env: "off", dataDir });
    expect(h.cap.state()).toEqual({ mode: "off", max: 8, source: "env" });
    expect([h.cap.engine.most(), h.cap.engine.strict?.(), h.cap.report()?.mode]).toEqual([undefined, false, 0]);
    expect(h.cap.limits({ turnCap: { mode: "on", max: 5 } })).toEqual({ turnCap: { mode: "off", max: 8, source: "env", taken: true } });
    // Nothing in force changed, so nobody waiting is woken.
    expect([h.cap.engine.most(), h.changed()]).toEqual([undefined, 0]);
    // Without the switch the Admin's last word is in force again. Any other word in the environment gives way to it.
    expect(home({ dataDir }).cap.state()).toEqual({ mode: "on", max: 5, source: "admin" });
    expect(home({ env: "report", dataDir }).cap.state()).toEqual({ mode: "on", max: 5, source: "admin" });
  });

  it("says so when the Admin's word could not be saved: in force now, lost at the next restart", () => {
    const blocked = join(folder(), "a-file");
    writeFileSync(blocked, "not a folder");
    const h = home({ dataDir: blocked });
    expect(h.cap.limits({ turnCap: { mode: "on", max: 4 } })).toEqual({ turnCap: { mode: "on", max: 4, source: "admin", taken: true, kept: false } });
    expect(h.cap.engine.most()).toBe(4);
    expect(h.logs.some((line) => line.startsWith("could not save "))).toBe(true);
    expect(home({ dataDir: blocked }).cap.state().source).toBe("default");
  });

  it("is left out of a workspace backup: another machine's limits are not this one's", () => {
    expect(EXCLUDED.has(CLOUD_LIMITS_FILE)).toBe(true);
  });

  it("goes back to the environment's word, or the default, when the Admin's limits name no turn cap", () => {
    const h = home({ env: "report:6" });
    h.cap.limits({ turnCap: { mode: "on" } });
    expect(h.cap.limits({})).toEqual({ turnCap: { mode: "report", max: 6, source: "env", taken: true } });
    expect(JSON.parse(readFileSync(join(h.dataDir, CLOUD_LIMITS_FILE), "utf8"))).toEqual({ v: 1 });
    expect(home({ env: "report:6", dataDir: h.dataDir }).cap.state().source).toBe("env");
    h.cap.limits({ turnCap: { mode: "on" } });
    expect(h.cap.limits({ turnCap: null, somethingLater: { a: 1 } })).toMatchObject({ turnCap: { mode: "report", source: "env", taken: true } });
  });

  it("changes nothing for a turn cap it can't read, and says so in its answer", () => {
    const h = home();
    h.cap.limits({ turnCap: { mode: "on", max: 3 } });
    for (const unread of [{ turnCap: { mode: "enforce" } }, { turnCap: "on" }, { turnCap: { mode: "on", max: "many" } }, { turnCap: [] }]) {
      expect(h.cap.limits(unread), JSON.stringify(unread)).toEqual({ turnCap: { mode: "on", max: 3, source: "admin", taken: false } });
    }
    expect([h.cap.engine.most(), h.changed()]).toEqual([3, 1]);
  });

  it("reads a damaged file as no word from the Admin", () => {
    const dataDir = folder();
    for (const text of ["{", "null", JSON.stringify({ v: 2, turnCap: { mode: "on" } }), JSON.stringify({ v: 1, turnCap: { mode: "sideways" } })]) {
      writeFileSync(join(dataDir, CLOUD_LIMITS_FILE), text);
      expect(home({ dataDir }).cap.state(), text).toEqual({ mode: "report", max: 8, source: "default" });
    }
  });

  it("puts its numbers, and nothing else, in the health report", () => {
    const h = home({ env: "report:2" });
    h.cap.watch.started("a", true); h.cap.watch.started("b", false); h.cap.watch.started("c", false);
    h.advance(MINUTE);
    h.cap.watch.ended("b");
    const report = h.cap.report()!;
    expect(report).toEqual({ mode: 1, max: 2, source: 1, running: 2, hour: { at: START, peak: 3, turns: 3, personWaits: 0, personWaitMs: 0, botWaits: 1, botWaitMs: MINUTE, botHeld: 0 },
      last: null, boot: { turns: 3, personWaits: 0, personWaitMs: 0, botWaits: 1, botWaitMs: MINUTE, botHeld: 0 } });
    const leaves = (value: unknown): unknown[] => (value !== null && typeof value === "object" ? Object.values(value).flatMap(leaves) : [value]);
    expect(leaves(report).filter((leaf) => leaf !== null && typeof leaf !== "number")).toEqual([]);
    expect(JSON.stringify(report)).not.toMatch(/"[abc]"/);
    expect(home({ env: "on" }).cap.report()).toMatchObject({ mode: 2, max: 8, source: 1 });
    const admin = home();
    admin.cap.limits({ turnCap: { mode: "off" } });
    expect(admin.cap.report()).toMatchObject({ mode: 0, source: 2 });
  });

  it("counts nothing while off, and from the next turn once it is told to report", () => {
    const h = home();
    h.cap.limits({ turnCap: { mode: "off" } });
    h.cap.watch.started("a", true); h.cap.watch.ended("a");
    expect(h.cap.report()).toMatchObject({ mode: 0, running: 0, boot: { turns: 0 } });
    h.cap.limits({ turnCap: { mode: "report" } });
    h.cap.watch.started("b", true);
    expect(h.cap.report()).toMatchObject({ mode: 1, running: 1, boot: { turns: 1 } });
    h.cap.limits({ turnCap: { mode: "off" } });
    expect(h.cap.report()).toMatchObject({ mode: 0, running: 0, boot: { turns: 1 } });
  });

  it("sizes itself again when the machine changes, and from the machine's own numbers when given none", () => {
    let memoryBytes = 8 * GB;
    let clock = START;
    const cap = createCloudTurnCap({ cloudHome: true, dataDir: folder(), plan: plan(), env: "on", memoryBytes: () => memoryBytes, cpus: () => 8, now: () => clock, log: () => {} });
    expect(cap.engine.most()).toBe(8);
    memoryBytes = 4 * GB;
    expect(cap.engine.most()).toBe(8);
    clock += MINUTE;
    expect(cap.engine.most()).toBe(5);
    expect(createCloudTurnCap({ cloudHome: true, dataDir: folder(), plan: plan(), log: () => {} }).state().max).toBeGreaterThanOrEqual(2);
  });
});

describe("where there is no such limit: the desktop app and a self-hosted server", () => {
  it("is off whatever the environment or a file says, takes no limits, and reports nothing", () => {
    const dataDir = folder();
    writeFileSync(join(dataDir, CLOUD_LIMITS_FILE), JSON.stringify({ v: 1, turnCap: { mode: "on", max: 2 } }));
    const h = home({ cloudHome: false, env: "on:2", dataDir, most: 7 });
    expect(h.cap.state()).toMatchObject({ mode: "off", source: "default" });
    expect([h.cap.engine.most(), h.cap.engine.strict?.()]).toEqual([7, false]);
    expect(h.cap.limits({ turnCap: { mode: "on" } })).toMatchObject({ turnCap: { mode: "off", taken: false } });
    expect(JSON.parse(readFileSync(join(dataDir, CLOUD_LIMITS_FILE), "utf8"))).toEqual({ v: 1, turnCap: { mode: "on", max: 2 } });
    h.cap.watch.started("a", true);
    expect(h.cap.report()).toBeUndefined();
    expect([h.logs, h.changed()]).toEqual([[], 0]);
  });

  it("hands the gate the plan's own limit, untouched, and no watch", () => {
    const read = () => ({ totalBytes: 8 * GB, availableBytes: 6 * GB, swapFreeBytes: 0, oomKills: 0, fullStall10: 0 });
    for (const memory of [new EngineMemory({ enabled: false, read }), new EngineMemory({ enabled: true, host: "server", turns: 3, read })]) {
      const own = plan(), seen: unknown[] = [];
      const cap = useCloudTurnCap(memory, { dataDir: folder(), plan: own, log: (line) => seen.push(line) }, { OMB_CLOUD_TURN_CAP: "on:2" });
      const inner = memory as unknown as { cap: EngineCap | null; watch: unknown };
      expect(inner.cap).toBe(own);
      expect(inner.watch).toBeNull();
      expect(cap.state().mode).toBe("off");
      expect(cap.report()).toBeUndefined();
      expect(seen).toEqual([]);
    }
    // The self-hosted server keeps the number its operator gave it.
    expect(new EngineMemory({ enabled: true, host: "server", turns: 3, read }).most()).toBe(3);
  });

  it("is in force on a Cloud home's gate, from the environment's word", () => {
    const memory = new EngineMemory({ enabled: true, host: "cloud", read: () => ({ totalBytes: 8 * GB, availableBytes: 6 * GB, swapFreeBytes: 0, oomKills: 0, fullStall10: 0 }) });
    const cap = useCloudTurnCap(memory, { dataDir: folder(), plan: plan(), log: () => {}, memoryBytes: () => 8 * GB, cpus: () => 8 }, { OMB_CLOUD_TURN_CAP: "on:3" });
    expect([cap.state().mode, memory.most(), memory.limited()]).toEqual(["on", 3, true]);
    const reporting = new EngineMemory({ enabled: true, host: "cloud", read: () => null });
    useCloudTurnCap(reporting, { dataDir: folder(), plan: plan(), log: () => {} }, {});
    expect([reporting.most(), reporting.limited()]).toEqual([undefined, false]);
  });
});
