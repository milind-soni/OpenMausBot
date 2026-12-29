import { afterEach, describe, expect, it } from "vitest";

import type { CoordinatorHost } from "../coordinator.ts";
import { RuntimeCoordinator } from "../runtime-coordinator.ts";
import { checkInvariants } from "./invariants.ts";
import { Runtime } from "./runtime.ts";
import { openRuntimeStore, type RuntimeStore } from "./store.ts";
import { FakeClock } from "./testing/fake-clock.ts";
import { complete, continueTurn, custom, FakeRunner, handOut, hang, needsInput, type ChildSpec, type Script } from "./testing/fake-runner.ts";
import type { Answerer, Assignment, EnqueueResult, Limits } from "./types.ts";

const Q = "CSV or Excel?";
const STOPPED = "Stopped after asking the same question 3 times with no answer";
const NO_PROGRESS = { okToolCalls: 0, toolCalls: 2 };

interface World { store: RuntimeStore; clock: FakeClock; runner: FakeRunner; rt: Runtime; limits: Partial<Limits> }
const worlds: World[] = [];

function world(limits: Partial<Limits> = {}): World {
  const store = openRuntimeStore(":memory:");
  const clock = new FakeClock();
  const runner = new FakeRunner({ chief: { name: "Chief", chief: true }, dev: { name: "Dev" }, qa: { name: "QA" } });
  const rt = new Runtime(store, runner, { clock, limits, log: () => {} });
  runner.attach(rt);
  rt.open();
  const w: World = { store, clock, runner, rt, limits };
  worlds.push(w);
  return w;
}

function reopen(w: World): void {
  w.rt.close();
  w.runner.reboot();
  w.rt = new Runtime(w.store, w.runner, { clock: w.clock, limits: w.limits, log: () => {} });
  w.runner.attach(w.rt);
  w.rt.open();
}

afterEach(() => {
  for (const w of worlds.splice(0)) { w.rt.close(); w.store.close(); }
});

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function drain(w: World): Promise<void> {
  let last = "";
  for (let i = 0; i < 80; i += 1) {
    w.rt.tick();
    await flush();
    const now = w.store.all().map(a => `${a.id}:${a.status}:${a.executions}`).join("|");
    if (now === last) return;
    last = now;
  }
  throw new Error("drain: the runtime did not settle");
}

/** Ticks until the assignment's `n`th turn has started and everything it could do at once is done. */
async function turn(w: World, id: string, n: number): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (w.runner.runs(id).length >= n) return;
    w.rt.tick();
    await flush();
  }
  throw new Error(`turn ${n} of ${id} never started`);
}

const get = (w: World, id: string): Assignment => {
  const a = w.store.get(id);
  if (!a) throw new Error(`no assignment ${id}`);
  return a;
};
const ok = (r: EnqueueResult): Assignment => { if (!r.ok) throw new Error(r.reason); return r.assignment; };
const invariants = (w: World) => expect(checkInvariants(w.store, w.runner.live())).toEqual([]);
const stalledEvents = (w: World, id: string) => w.store.events(id).filter(e => e.kind === "stalled").map(e => e.detail);

/** Refuses the first `kind` write for the assignment, as a full disk would; returns how many it refused. */
function refuseOnce(w: World, id: string, kind: string): () => number {
  const update = w.store.update;
  let refused = 0;
  w.store.update = (a, event) => {
    if (a.id === id && event?.kind === kind && refused === 0) { refused += 1; throw new Error("disk hiccup"); }
    update(a, event);
  };
  return () => refused;
}

const begin = (w: World): Assignment => w.rt.begin({
  origin: { kind: "person", source: "chat", quote: "Ship the export" },
  requester: { kind: "person", threadId: "chief-chat", chief: true },
  assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "chief-chat" } },
  brief: "Ship the export", level: "auto",
});
const work = (bot: string, over: Partial<ChildSpec> = {}): ChildSpec =>
  ({ assignee: { botId: bot, destination: { kind: "work_thread", threadId: `${bot}-work` } }, brief: `Build it, ${bot}`, levels: { own: "full" }, ...over });

