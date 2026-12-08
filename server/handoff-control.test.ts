import { describe, expect, it } from "vitest";

import type { CoordinateBotsCall, CoordinatorHost, HandoffView, HostTurnResult, RoomAddress } from "./coordinator.ts";
import { createHandoffControl, type HandoffControlAnswer } from "./handoff-control.ts";
import { RuntimeCoordinator } from "./runtime-coordinator.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

const chief: RoomAddress = { botId: "chief", threadId: "chief-chat" };
const builder: RoomAddress = { botId: "builder", threadId: "builder-work" };
const tester: RoomAddress = { botId: "tester", threadId: "tester-work" };

type Script = (node: HandoffView) => HostTurnResult | "hold" | undefined;

function world(script: Script = () => undefined) {
  const runs: Array<{ node: HandoffView; text: string; signal: AbortSignal }> = [];
  const held = new Map<string, (outcome: HostTurnResult) => void>();
  const host: CoordinatorHost = {
    validate: () => undefined,
    busy: () => false,
    run(node, _resumed, signal, composed) {
      runs.push({ node, text: composed?.text ?? "", signal });
      const outcome = script(node);
      if (outcome !== "hold") return Promise.resolve(outcome ?? { ok: true, text: `${node.botId} done` });
      return new Promise<HostTurnResult>(resolve => {
        signal.addEventListener("abort", () => { held.delete(node.id); resolve({ ok: false, text: "Coordinated work was stopped" }); }, { once: true });
        held.set(node.id, resolve);
      });
    },
    park() {}, report() {}, changed() {},
    names: (node, parent) => ({ requester: parent?.botId ?? "Milind", assignee: node.botId, person: "Milind" }),
    levelOf: () => ({ level: "ask" }),
    chiefOf: () => false,
  };
  const coordinator = new RuntimeCoordinator({ dataDir: ":memory:", host, log: () => {} });
  coordinator.beginTurn({ id: "gen-1", address: chief, brief: "Ship the CSV export", level: "ask", origin: { kind: "user", request: "Ship the CSV export" } });
  const followUps: CoordinateBotsCall[] = [];
  let generation = "gen-1";
  const outsideThreads = new Set<string>();
  let handle = createHandoffControl();
  let afterEnqueue: ((requestId: string) => HandoffControlAnswer | undefined) | undefined;
  let beforeEnqueue: (() => void) | undefined;
  const deps = () => ({
    outside: (threadId: string) => outsideThreads.has(threadId) ? "outside work stays here" : undefined,
    node: (id: string) => coordinator.node(id),
    name: (botId: string) => botId === "builder" ? "Builder" : undefined,
    stop: (id: string) => coordinator.stopHandoff(id),
    openIn: (threadId: string) => coordinator.inThread(threadId, { open: true }),
    followUp: async (call: CoordinateBotsCall): Promise<HandoffControlAnswer> => {
      followUps.push(call);
      await flush();
      beforeEnqueue?.();
      const target = call.botIds[0] === tester.botId ? tester : builder;
      try {
        const { node } = coordinator.enqueue(chief, generation, undefined, { botId: target.botId, threadId: call.thread }, call.message, { rework: true });
        return afterEnqueue?.(node.id) ?? { status: 200, body: { receipts: [{ botId: target.botId, outcome: "queued", requestId: node.id }] } };
      } catch (error) {
        return { status: 409, body: { error: (error as Error).message } };
      }
    },
  });
  const control = (req: Parameters<typeof handle>[1]) => handle(deps(), req);
  const send = (target: RoomAddress, text: string, opts: { parentId?: string; from?: RoomAddress; fanOut?: string } = {}) =>
    coordinator.enqueue(opts.from ?? chief, "gen-1", opts.parentId, target, text, { rework: false, ...(opts.fanOut ? { fanOut: opts.fanOut } : {}) }).node;
  const asChief = (action: "stop" | "continue", id: string, message?: string) =>
    control({ action, id, ...(message ? { message } : {}), senderId: chief.botId, fromThreadId: chief.threadId });
  const personAsks = (id: string, text: string) => {
    coordinator.beginTurn({ id, address: chief, brief: text, level: "ask", origin: { kind: "user", request: text } });
    generation = id;
  };
  return { coordinator, runs, held, followUps, send, control, asChief, personAsks, markOutside: (threadId: string) => outsideThreads.add(threadId),
    restartControl: () => { handle = createHandoffControl(); },
    failBeforeEnqueue: (error: Error | undefined) => { beforeEnqueue = error ? () => { throw error; } : undefined; },
    failAfterEnqueue: (answer: HandoffControlAnswer | undefined) => { afterEnqueue = answer ? () => answer : undefined; } };
}

