import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../contracts.ts";
import { createPersonFirst, ranFor, readNote, stoppedLine, stoppedNote, type PersonWait } from "./person-first.ts";

const T = "thread-1";
const MIN = 60_000;

function harness(options: { waiting?: () => boolean; firstMs?: number } = {}) {
  let clock = 1_000_000;
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const stops: string[] = [];
  const requeued: string[] = [];
  const first = createPersonFirst({
    firstMs: options.firstMs,
    waiting: () => options.waiting?.() ?? false,
    stop: async (_threadId, line) => { stops.push(line); },
    now: () => clock,
    schedule: (run, ms) => {
      const timer = { at: clock + ms, run, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    },
  });
  const base = { eventId: "e", provider: "claudeAgent" as const, threadId: T, createdAt: "", turnId: "turn-1" };
  const emit = (event: RuntimeEvent) => first.onEvent(event);
  return {
    first,
    stops,
    requeued,
    /** Moves the clock, running the timers that come due on the way. */
    async advance(ms: number) {
      const end = clock + ms;
      for (;;) {
        const due = timers.filter((timer) => timer.live && timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.live = false;
        clock = due.at;
        due.run();
      }
      clock = end;
      await Promise.resolve();
      await Promise.resolve();
    },
    turnStarted: () => emit({ ...base, type: "turn.started" }),
    toolStarted: (itemId: string, summary = "gh run view 42; sleep 30") => emit({ ...base, type: "item.started", itemType: "tool", itemId, title: "Bash", summary }),
    toolDone: (itemId: string) => emit({ ...base, type: "item.completed", itemType: "tool", itemId, ok: true }),
    said: (delta: string) => emit({ ...base, type: "content.delta", streamKind: "assistant_text", delta }),
    turnCompleted: () => emit({ ...base, type: "turn.completed", ok: true, stopReason: "end_turn", cost: null }),
    steered: (): PersonWait => ({ requeue: (note) => requeued.push(note ?? "") }),
  };
}

describe("the person's message goes first", () => {
  it("by default a steer preserves long parallel calls and is still recoverable on Stop and send", async () => {
    const h = harness();
    h.turnStarted();
    h.toolStarted("search");
    h.toolStarted("helper");
    await h.advance(MIN + 1);
    h.first.wait(T, h.steered());
    await h.advance(5 * MIN);
    expect(h.stops).toEqual([]);
    expect(h.requeued).toEqual([]);
    h.first.requeueUnread(T);
    expect(h.requeued).toEqual([""]);
  });

  it("a queued follow-up never cuts short the running turn by default", async () => {
    const h = harness();
    h.toolStarted("search");
    h.first.wait(T, { current: () => true });
    await h.advance(MIN);
    h.toolDone("search");
    h.turnCompleted();
    expect(h.stops).toEqual([]);
  });

  it("a late receipt cannot stop the next request or replay the first person's words", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    let owner = "first";
    const delayed = { ...h.steered(), current: () => owner === "first" };
    h.turnCompleted();
    owner = "second";
    h.turnStarted();
    h.toolStarted("second");
    h.first.wait(T, delayed);
    await h.advance(MIN);
    expect(h.requeued).toEqual([]);
    expect(h.stops).toEqual([]);
    h.first.wait(T, h.steered());
    await h.advance(0);
    expect(h.requeued).toHaveLength(1);
    expect(h.stops).toHaveLength(1);
  });

  it.each([false, true])("rechecks authority at the deadline even after a tool returned (%s)", async (read) => {
    const h = harness({ firstMs: MIN });
    let allowed = true;
    const wait = { ...h.steered(), current: () => allowed };
    h.turnStarted();
    h.toolStarted("first");
    h.first.wait(T, wait);
    if (read) {
      h.toolDone("first");
      h.toolStarted("second");
    }
    allowed = false;
    await h.advance(MIN);
    expect(h.stops).toEqual([]);
    expect(h.requeued).toEqual([]);
  });

  it("does not interrupt a new run if the old one settled just as its wait expired", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("old");
    await h.advance(MIN);
    h.first.wait(T, h.steered());
    h.turnCompleted();
    h.turnStarted();
    await h.advance(0);
    expect(h.stops).toEqual([]);
    expect(h.requeued).toEqual([]);
  });

  it("lets a tool that just returned hand the follow-up to the engine", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("old");
    await h.advance(MIN);
    h.first.wait(T, h.steered());
    h.toolDone("old");
    h.toolStarted("next");
    await h.advance(0);
    expect(h.stops).toEqual([]);
    expect(h.requeued).toEqual([]);
    await h.advance(MIN);
    expect(h.stops).toHaveLength(1);
    expect(h.requeued).toEqual([readNote("Bash: gh run view 42; sleep 30", MIN)]);
  });

  it("stops a tool call that has already held them a minute, and runs their message next with what was stopped", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("poll");
    await h.advance(9 * MIN);
    h.first.wait(T, h.steered());
    await h.advance(0);
    expect(h.stops).toEqual(["Stopped a step that had run for 9 min, to answer you first"]);
    expect(h.requeued).toEqual([stoppedNote("Bash: gh run view 42; sleep 30", 9 * MIN)]);
    expect(h.requeued[0]).toContain("do not wait inside a command again: check it once, then use check_back or wait_until");
  });

  it("gives a young tool call the rest of its minute, and leaves the turn alone when it returns and the bot answers", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("build");
    await h.advance(10_000);
    h.first.wait(T, h.steered());
    await h.advance(20_000);
    h.toolDone("build");
    h.said("The PR is #42; I'll tell you when CI is done.");
    h.toolStarted("next", "npm test");
    await h.advance(10 * MIN);
    expect(h.stops).toEqual([]);
    expect(h.requeued).toEqual([]);
  });

  it("queues a message the engine already read with a note not to repeat its work, when the next call runs long without text", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("first");
    await h.advance(10_000);
    h.first.wait(T, h.steered());
    await h.advance(5_000);
    h.toolDone("first");
    h.toolStarted("second", "npm test");
    await h.advance(MIN);
    expect(h.stops).toHaveLength(1);
    expect(h.requeued).toEqual([readNote("Bash: npm test", MIN)]);
    expect(h.requeued[0]).toContain("do not repeat anything you already did for it");
  });

  it("gives every read message its note, since they can run in separate turns", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("first");
    h.first.wait(T, h.steered());
    h.first.wait(T, h.steered());
    h.toolDone("first");
    h.toolStarted("second", "npm test");
    await h.advance(MIN);
    const note = readNote("Bash: npm test", MIN);
    expect(h.requeued).toEqual([note, note]);
  });

  it("does not queue an answered message again because a newer one is still unread", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("first");
    h.first.wait(T, h.steered());
    h.toolDone("first");
    h.first.wait(T, h.steered());
    h.said("The PR is #42.");
    h.toolStarted("second", "npm test");
    await h.advance(MIN);
    expect(h.stops).toHaveLength(1);
    expect(h.requeued).toEqual([stoppedNote("Bash: npm test", MIN)]);
  });

  it("tells the turn of a message that waited in the queue what was stopped, and never that it may have read it", async () => {
    const h = harness({ firstMs: MIN });
    const notes: string[] = [];
    h.turnStarted();
    h.toolStarted("first");
    h.first.wait(T, { note: (note) => notes.push(note) });
    h.toolDone("first");
    h.toolStarted("second", "npm test");
    await h.advance(MIN);
    expect(h.stops).toHaveLength(1);
    expect(notes).toEqual([stoppedNote("Bash: npm test", MIN)]);
  });

  it("queues every unread steered message again before a stop after which the queue runs", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("first");
    h.first.wait(T, h.steered());
    h.toolDone("first");
    h.toolStarted("second");
    h.first.wait(T, h.steered());
    h.first.wait(T, { ...h.steered(), current: () => false });
    h.first.requeueUnread(T);
    expect(h.requeued, "the first may have been read").toEqual([""]);
    h.first.requeueUnread(T);
    expect(h.requeued).toHaveLength(1);
  });

  it("tells a waiting command's own turn too when a steered message is queued again", async () => {
    const h = harness({ firstMs: MIN });
    const notes: string[] = [];
    h.turnStarted();
    h.toolStarted("poll");
    h.first.wait(T, { alone: true, note: (note) => notes.push(note) });
    h.first.wait(T, h.steered());
    await h.advance(MIN);
    const note = stoppedNote("Bash: gh run view 42; sleep 30", MIN);
    expect([h.requeued, notes]).toEqual([[note], [note]]);
  });

  it("notes only the steered message when another that runs in the same turn waits in the queue", async () => {
    const h = harness({ firstMs: MIN });
    const notes: string[] = [];
    h.turnStarted();
    h.toolStarted("poll");
    h.first.wait(T, { note: (note) => notes.push(note) });
    h.first.wait(T, h.steered());
    await h.advance(MIN);
    expect(h.requeued).toEqual([stoppedNote("Bash: gh run view 42; sleep 30", MIN)]);
    expect(notes).toEqual([]);
  });

  it("notes a read message and an unread one separately when both are queued", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("first");
    h.first.wait(T, h.steered());
    h.toolDone("first");
    h.toolStarted("second", "npm test");
    h.first.wait(T, h.steered());
    await h.advance(MIN);
    expect(h.stops).toHaveLength(1);
    expect(h.requeued).toEqual([readNote("Bash: npm test", MIN), stoppedNote("Bash: npm test", MIN)]);
  });

  it("stops the call when it reaches its minute with the message still unread", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("poll");
    await h.advance(10_000);
    h.first.wait(T, h.steered());
    await h.advance(MIN - 10_000 - 1);
    expect(h.stops).toEqual([]);
    await h.advance(1);
    expect(h.stops).toEqual([stoppedLine(MIN)]);
    expect(h.requeued).toHaveLength(1);
  });

  it("does not count words the engine was already writing when the message came", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.first.wait(T, h.steered());
    h.said("Checking CI again…");
    h.toolStarted("poll");
    await h.advance(MIN);
    expect(h.stops).toHaveLength(1);
  });

  it("stops a bot that read the message and went on into another long call without a word", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("first");
    h.first.wait(T, h.steered());
    await h.advance(5_000);
    h.toolDone("first");
    h.toolStarted("second");
    await h.advance(MIN);
    expect(h.stops).toHaveLength(1);
  });

  it("never stops a turn waiting on the person or a computer, and looks again once it is not", async () => {
    let waiting = true;
    const h = harness({ firstMs: MIN, waiting: () => waiting });
    h.turnStarted();
    h.toolStarted("ask");
    h.first.wait(T, h.steered());
    await h.advance(5 * MIN);
    expect(h.stops).toEqual([]);
    waiting = false;
    await h.advance(10_000);
    expect(h.stops).toHaveLength(1);
  });

  it("only stops for a message already in the queue: the queue runs it next", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("poll");
    await h.advance(2 * MIN);
    h.first.wait(T, {});
    await h.advance(0);
    expect(h.stops).toHaveLength(1);
    expect(h.requeued).toEqual([]);
  });

  it("stops once, queues every waiting message, and forgets a turn that ended", async () => {
    const h = harness({ firstMs: MIN });
    h.turnStarted();
    h.toolStarted("poll");
    h.first.wait(T, h.steered());
    h.first.wait(T, h.steered());
    await h.advance(2 * MIN);
    expect(h.stops).toHaveLength(1);
    expect(h.requeued).toEqual(["", stoppedNote("Bash: gh run view 42; sleep 30", MIN)]);
    h.first.wait(T, h.steered());
    await h.advance(2 * MIN);
    expect(h.stops).toHaveLength(1);

    h.turnCompleted();
    h.turnStarted();
    h.toolStarted("other");
    h.first.wait(T, h.steered());
    h.turnCompleted();
    await h.advance(5 * MIN);
    expect(h.stops).toHaveLength(1);
  });

  it("says how long the step ran in plain words", () => {
    expect(ranFor(45_000)).toBe("45 s");
    expect(ranFor(89_000)).toBe("89 s");
    expect(ranFor(9 * MIN + 20_000)).toBe("9 min");
  });
});
