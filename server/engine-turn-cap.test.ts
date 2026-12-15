// A Cloud home's limit on turns at once (host/cloud-turn-cap.ts) at the gate turns wait at: what "on" holds, and that
// "report" and "off" hold nothing.
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ProviderInstance, RuntimeEvent, RuntimeEventListener, SendTurnInput } from "./contracts.ts";
import { BOT_TURN_GIVES_WAY_MS, EngineMemory, withEngineMemory, type EngineCap, type HostMemory } from "./engine-memory.ts";
import { createCloudTurnCap, type CloudTurnCap } from "./host/cloud-turn-cap.ts";

const GB = 1024 * 1024 * 1024;
const folders: string[] = [];
afterEach(() => { for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true }); });

/** Lets every waiter that was woken run to its next wait. No clock is involved: the gate's own tick is set far off. */
const flush = async () => { for (let round = 0; round < 6; round++) await new Promise<void>((resolve) => setImmediate(resolve)); };
const signal = () => new AbortController().signal;

/** An 8 GB Cloud home with memory to spare, so only the limit on turns ever holds one. `people`: the threads whose turn
 * is a person's own. `lanes`: a burst's. `waiting`: the ones waiting on work they handed out. */
function home(word: string | undefined, input: { planMost?: number; available?: number } = {}) {
  let clock = 1_800_000_000_000;
  const people = new Set<string>(), lanes = new Set<string>(), waiting = new Set<string>(), logs: string[] = [];
  const state = { available: input.available ?? 7 * GB };
  const signals: string[] = [], children = new Map<number, EventEmitter & { exitCode: number | null }>();
  const memory = new EngineMemory({ enabled: true, host: "cloud", tickMs: 3_600_000, now: () => clock, log: () => {}, groups: () => new Map(),
    read: (): HostMemory => ({ totalBytes: 8 * GB, availableBytes: state.available, swapFreeBytes: 0, oomKills: 0, fullStall10: 0 }),
    // Never a real signal: an engine the gate stops to make room exits here.
    signal: (pid, name) => { signals.push(`${name} ${pid}`); const child = children.get(Math.abs(pid)); if (child) queueMicrotask(() => { child.exitCode = 0; child.emit("exit", 0, null); }); } });
  const plan: EngineCap = { most: () => input.planMost, waitsOnOthers: (threadId) => waiting.has(threadId), laneOwned: (threadId) => lanes.has(threadId) };
  const dataDir = mkdtempSync(join(tmpdir(), "engine-turn-cap-"));
  folders.push(dataDir);
  const cap: CloudTurnCap = createCloudTurnCap({ cloudHome: true, dataDir, plan, env: word, memoryBytes: () => 8 * GB, cpus: () => 8, now: () => clock, log: (line) => logs.push(line), changed: () => memory.wake() });
  memory.useCap(cap.engine);
  memory.useTurnWatch(cap.watch);
  memory.useTurnOrder((threadId) => people.has(threadId));
  const said: string[] = [];
  memory.useWaits({ text: (threadId, wait) => `${threadId}: limit ${wait.limit} ahead ${wait.ahead}`, began: () => {}, changed: () => {} });
  const started: string[] = [];
  /** A turn asks for its place, as every turn does under a limit; resolves once it has it. */
  const ask = (threadId: string, stop: AbortSignal = signal()) => memory.admit(threadId, stop, (text) => said.push(text), "turn").then((admitted) => { if (admitted) started.push(threadId); return admitted; });
  let nextPid = 4000;
  const spawn = (threadId: string) => memory.within(threadId, () => {
    const child = Object.assign(new EventEmitter(), { pid: nextPid++, exitCode: null as number | null, signalCode: null });
    children.set(child.pid, child);
    child.once("exit", () => children.delete(child.pid));
    memory.track(child as unknown as ChildProcess);
    return child;
  });
  return { memory, cap, people, lanes, waiting, logs, said, started, state, signals, ask, spawn, advance: (ms: number) => { clock += ms; } };
}