/** A question as the coordinator hands it over: the default stays in its text, and its requester may decide it. */
const askWords = (question: string, fallback?: string): Script =>
  custom(() => ({ kind: "needs_input", question, decide: fallback === undefined ? {} : { default: fallback } }));
const ask = (question = Q, fallback = "CSV"): Script => askWords(`${question}\nDefault: ${fallback}`, fallback);

function start(scripts: Script[], over: Partial<ChildSpec> = {}, w = world()): { w: World; root: Assignment; child: Assignment } {
  const root = begin(w);
  const child = ok(w.rt.enqueue(w.runner.childRequest(root, work("dev", over))));
  w.runner.script("dev", ...scripts);
  w.rt.end(root.id, { ok: true, text: "Handed out" });
  return { w, root, child };
}

function expectStopped(w: World, id: string, turns: number): void {
  expect(get(w, id)).toMatchObject({ status: "failed", outcome: "stalled", executions: turns });
  expect(w.runner.runs(id)).toHaveLength(turns);
  expect(stalledEvents(w, id)).toEqual(["no progress: the same question 3 times"]);
  invariants(w);
}

describe("a hand-off that repeats a question nobody answers", () => {
  it("TEST-1: ends failed (stalled) on the third ask, with no fourth turn", async () => {
    const { w, child } = start([ask(), ask(), ask()]);
    await drain(w);
    expectStopped(w, child.id, 3);
    expect(w.store.events(child.id).map(e => e.kind).slice(-4)).toEqual(["stalled", "settled", "reported", "woken"]);
    expect(w.runner.parks(child.id)).toHaveLength(2);
  });

  it("TEST-2: returns the failure and the quoted question to the requester, and the tree settles", async () => {
    const { w, root, child } = start([ask(), ask(), ask()]);
    w.runner.script("chief", complete("silent"), complete("silent"), complete("reported it"));
    await drain(w);
    const settled = w.runner.runs(root.id).at(-1)?.input?.settled;
    expect(settled?.map(a => [a.id, a.status, a.outcome, a.outcomeDetail, a.result])).toEqual([
      [child.id, "failed", "stalled", STOPPED, `${STOPPED}: "${Q} Default: CSV"`],
    ]);
    expect(w.runner.reports(child.id)).toHaveLength(1);
    expect(w.store.inbox({ threadId: "chief-chat" }).map(i => i.kind)).toEqual(["needs_input", "needs_input", "stalled"]);
    expect(get(w, root.id)).toMatchObject({ status: "completed", result: "reported it" });
    invariants(w);
  });

  it("TEST-2: gives the reason as the result even when an earlier turn left text there", async () => {
    const { w, child } = start([continueTurn("halfway", "The step cap was reached."), ask(), ask(), ask()]);
    await drain(w);
    expectStopped(w, child.id, 4);
    expect(get(w, child.id).result).toBe(`${STOPPED}: "${Q} Default: CSV"`);
  });

  it("leaves no question, choice or count on the failed row", async () => {
    const { w, child } = start([ask(), ask(), ask()]);
    await drain(w);
    expectStopped(w, child.id, 3);
    for (const gone of ["question", "decide", "asks", "answer", "answeredBy"]) expect(gone in get(w, child.id)).toBe(false);
  });

  it("TEST-3: two asks and then an answer of its own completes as usual", async () => {
    const { w, root, child } = start([ask(), ask(), complete("built")]);
    await turn(w, child.id, 2);
    expect(get(w, child.id).asks?.count).toBe(2);
    await drain(w);
    expect(get(w, child.id)).toMatchObject({ status: "completed", outcome: "done", result: "built", executions: 3 });
    expect("asks" in get(w, child.id)).toBe(false);
    expect(get(w, root.id).status).toBe("completed");
    invariants(w);
  });

  it("TEST-4: a different question in between starts the count again", async () => {
    const { w, child } = start([ask(), ask(), ask("Which region?"), ask(), ask(), ask()]);
    await drain(w);
    expectStopped(w, child.id, 6);
  });

  it("TEST-5: the same question with another default is a different question", async () => {
    const { w, child } = start([ask(Q, "CSV"), ask(Q, "CSV"), ask(Q, "Excel"), ask(Q, "Excel"), ask(Q, "Excel")]);
    await drain(w);
    expectStopped(w, child.id, 5);
    expect(get(w, child.id).result).toBe(`${STOPPED}: "${Q} Default: Excel"`);
  });

  it.each<[string, Answerer | undefined]>([["the requesting bot", { kind: "bot", botId: "chief" }], ["the person", undefined]])(
    "TEST-6: an answer from %s starts the count again", async (_who, by) => {
      const { w, child } = start([ask(), ask(), ask(), ask(), ask()]);
      w.runner.script("chief", complete("silent"), custom(() => {
        expect(w.rt.answer(child.id, "Excel", by)).toBe(true);
        return { kind: "completed", text: "answered" };
      }));
      await drain(w);
      expectStopped(w, child.id, 5);
    });

  it("TEST-7: other case, spacing or ordinary punctuation is still the same question", async () => {
    const { w, child } = start([askWords("CSV or Excel?\nDefault: CSV", "CSV"), askWords("csv  or excel\nDEFAULT: csv.", "csv."),
      askWords("CSV, or Excel?  Default: CSV", "CSV")]);
    await drain(w);
    expectStopped(w, child.id, 3);
    expect(get(w, child.id).result).toBe(`${STOPPED}: "CSV, or Excel? Default: CSV"`);
  });

  it("TEST-8: a restart while the second ask is parked keeps the count", async () => {
    const { w, child } = start([ask(), ask(), ask()]);
    await turn(w, child.id, 2);
    expect(get(w, child.id).status).toBe("needs_input");
    reopen(w);
    expect(get(w, child.id)).toMatchObject({ status: "needs_input", asks: { count: 2 } });
    await drain(w);
    expectStopped(w, child.id, 3);
  });

  it("TEST-8: a restart during the turn that carries the default keeps the count for its rerun", async () => {
    const { w, child } = start([ask(), ask(), hang(), ask()]);
    await turn(w, child.id, 3);
    expect(get(w, child.id)).toMatchObject({ status: "running", answeredBy: { kind: "default" } });
    reopen(w);
    expect(get(w, child.id)).toMatchObject({ status: "queued", restart: "rerun", asks: { count: 2 } });
    await drain(w);
    expectStopped(w, child.id, 4);
  });

  it("TEST-9: a question with a card is never counted, and clears the count", async () => {
    const card = custom(() => ({ kind: "needs_input", question: `${Q}\nDefault: CSV`, cards: ["msg-1"], decide: { default: "CSV" } }));
    const { w, child } = start([ask(), ask(), card, card, card, ask(), ask(), ask()]);
    for (const n of [3, 4, 5]) {
      await turn(w, child.id, n);
      expect(get(w, child.id)).toMatchObject({ status: "needs_input", cards: ["msg-1"] });
      expect("asks" in get(w, child.id)).toBe(false);
      expect(w.rt.answer(child.id, "Done", { kind: "default" })).toBe(true);
    }
    await drain(w);
    expectStopped(w, child.id, 8);
  });

  it.each<[string, Script]>([
    ["a continuation", continueTurn("still going", "The step cap was reached.")],
    ["a wait on a teammate", handOut([work("qa")], complete("handed on"))],
  ])("TEST-10: %s between asks clears the count", async (_what, between) => {
    const { w, child } = start([ask(), ask(), between, ask(), ask(), ask()]);
    await turn(w, child.id, 3);
    expect("asks" in get(w, child.id)).toBe(false);
    await drain(w);
    expectStopped(w, child.id, 6);
  });

  it("TEST-10: a restart that cuts the turn after it handed out work clears the count", async () => {
    const { w, child } = start([ask(), ask(), handOut([work("qa")], hang()), ask(), ask(), ask()]);
    await turn(w, child.id, 3);
    expect(get(w, child.id).asks?.count).toBe(2);
    reopen(w);
    expect(get(w, child.id)).toMatchObject({ status: "waiting", restart: "cut" });
    expect("asks" in get(w, child.id)).toBe(false);
    await drain(w);
    expectStopped(w, child.id, 6);
  });

  it("TEST-11: a third ask only the person can answer parks and reaches the person", async () => {
    const { w, child } = start([ask(), ask(), needsInput(`${Q}\nDefault: CSV`), complete("built")]);
    await turn(w, child.id, 2);
    expect(get(w, child.id).asks?.count).toBe(2);
    await drain(w);
    expect(get(w, child.id)).toMatchObject({ status: "needs_input", question: `${Q}\nDefault: CSV`, executions: 3 });
    expect("asks" in get(w, child.id)).toBe(false);
    expect(w.runner.parks(child.id)).toHaveLength(3);
    expect(w.runner.parks(child.id).at(-1)?.a?.decide).toBeUndefined();
    expect(stalledEvents(w, child.id)).toEqual([]);
    invariants(w);
    expect(w.rt.answer(child.id, "Excel")).toBe(true);
    await drain(w);
    expect(get(w, child.id)).toMatchObject({ status: "completed", result: "built" });
  });

  it.each(["stalled", "settled"])("TEST-12: a stop whose %s write is refused once still ends stalled, once, and never parks", async (kind) => {
    const { w, child } = start([ask(), ask(), ask()]);
    await turn(w, child.id, 2);
    const refused = refuseOnce(w, child.id, kind);
    await turn(w, child.id, 3);
    expect(refused()).toBe(1);
    expect(get(w, child.id)).toMatchObject({ status: "running", asks: { count: 2 }, answeredBy: { kind: "default" } });
    expect(stalledEvents(w, child.id)).toEqual([]);
    await drain(w);
    expectStopped(w, child.id, 3);
    expect(w.runner.parks(child.id)).toHaveLength(2);
    expect(w.runner.reports(child.id)).toHaveLength(1);
  });

  it("a continuation-guard stop whose settled write is refused once logs one stalled event", async () => {
    const spin = continueTurn("spinning", "Cap.", undefined, NO_PROGRESS);
    const { w, child } = start([spin, spin]);
    const refused = refuseOnce(w, child.id, "settled");
    await drain(w);
    expect(refused()).toBe(1);
    expect(stalledEvents(w, child.id)).toEqual(["no progress: 2 continuations without a successful tool call"]);
    expect(get(w, child.id)).toMatchObject({ status: "failed", outcome: "stalled", executions: 2, guard: { stale: 2 } });
    expect(w.runner.reports(child.id)).toHaveLength(1);
    invariants(w);
  });

  it("TEST-13: two Thai questions that differ only in their marks are two questions", async () => {
    const { w, child } = start([ask("ให้ไปหาป้าไหม"), ask("ให้ไปหาป่าไหม"), ask("ให้ไปหาป้าไหม"), complete("ไปแล้ว")]);
    await turn(w, child.id, 2);
    expect(get(w, child.id).asks?.count).toBe(1);
    await drain(w);
    expect(get(w, child.id)).toMatchObject({ status: "completed", executions: 4 });
    expect(stalledEvents(w, child.id)).toEqual([]);
  });

  it("TEST-16: a one-way notice stops too, with the reason in its result and nobody resumed", async () => {
    const { w, root, child } = start([ask(), ask(), ask()], { mode: "notify", reply: "none" });
    await drain(w);
    expectStopped(w, child.id, 3);
    expect(get(w, child.id).result).toBe(`${STOPPED}: "${Q} Default: CSV"`);
    expect(w.runner.runs(root.id)).toHaveLength(0);
    expect(w.store.inbox({ threadId: "chief-chat" })).toEqual([]);
  });

  it("TEST-17: below Full access the question goes to the person every time, however silent the requester is", async () => {
    const { w, child } = start([ask(), ask(), ask(), ask(), complete("built")], { levels: { own: "auto" } });
    for (const n of [1, 2, 3, 4]) {
      await turn(w, child.id, n);
      await drain(w);
      expect(get(w, child.id)).toMatchObject({ status: "needs_input", level: "auto", executions: n });
      expect("decide" in get(w, child.id)).toBe(false);
      expect("asks" in get(w, child.id)).toBe(false);
      expect(w.store.events(child.id).filter(e => e.kind === "to_person")).toHaveLength(n);
      expect(w.rt.answer(child.id, "CSV")).toBe(true);
    }
    await drain(w);
    expect(get(w, child.id)).toMatchObject({ status: "completed", result: "built" });
    expect(stalledEvents(w, child.id)).toEqual([]);
    invariants(w);
  });

  it("TEST-18: a requester that also waits on another teammate resumes once, after both have ended", async () => {
    const w = world();
    const root = begin(w);
    const qa = ok(w.rt.enqueue(w.runner.childRequest(root, work("qa"))));
    const child = ok(w.rt.enqueue(w.runner.childRequest(root, work("dev"))));
    w.runner.script("dev", ask(), ask(), ask());
    w.runner.script("qa", hang());
    w.rt.end(root.id, { ok: true, text: "Handed out" });
    await drain(w);
    expectStopped(w, child.id, 3);
    expect(get(w, root.id).status).toBe("waiting");
    expect(w.runner.runs(root.id).map(r => r.input?.asked?.map(a => a.id))).toEqual([[child.id], [child.id]]);
    w.runner.release(qa.id, complete("checked"));
    await drain(w);
    expect(w.runner.runs(root.id)).toHaveLength(3);
    expect(w.runner.runs(root.id)[2]?.input?.settled?.map(a => [a.id, a.outcome])).toEqual([[qa.id, "done"], [child.id, "stalled"]]);
    expect(get(w, root.id).status).toBe("completed");
    invariants(w);
  });

  it.each<[string, Script[], number]>([
    ["the continuation guard", [handOut([work("qa")], continueTurn("spinning", "Cap.", undefined, NO_PROGRESS)), continueTurn("spinning", "Cap.", undefined, NO_PROGRESS)], 2],
    ["the repeated question guard", [handOut([work("qa")], ask()), ask(), ask()], 3],
  ])("TEST-19: a stop by %s leaves the asker's own teammate working", async (_guard, scripts, turns) => {
    const { w, root, child } = start(scripts);
    w.runner.script("qa", hang());
    await drain(w);
    expect(get(w, child.id)).toMatchObject({ status: "failed", outcome: "stalled", executions: turns });
    const [qa] = w.store.children(child.id);
    if (!qa) throw new Error("the teammate was not handed any work");
    expect(qa.status).toBe("running");
    expect(w.runner.runs(qa.id)[0]?.signal?.aborted).toBe(false);
    w.runner.release(qa.id, complete("checked"));
    await drain(w);
    expect(get(w, qa.id)).toMatchObject({ status: "completed", result: "checked" });
    expect(w.runner.reports(qa.id)).toHaveLength(1);
    expect(w.runner.runs(child.id)).toHaveLength(turns);
    expect(get(w, root.id).status).toBe("completed");
    invariants(w);
  });

  it.each<[string, (w: World, id: string) => void]>([
    ["stopped by the person", (w, id) => w.rt.cancel(id)],
    ["closed because its wait ran out", w => { w.clock.advance(60_001); w.rt.tick(); }],
  ])("leaves no count on work %s", async (_how, end) => {
    const { w, child } = start([ask()], {}, world({ inputWaitMs: 60_000 }));
    await turn(w, child.id, 1);
    expect(get(w, child.id).asks?.count).toBe(1);
    end(w, child.id);
    expect(["cancelled", "failed"]).toContain(get(w, child.id).status);
    expect("asks" in get(w, child.id)).toBe(false);
  });

  it("refuses an answer that comes after the stop", async () => {
    const { w, child } = start([ask(), ask(), ask()]);
    await drain(w);
    expectStopped(w, child.id, 3);
    const before = get(w, child.id);
    expect(w.rt.answer(child.id, "Excel")).toBe(false);
    expect(w.rt.answer(child.id, "Excel", { kind: "bot", botId: "chief" })).toBe(false);
    await drain(w);
    expect(get(w, child.id)).toEqual(before);
  });

  it("tells apart long questions that differ only at the end", async () => {
    const long = (tail: string) => `Which of these? ${"option ".repeat(2_200)}${tail}`;
    const { w, child } = start([ask(long("CSV?")), ask(long("Excel?")), ask(long("PDF?")), complete("built")]);
    await drain(w);
    expect(get(w, child.id)).toMatchObject({ status: "completed", result: "built", executions: 4 });
    expect(stalledEvents(w, child.id)).toEqual([]);
    invariants(w);
  });

  it("stops a repeated question that names no default", async () => {
    const { w, child } = start([askWords(Q), askWords(Q), askWords(Q)]);
    await drain(w);
    expectStopped(w, child.id, 3);
  });

  it("clips a long question and keeps its closing quote", async () => {
    const long = `Which of these? ${"option ".repeat(2_200)}`;
    const { w, child } = start([ask(long), ask(long), ask(long)]);
    await drain(w);
    expectStopped(w, child.id, 3);
    expect(get(w, child.id).outcomeDetail).toBe(STOPPED);
    expect(get(w, child.id).result).toBe(`${STOPPED}: "${long.slice(0, 300)}"`);
  });

  it("never quotes part of a secret that crosses the clip point", async () => {
    const mockToken = ["sk", "mock-example-token", "0".repeat(24)].join("-");
    const question = `${"a ".repeat(145)}${mockToken}?`;
    const { w, child } = start([ask(question), ask(question), ask(question)]);
    await drain(w);
    expectStopped(w, child.id, 3);
    expect(get(w, child.id).result).toContain("«redact");
    expect(get(w, child.id).result).not.toContain("sk-");
  });
});