describe("handoff control: stop", () => {
  it("stops a running hand-off the conversation started, aborting its turn, through the same stop the person's Stop runs", async () => {
    const w = world(() => "hold");
    const b = w.send(builder, "Build it");
    w.coordinator.tick();
    expect(w.coordinator.node(b.id)?.status).toBe("running");

    expect(await w.asChief("stop", b.id)).toEqual({ status: 200, body: { outcome: "stopped", status: "cancelled" } });
    expect(w.runs.find(r => r.node.id === b.id)!.signal.aborted).toBe(true);
    await flush();
    expect(w.coordinator.node(b.id)).toMatchObject({ status: "cancelled", result: "Stopped by user" });

    expect((await w.asChief("stop", b.id)).body).toMatchObject({ outcome: "already-ended" });
    w.coordinator.endTurn("gen-1", { ok: true, text: "" });
    w.coordinator.tick();
    expect(w.runs.at(-1)).toMatchObject({ node: { id: "gen-1" } });
    expect(w.runs.at(-1)!.text).toContain(`report on assignment ${b.id}: cancelled (stopped)`);
  });

  it("stops a queued hand-off before it runs", async () => {
    const w = world(() => "hold");
    const b = w.send(builder, "Build it");
    expect(w.coordinator.node(b.id)?.status).toBe("queued");
    expect((await w.asChief("stop", b.id)).status).toBe(200);
    w.coordinator.tick();
    expect(w.runs.some(r => r.node.id === b.id)).toBe(false);
    expect(w.coordinator.node(b.id)?.status).toBe("cancelled");
  });

  it("refuses a hand-off another conversation started, one a teammate handed on, and the conversation's own turn", async () => {
    const w = world(() => "hold");
    const b = w.send(builder, "Build it");
    w.coordinator.tick();
    const deeper = w.send(tester, "Test it", { parentId: b.id, from: builder });

    expect((await w.control({ action: "stop", id: b.id, senderId: "tester", fromThreadId: "tester-chat" })).status).toBe(404);
    expect((await w.control({ action: "stop", id: b.id, senderId: chief.botId, fromThreadId: "chief-other" })).status).toBe(404);
    expect((await w.asChief("stop", deeper.id)).status).toBe(404);
    expect((await w.asChief("stop", "gen-1")).status).toBe(404);
    expect((await w.asChief("stop", "as_missing")).status).toBe(404);
    expect(w.coordinator.node(b.id)?.status).toBe("running");
    expect(w.coordinator.node(deeper.id)?.status).toBe("queued");

    expect((await w.control({ action: "stop", id: deeper.id, senderId: builder.botId, fromThreadId: builder.threadId })).status).toBe(200);
    expect(w.coordinator.node(deeper.id)?.status).toBe("cancelled");
    expect(w.coordinator.node(b.id)?.status).toBe("running");
  });

  it("refuses every action from a conversation an outside event drove, before it reads the hand-off", async () => {
    const w = world(() => "hold");
    const b = w.send(builder, "Build it");
    w.coordinator.tick();
    w.markOutside(chief.threadId);
    for (const action of ["stop", "continue"] as const) {
      expect(await w.asChief(action, b.id, "Drop it")).toEqual({ status: 403, body: { error: "outside work stays here" } });
    }
    expect(w.coordinator.node(b.id)?.status).toBe("running");
    expect(w.followUps).toEqual([]);
  });
});

