import { describe, expect, it } from "vitest";

import { Runtime, type BeginRequest } from "./runtime.ts";
import { openRuntimeStore } from "./store.ts";
import { FakeClock } from "./testing/fake-clock.ts";
import { FakeRunner, complete, handOut, hang, needsInput } from "./testing/fake-runner.ts";
import type { EnqueueRequest } from "./types.ts";

type AnyResult = { ok: boolean; assignment?: any; reason?: string };
const ok = <T extends AnyResult>(result: T) => {
  if (!result.ok || !result.assignment) throw new Error(result.reason ?? "enqueue refused");
  return result.assignment;
};

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

const rootRequest: BeginRequest = {
  origin: { kind: "person", source: "chat", ref: "chief-chat", quote: "start" },
  requester: { kind: "person", threadId: "chief-chat", chief: true },
  assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "chief-chat" } },
  brief: "start",
  level: "auto",
};

const toBot = (botId: string, parentId: string, brief = `Build it, ${botId}`, patch: Partial<EnqueueRequest> = {}): EnqueueRequest => ({
  parentId,
  origin: { kind: "person", source: "chat" },
  requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat", chief: true },
  assignee: { botId, destination: { kind: "work_thread", threadId: `${botId}-work` } },
  brief,
  levels: { own: "ask", chief: "auto" },
  driverKind: "claudeAgent",
  ...patch,
});

const makeRuntime = (store: ReturnType<typeof openRuntimeStore>, runner: FakeRunner, clock: FakeClock) => {
  const runtime = new Runtime(store, runner, { clock, limits: { queueMs: 1_000, stallMs: 60_000 }, log: () => {} });
  runner.attach(runtime);
  runner.lookup = id => store.get(id);
  runtime.open();
  return runtime;
};

async function setupQuestion() {
  const store = openRuntimeStore(":memory:");
  const clock = new FakeClock();
  const runner = new FakeRunner({ chief: { name: "Chief", chief: true }, b: { name: "B" }, c: { name: "C" } });
  const runtime = makeRuntime(store, runner, clock);
  const root = runtime.begin(rootRequest);
  const parent = ok(runtime.enqueue({ ...toBot("b", root.id, "notify B"), mode: "notify", reply: "none" }));
  runner.script("b", handOut([
    { assignee: { botId: "c", destination: { kind: "work_thread", threadId: "c-work" } }, brief: "ask C", levels: { own: "ask" }, reply: "resume", driverKind: "claudeAgent" },
  ], complete("B waiting on C")));
  runner.script("c", needsInput("Which one?"));
  runtime.end(root.id, { ok: true, text: "sent" });
  runtime.tick();
  await flush();
  const child = store.children(parent.id)[0]!;
  runtime.tick();
  await flush();
  runner.setCanStart("b", false);
  runtime.tick();
  return { store, clock, runner, runtime, parent, child };
}

describe("Runtime queue expiry ordering", () => {
  it("keeps an answered child queued while its obsolete parent waits for dispatch", async () => {
    const x = await setupQuestion();
    x.clock.advance(2_000);
    x.runner.setCanStart("c", false);
    expect(x.runtime.answer(x.child.id, "the answer", { kind: "default" })).toBe(true);

    x.runtime.tick();

    expect(x.store.get(x.parent.id)).toMatchObject({ status: "waiting" });
    expect(x.store.get(x.child.id)).toMatchObject({ status: "queued" });
    expect(x.store.get(x.parent.id)?.outcome).toBeUndefined();
    expect(x.store.get(x.child.id)?.outcome).toBeUndefined();
    x.runtime.close();
    x.store.close();
  });

  it("still expires a parent whose child remains an unanswered question", async () => {
    const x = await setupQuestion();
    x.clock.advance(2_000);

    x.runtime.tick();

    expect(x.store.get(x.parent.id)).toMatchObject({ status: "failed", outcome: "expired" });
    expect(x.store.get(x.child.id)).toMatchObject({ status: "failed", outcome: "expired" });
    x.runtime.close();
    x.store.close();
  });

  it("keeps restart reruns on the existing queue expiry path", async () => {
    const store = openRuntimeStore(":memory:");
    const firstClock = new FakeClock();
    const firstRunner = new FakeRunner({ chief: { name: "Chief", chief: true }, builder: { name: "Builder" } });
    const first = makeRuntime(store, firstRunner, firstClock);
    const root = first.begin(rootRequest);
    const child = ok(first.enqueue(toBot("builder", root.id)));
    firstRunner.script("builder", complete("built"));
    firstRunner.script("chief", hang());
    first.tick();
    await flush();
    first.end(root.id, { ok: true, text: "handed out" });
    first.tick();
    first.close();

    const secondClock = new FakeClock();
    const secondRunner = new FakeRunner({ chief: { name: "Chief", chief: true }, builder: { name: "Builder" } });
    const second = makeRuntime(store, secondRunner, secondClock);
    secondRunner.setCanStart("chief", false);
    secondClock.advance(2_000);
    second.tick();

    expect(store.get(root.id)).toMatchObject({ status: "failed", outcome: "expired" });
    expect(store.get(child.id)).toMatchObject({ status: "completed" });
    second.close();
    store.close();
  });
});