function fakeInstance(driverKind = "customAcp") {
  const listeners = new Set<RuntimeEventListener>(), sent: string[] = [];
  const instance = {
    instanceId: "i1", driverKind, displayName: "x", enabled: true, models: { default: "m", options: [] },
    snapshot: async () => ({ state: "available" as const }), dispose: async () => {},
    adapter: {
      provider: driverKind, capabilities: { sessionModelSwitch: "unsupported" as const },
      sendTurn: async (input: SendTurnInput) => { sent.push(input.threadId); return { turnId: `turn-${input.threadId}` }; },
      interruptTurn: async () => {}, respondToRequest: async () => "unavailable" as const, hasSession: () => false, stopAll: async () => {},
      onEvent: (listener: RuntimeEventListener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    },
  } as unknown as ProviderInstance;
  const end = (threadId: string) => { for (const listener of listeners) listener({ eventId: "e", provider: driverKind, createdAt: "", threadId, type: "turn.completed", turnId: `turn-${threadId}`, ok: true } as unknown as RuntimeEvent); };
  return { instance, sent, end };
}

describe("a Cloud's limit on turns, on", () => {
  it("runs its number of turns and makes the next wait in the line turns already wait in, saying so", async () => {
    const h = home("on:2");
    expect([h.memory.limited(), h.memory.most(), h.memory.counts().most]).toEqual([true, 2, 2]);
    h.people.add("a").add("b").add("c");
    await h.ask("a"); await h.ask("b");
    void h.ask("c");
    await flush();
    expect([h.started, h.said, h.memory.waiting()]).toEqual([["a", "b"], ["c: limit 2 ahead 0"], true]);
    h.memory.turnEnded("a");
    await flush();
    expect([h.started, h.memory.waiting()]).toEqual([["a", "b", "c"], false]);
  });

  it("makes a turn ask for a place even when its engine is still warm", async () => {
    const h = home("on:2");
    h.people.add("warm").add("x").add("y");
    h.memory.turnStarted("warm"); h.spawn("warm"); h.memory.turnEnded("warm");
    expect(h.memory.hasEngine("warm")).toBe(true);
    await h.ask("x"); await h.ask("y");
    const fake = fakeInstance(), decorated = withEngineMemory(fake.instance, h.memory);
    const turn = decorated.adapter.sendTurn({ threadId: "warm", text: "again" } as SendTurnInput);
    await flush();
    expect(fake.sent).toEqual([]);
    h.memory.turnEnded("x");
    expect(await turn).toEqual({ turnId: "turn-warm" });
    expect(fake.sent).toEqual(["warm"]);
  });

  it("counts a burst lane's turns, and makes them ask for a place too", async () => {
    const h = home("on:3");
    h.lanes.add("lane1").add("lane2").add("lane3");
    h.people.add("person").add("other");
    await h.ask("lane1"); await h.ask("lane2");
    // Two lane turns hold the two places such work may have: a third waits, and the lane is told there is no room.
    expect(h.memory.laneHasRoom()).toBe(false);
    void h.ask("lane3");
    await flush();
    expect(h.started).toEqual(["lane1", "lane2"]);
    // The place kept for people is free, and the lane's turns count against the whole.
    await h.ask("person");
    void h.ask("other");
    await flush();
    expect(h.started).toEqual(["lane1", "lane2", "person"]);
    h.memory.turnEnded("lane1");
    await flush();
    // A person's own turn takes the place before the lane's.
    expect(h.started).toEqual(["lane1", "lane2", "person", "other"]);
  });

  it("lets work that is not a person's own hold every place but one", async () => {
    const h = home("on:3");
    h.people.add("person");
    await h.ask("routine"); await h.ask("webhook");
    void h.ask("handoff");
    await flush();
    expect([h.started, h.said]).toEqual([["routine", "webhook"], ["handoff: limit 3 ahead 0"]]);
    await h.ask("person");
    expect(h.started).toEqual(["routine", "webhook", "person"]);
    // A person's turn ending frees no place for it; one of its own kind ending does.
    h.memory.turnEnded("person");
    await flush();
    expect(h.started).toEqual(["routine", "webhook", "person"]);
    h.memory.turnEnded("routine");
    await flush();
    expect(h.started).toEqual(["routine", "webhook", "person", "handoff"]);
  });

  it("leaves such work one place where the limit is two, and people both", async () => {
    const h = home("on:2");
    h.people.add("p1").add("p2");
    await h.ask("routine");
    void h.ask("webhook");
    await flush();
    expect(h.started).toEqual(["routine"]);
    await h.ask("p1");
    h.memory.turnEnded("routine");
    await flush();
    expect(h.started).toEqual(["routine", "p1", "webhook"]);
    h.memory.turnEnded("webhook");
    await h.ask("p2");
    expect(h.started).toEqual(["routine", "p1", "webhook", "p2"]);
  });

  it("starts a person's own turn ahead of work that has waited far longer", async () => {
    const h = home("on:2");
    h.people.add("person");
    await h.ask("running");
    void h.ask("old");
    await flush();
    // Past the time after which such work takes its place by arrival where there is no limit of this kind.
    h.advance(BOT_TURN_GIVES_WAY_MS * 3);
    h.memory.wake();
    await flush();
    expect(h.started).toEqual(["running"]);
    // The waiting work is at the head of the line and may not have the free place; the person's turn must not wait behind it.
    await h.ask("person");
    expect(h.started).toEqual(["running", "person"]);
    h.memory.turnEnded("running");
    await flush();
    expect(h.started).toEqual(["running", "person", "old"]);
  });

  it("puts every waiting person ahead of every waiting bot, each kind by arrival, with no end to the line", async () => {
    const h = home("on:2");
    for (let at = 0; at < 12; at++) h.people.add(`p${at}`);
    h.people.add("first");
    await h.ask("first"); await h.ask("bot0");
    for (const threadId of ["bot1", "p0", "bot2", "p1"]) { void h.ask(threadId); await flush(); }
    for (let at = 2; at < 12; at++) void h.ask(`p${at}`);
    await flush();
    h.advance(BOT_TURN_GIVES_WAY_MS * 2);
    const order = ["first", "bot0"];
    expect(h.started).toEqual(order);
    h.memory.turnEnded("first");
    await flush();
    expect(h.started).toEqual([...order, "p0"]);
    // Bot work holds its one place; each person's turn ending lets the next person in, never a bot.
    for (let at = 0; at < 11; at++) {
      h.memory.turnEnded(`p${at}`);
      await flush();
      expect(h.started.at(-1)).toBe(`p${at + 1}`);
    }
    h.memory.turnEnded("bot0");
    await flush();
    expect(h.started.at(-1)).toBe("bot1");
    expect(h.started.includes("bot2")).toBe(false);
  });

  it("holds no place for a turn waiting on work it handed out, so parent and child never wait on each other", async () => {
    const h = home("on:2");
    h.people.add("parent");
    await h.ask("parent");
    await h.ask("helper");
    // The parent hands work to two bots and waits: it gives its place up, and with one place for such work they run in turn.
    h.waiting.add("parent");
    void h.ask("child1"); void h.ask("child2");
    await flush();
    expect(h.started).toEqual(["parent", "helper"]);
    h.memory.turnEnded("helper");
    await flush();
    expect(h.started).toEqual(["parent", "helper", "child1"]);
    // The first child hands on in its turn, and waits: its own child runs though "every place" is held by waiting turns.
    h.waiting.add("child1");
    void h.ask("grandchild");
    // The gate looks again every couple of seconds; here it is asked to.
    h.memory.wake();
    await flush();
    expect(h.started).toEqual(["parent", "helper", "child1", "child2"]);
    h.memory.turnEnded("child2");
    await flush();
    expect(h.started).toEqual(["parent", "helper", "child1", "child2", "grandchild"]);
    h.memory.turnEnded("grandchild");
    h.waiting.delete("child1");
    h.memory.turnEnded("child1");
    h.waiting.delete("parent");
    // The parent goes on from its children's answers: a new turn, which asks again and gets a place.
    h.memory.turnEnded("parent");
    expect(await h.ask("parent")).toBe(true);
  });

  it("lets a chain of hand-offs as deep as the limit run to its end", async () => {
    const h = home("on:2");
    const chain = ["t0", "t1", "t2", "t3", "t4", "t5"];
    await h.ask(chain[0]!);
    for (let at = 1; at < chain.length; at++) {
      h.waiting.add(chain[at - 1]!);
      void h.ask(chain[at]!);
      await flush();
      expect(h.started.at(-1), `link ${at}`).toBe(chain[at]);
    }
  });

  it("gives its place back when a waiting turn is stopped", async () => {
    const h = home("on:2");
    await h.ask("a");
    const stop = new AbortController();
    const waiting = h.ask("b", stop.signal);
    await flush();
    stop.abort();
    expect(await waiting).toBe(false);
    expect(h.memory.waiting()).toBe(false);
    h.people.add("p");
    await h.ask("p");
    expect(h.started).toEqual(["a", "p"]);
  });

  it("keeps memory as the second check: a turn with a place still waits for room for its engine", async () => {
    const h = home("on:4", { available: 500 * 1024 * 1024 });
    h.memory.turnStarted("busy"); h.spawn("busy");
    const fake = fakeInstance(), decorated = withEngineMemory(fake.instance, h.memory);
    const said: string[] = [];
    decorated.adapter.onEvent((event) => { if (event.type === "runtime.notice") said.push(event.message); });
    const turn = decorated.adapter.sendTurn({ threadId: "cold", text: "hi" } as SendTurnInput);
    await flush();
    expect(fake.sent).toEqual([]);
    expect(said).toEqual(["cold: limit undefined ahead 0"]);
    h.state.available = 7 * GB;
    h.memory.wake();
    expect(await turn).toEqual({ turnId: "turn-cold" });
  });

  it("holds to the plan's own number where that is lower, and to the Starter's rules for nothing else", async () => {
    const h = home("on:6", { planMost: 2 });
    h.people.add("a").add("b").add("c");
    await h.ask("a"); await h.ask("b");
    void h.ask("c");
    await flush();
    expect([h.started, h.said]).toEqual([["a", "b"], ["c: limit 2 ahead 0"]]);
  });
});

describe("the count of turns never fails one", () => {
  it("logs a watch that throws, once a minute, and goes on: the turn runs, ends, and the next one is woken", async () => {
    const h = home("on:2");
    const logs: string[] = [];
    (h.memory as unknown as { log: (line: string) => void }).log = (line) => logs.push(line);
    h.memory.useTurnWatch({ started: () => { throw new Error("count broke"); }, ended: () => { throw new Error("count broke again"); } });
    h.people.add("a").add("b").add("c");
    const fake = fakeInstance(), decorated = withEngineMemory(fake.instance, h.memory);
    expect(await decorated.adapter.sendTurn({ threadId: "a", text: "go" } as SendTurnInput)).toEqual({ turnId: "turn-a" });
    await decorated.adapter.sendTurn({ threadId: "b", text: "go" } as SendTurnInput);
    const third = decorated.adapter.sendTurn({ threadId: "c", text: "go" } as SendTurnInput);
    await flush();
    expect(fake.sent).toEqual(["a", "b"]);
    fake.end("a");
    expect(await third).toEqual({ turnId: "turn-c" });
    // Three starts and an end threw within the minute: one line.
    expect(logs.filter((line) => line.startsWith("turn watch failed"))).toEqual(["turn watch failed: count broke"]);
    h.advance(61_000);
    fake.end("b");
    await flush();
    expect(logs.filter((line) => line.startsWith("turn watch failed"))).toEqual(["turn watch failed: count broke", "turn watch failed: count broke again"]);
  });

  it("goes on when asking whose work a turn is throws", async () => {
    const h = home("report");
    h.memory.useTurnOrder(() => { throw new Error("no owner"); });
    const fake = fakeInstance(), decorated = withEngineMemory(fake.instance, h.memory);
    h.memory.turnStarted("warm"); h.spawn("warm"); h.memory.turnEnded("warm");
    expect(await decorated.adapter.sendTurn({ threadId: "warm", text: "go" } as SendTurnInput)).toEqual({ turnId: "turn-warm" });
  });
});

describe("changing the mode while the home runs", () => {
  it("lets every waiting turn in at once when the Admin turns the limit off or to report", async () => {
    for (const mode of ["off", "report"] as const) {
      const h = home("on:2");
      h.people.add("a").add("b").add("c");
      await h.ask("a"); await h.ask("b");
      void h.ask("c"); void h.ask("d");
      await flush();
      expect(h.started).toEqual(["a", "b"]);
      expect(h.cap.limits({ turnCap: { mode } })).toMatchObject({ turnCap: { mode, taken: true } });
      await flush();
      expect([h.started, h.memory.limited(), h.memory.waiting()], mode).toEqual([["a", "b", "c", "d"], false, false]);
    }
  });

  it("holds new turns once turned on, stops none that run, and lets them in as the number falls under the limit", async () => {
    const h = home("report");
    const fake = fakeInstance(), decorated = withEngineMemory(fake.instance, h.memory);
    for (const threadId of ["a", "b", "c", "d"]) { h.people.add(threadId); h.memory.turnStarted(threadId); h.spawn(threadId); await decorated.adapter.sendTurn({ threadId, text: "go" } as SendTurnInput); }
    expect(fake.sent).toEqual(["a", "b", "c", "d"]);
    h.cap.limits({ turnCap: { mode: "on", max: 3 } });
    expect(h.memory.busy()).toBe(4);
    h.people.add("e");
    void h.ask("e");
    await flush();
    expect(h.started).toEqual([]);
    fake.end("a");
    await flush();
    expect(h.started).toEqual([]);
    fake.end("b");
    await flush();
    expect(h.started).toEqual(["e"]);
  });

  it("takes a new number at once: a higher one lets waiting turns in", async () => {
    const h = home("on:2");
    h.people.add("a").add("b").add("c").add("d");
    await h.ask("a"); await h.ask("b");
    void h.ask("c"); void h.ask("d");
    await flush();
    h.cap.limits({ turnCap: { mode: "on", max: 3 } });
    await flush();
    expect(h.started).toEqual(["a", "b", "c"]);
  });
});

describe("report and off change nothing about when a turn runs", () => {
  /** The same work under one word: cold turns and a warm one, a burst lane's, people's and bots', more at once than the
   * number. Each turn is sent a second apart and ended in the order it started; with a plan's limit or little memory
   * some wait, as they did before there was any limit of this kind. */
  async function script(word: string | undefined, input: { planMost?: number; available?: number } = {}) {
    const h = home(word, input);
    const fake = fakeInstance(), decorated = withEngineMemory(fake.instance, h.memory);
    const trace: unknown[] = [], notices: string[] = [];
    decorated.adapter.onEvent((event) => { if (event.type === "runtime.notice") notices.push(`${event.threadId}: ${event.message}`); });
    const note = (what: string) => trace.push([what, [...fake.sent], h.memory.counts(), h.memory.limited(), h.memory.laneHasRoom(), h.memory.waiting(), h.memory.busy(), [...notices], [...h.signals]]);
    const send = (threadId: string) => void decorated.adapter.sendTurn({ threadId, text: "go" } as SendTurnInput).then(() => { if (!h.memory.hasEngine(threadId)) h.spawn(threadId); }, () => {});
    h.people.add("p1").add("p2");
    h.lanes.add("lane1").add("lane2");
    const turns = ["p1", "routine", "lane1", "webhook", "lane2", "handoff", "p2"];
    for (const threadId of turns) {
      send(threadId);
      await flush();
      note(`sent ${threadId}`);
      h.advance(1_000);
    }
    h.waiting.add("p1");
    h.memory.wake();
    await flush();
    note("p1 waits on its hand-off");
    h.advance(BOT_TURN_GIVES_WAY_MS);
    let again = false;
    for (let done = 0; done < fake.sent.length; done++) {
      const threadId = fake.sent[done]!;
      fake.end(threadId);
      await flush();
      note(`ended ${threadId}`);
      h.advance(1_000);
      if (threadId !== "routine" || again) continue;
      // Its engine is warm now: where nothing holds turns, its next one goes straight in.
      again = true;
      send("routine");
      await flush();
      note("sent routine again");
    }
    return { trace, sent: fake.sent, counts: h.memory.counts(), report: h.cap.report()!, logs: h.logs };
  }
  const everyTurn = ["handoff", "lane1", "lane2", "p1", "p2", "routine", "routine", "webhook"];

  it("admits the same turns in the same order with the same counts as with no limit at all", async () => {
    const off = await script("off"), report = await script("report:2"), unset = await script(undefined);
    expect(report.trace).toEqual(off.trace);
    expect(unset.trace).toEqual(off.trace);
    // Seven turns at once ran in each: nothing was held.
    expect((off.trace[6] as unknown[])[1]).toEqual(["p1", "routine", "lane1", "webhook", "lane2", "handoff", "p2"]);
    expect((off.trace[6] as [string, string[], { most: number | null; queuedEver: number }])[2]).toMatchObject({ running: 7, most: null, queuedEver: 0 });
    expect([...off.sent].sort()).toEqual(everyTurn);
  });

  it("holds exactly what the Starter plan's limit of two held before, and nothing more", async () => {
    const starter = { planMost: 2 };
    const off = await script("off", starter), report = await script("report:2", starter), unset = await script(undefined, starter), sized = await script("report", starter);
    for (const other of [report, unset, sized]) expect(other.trace).toEqual(off.trace);
    // Turns really waited here, so the order they were let in is part of what is compared.
    expect(off.counts.queuedEver).toBeGreaterThan(2);
    expect((off.trace[6] as [string, string[], { most: number | null }])[2]).toMatchObject({ most: 2 });
    // The plan's limit takes no place for a burst's lane, as before: a lane turn ran beside the two it allows.
    expect((off.trace[6] as [string, string[]])[1]).toEqual(["p1", "routine", "lane1"]);
    expect([...off.sent].sort()).toEqual(everyTurn);
  });

  it("holds exactly what memory held before where there is little of it, with and without the plan's limit", async () => {
    // 8 GB with 2.4 GB available: less the tenth kept back, two engines of 700 MB fit at once.
    for (const tight of [{ available: 2.4 * GB }, { available: 2.4 * GB, planMost: 2 }]) {
      const off = await script("off", tight), report = await script("report:2", tight), unset = await script(undefined, tight);
      expect(report.trace, JSON.stringify(tight)).toEqual(off.trace);
      expect(unset.trace, JSON.stringify(tight)).toEqual(off.trace);
      expect(off.counts.queuedEver, JSON.stringify(tight)).toBeGreaterThan(2);
      expect((off.trace[6] as [string, string[]])[1], JSON.stringify(tight)).toHaveLength(2);
      expect([...off.sent].sort(), JSON.stringify(tight)).toEqual(everyTurn);
    }
  });

  it("while report counts what on would have held: the lane's turns and the warm one among them", async () => {
    const { report, logs } = await script("report:2");
    expect(report).toMatchObject({ mode: 1, max: 2, source: 1, running: 0 });
    // Eight turns started (one thread twice); seven ran at once, burst lane and all.
    expect(report.hour).toMatchObject({ turns: 8, peak: 7 });
    // p1 and the routine had the two places. Both lane turns, the webhook, the hand-off and p2 would have waited, and so
    // would the routine's second turn, warm engine or not. p2 would have started once p1 waited on its hand-off and the
    // count next looked: 301 seconds after it was sent.
    expect(report.hour).toMatchObject({ personWaits: 1, personWaitMs: 301_000, botWaits: 5, botHeld: 0 });
    expect(report.hour.botWaitMs).toBeGreaterThan(4 * BOT_TURN_GIVES_WAY_MS);
    expect(logs.filter((line) => line.includes("turns at once this hour"))).toEqual(["3 turns at once this hour, more than the 2 this Cloud's limit is for"]);
    expect((await script("off")).report).toMatchObject({ mode: 0, hour: { turns: 0, peak: 0 } });
  });
});