describe("handoff control: continue", () => {
  it("sends a follow-up only once the hand-off has ended", async () => {
    const w = world(node => node.botId === "builder" ? "hold" : undefined);
    const b = w.send(builder, "Build it");
    w.coordinator.tick();
    expect((await w.asChief("continue", b.id, "Now add tests")).body.error).toMatch(/still running/);
    const t = w.send(tester, "Test it");
    w.coordinator.tick(); await flush();
    expect((await w.asChief("continue", t.id, "Now test CSV")).status).toBe(200);
    expect(w.followUps).toEqual([{ botIds: [tester.botId], message: "Now test CSV", rework: true, thread: tester.threadId, reply: "resume", consult: false, continues: t.id }]);
  });

  it("continues a hand-off the person stopped with Stop once the person asks again, in its own thread", async () => {
    const w = world(node => node.botId === "builder" ? "hold" : undefined);
    const b = w.send(builder, "Build it");
    w.coordinator.tick();
    expect(w.coordinator.stopHandoff(b.id)).toBe("stopped");
    await flush(); await flush();
    expect(w.coordinator.node(b.id)?.status).toBe("cancelled");
    w.personAsks("gen-2", "Have the builder carry on");
    const answer = await w.asChief("continue", b.id, "Carry on from where you stopped");
    expect(answer.status).toBe(200);
    expect(w.followUps).toEqual([{ botIds: [builder.botId], message: "Carry on from where you stopped", rework: true, thread: builder.threadId, reply: "resume", consult: false, continues: b.id }]);
  });

  it("tells the bot what to say when the person's carry on reached it while it was still answering their Stop", async () => {
    const w = world(node => node.botId === "builder" ? "hold" : undefined);
    const b = w.send(builder, "Build it");
    w.coordinator.tick();
    expect(w.coordinator.stopHandoff(b.id)).toBe("stopped");
    await flush(); await flush();
    const answer = await w.asChief("continue", b.id, "Carry on from where you stopped");
    expect(answer).toEqual({ status: 409, body: { error: 'Not sent: the person\'s message reached you while you were still answering the stop. Tell them, in these words: "Builder is stopped. Ask me again now and Builder carries on."' } });
    w.personAsks("gen-2", "Have the builder carry on");
    expect((await w.asChief("continue", b.id, "Carry on from where you stopped")).status).toBe(200);
  });

  it("sends one follow-up per ended hand-off until that follow-up ends, even when two continues race", async () => {
    let turns = 0;
    const w = world(() => turns++ === 0 ? undefined : "hold");
    const t = w.send(tester, "Test it");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(t.id)?.status).toBe("completed");

    const [first, second] = await Promise.all([w.asChief("continue", t.id, "Test CSV"), w.asChief("continue", t.id, "Test JSON")]);
    expect([first.status, second.status]).toEqual([200, 409]);
    expect(second.body.error).toMatch(/being sent now/);
    expect(w.followUps).toHaveLength(1);
    expect((await w.asChief("continue", t.id, "Test XML")).body.error).toMatch(/still open/);

    const followUp = (first.body.receipts as Array<{ requestId: string }>)[0]!.requestId;
    w.coordinator.tick();
    w.held.get(followUp)!({ ok: true, text: "CSV tested" });
    await flush(); await flush();
    expect(w.coordinator.node(followUp)?.status).toBe("completed");
    expect((await w.asChief("continue", t.id, "Test XML")).status).toBe(200);
    expect(w.followUps).toHaveLength(2);
  });

  it("refuses a second live follow-up in a teammate's thread after a restart and through a follow-up to a follow-up", async () => {
    let turns = 0;
    const w = world(() => turns++ === 0 ? undefined : "hold");
    const t = w.send(tester, "Test it");
    w.coordinator.tick(); await flush();

    const first = await w.asChief("continue", t.id, "Test CSV");
    const b = (first.body.receipts as Array<{ requestId: string }>)[0]!.requestId;
    w.restartControl();
    expect((await w.asChief("continue", t.id, "Test JSON")).body.error).toMatch(`still open (${b})`);

    w.coordinator.tick();
    w.held.get(b)!({ ok: true, text: "CSV tested" });
    await flush(); await flush();
    const second = await w.asChief("continue", b, "Now JSON");
    expect(second.status).toBe(200);
    const c = (second.body.receipts as Array<{ requestId: string }>)[0]!.requestId;
    expect((await w.asChief("continue", t.id, "Test XML")).body.error).toMatch(`still open (${c})`);
    expect(w.followUps).toHaveLength(2);
  });

  it("lets the hand-off be continued again when sending the follow-up failed before it was accepted", async () => {
    const w = world();
    const t = w.send(tester, "Test it");
    w.coordinator.tick(); await flush();
    w.failBeforeEnqueue(new Error("registry save failed"));
    const failed = await w.asChief("continue", t.id, "Test CSV");
    expect(failed).toEqual({ status: 502, body: { error: "the follow-up was not sent (registry save failed); try again" } });
    w.failBeforeEnqueue(undefined);
    expect((await w.asChief("continue", t.id, "Test CSV")).status).toBe(200);
  });

  it("reports a follow-up accepted before sending failed, and holds the thread for it", async () => {
    const w = world(() => "hold");
    const t = w.send(tester, "Test it");
    w.coordinator.tick();
    w.held.get(t.id)!({ ok: true, text: "tested" });
    await flush(); await flush();
    w.failAfterEnqueue({ status: 409, body: { error: "could not reopen the thread" } });
    const answer = await w.asChief("continue", t.id, "Test CSV");
    expect(answer.status).toBe(200);
    const accepted = (answer.body.receipts as Array<{ requestId: string }>)[0]!.requestId;
    expect(w.coordinator.node(accepted)?.status).toBe("queued");
    expect(answer.body.message).toMatch("could not reopen the thread");
    w.failAfterEnqueue(undefined);
    expect((await w.asChief("continue", t.id, "Test JSON")).body.error).toMatch(`still open (${accepted})`);
  });
});