describe("what the requester of a repeated question reads", () => {
  async function stopped(beforeResume: (host: CoordinatorHost) => void) {
    const asks = `Did the first half.\nNEEDS INPUT: ${Q}\nDefault: CSV`;
    const resumes: string[] = [];
    let turns = 0;
    let holdTester: () => void = () => {};
    const host: CoordinatorHost = {
      validate: () => undefined, busy: () => false, park: () => {}, report: () => {}, changed: () => {}, chiefOf: () => false,
      names: (node, parent) => ({ requester: parent?.botId ?? "Person", assignee: node.botId, person: "Person" }),
      levelOf: () => ({ level: "full" }),
      run: (node, resumed, _signal, composed) => {
        if (node.botId === "dev") { turns += 1; return Promise.resolve({ ok: true, text: turns <= 3 ? asks : "built" }); }
        if (node.botId === "qa") return new Promise(resolve => { holdTester = () => resolve({ ok: true, text: "checked" }); });
        if (resumed) resumes.push(composed.text);
        return Promise.resolve({ ok: true, text: "Noted" });
      },
    };
    const coordinator = new RuntimeCoordinator({ dataDir: ":memory:", host, log: () => {} });
    const chief = { botId: "chief", threadId: "chief-chat" };
    coordinator.beginTurn({ id: "gen-1", address: chief, brief: "Ship the export", level: "full", origin: { kind: "user", request: "Ship the export" } });
    const { node } = coordinator.enqueue(chief, "gen-1", undefined, { botId: "dev", threadId: "dev-work" }, "Build it");
    coordinator.enqueue(chief, "gen-1", undefined, { botId: "qa", threadId: "qa-work" }, "Check it");
    coordinator.endTurn("gen-1", { ok: true, text: "" });
    for (let i = 0; i < 12; i += 1) { coordinator.tick(); await flush(); }
    beforeResume(host);
    holdTester();
    for (let i = 0; i < 4; i += 1) { await flush(); coordinator.tick(); }
    return { child: coordinator.node(node.id), turns, last: resumes.at(-1) ?? "" };
  }

  it("TEST-2: its next turn carries the failure and the quoted question", async () => {
    const { child, turns, last } = await stopped(() => {});
    expect(turns).toBe(3);
    expect(child).toMatchObject({ status: "failed", outcome: "stalled" });
    expect(last).toContain(`failed (stalled): ${STOPPED}`);
    expect(last).toContain(JSON.stringify(`${STOPPED}: "${Q} Default: CSV"`));
  });

  it("keeps the question out of a report its route no longer admits", async () => {
    const { last } = await stopped(host => {
      host.validate = node => node.botId === "dev" ? "The recipient is not an allowed peer of the sender" : undefined;
    });
    expect(last).toContain("Result withheld: The recipient is not an allowed peer of the sender");
    expect(last).toContain(STOPPED);
    expect(last).not.toContain(Q);
  });
});
