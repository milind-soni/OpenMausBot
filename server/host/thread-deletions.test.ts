import { describe, expect, it } from "vitest";
import { createThreadDeletions } from "./thread-deletions.ts";
import { asksForThreadPages } from "../routes/thread-pages.ts";
import { createThreadPagesHost } from "./thread-pages-host.ts";

function harness(options: { unlisted?: (threadId: string) => boolean; remembered?: number } = {}) {
  const frames: unknown[] = [];
  let at = 100;
  const deletions = createThreadDeletions({ broadcast: (frame) => frames.push(frame), now: () => at++, ...options });
  return { frames, deletions };
}

describe("thread deletions", () => {
  it("tells of what one delete removed in one frame per bot, and remembers when each went", async () => {
    const { frames, deletions } = harness();
    deletions.noted({ threadId: "t1", botId: "b1" });
    deletions.noted({ threadId: "t2", botId: "b1" });
    deletions.noted({ threadId: "t3", botId: "b2" });
    expect(frames, "not before the delete has returned").toEqual([]);
    expect(deletions.deletedAt("b1", "t1"), "but remembered at once").toBe(100);
    await Promise.resolve();
    expect(frames).toEqual([{ kind: "thread.deleted", botId: "b1", threadIds: ["t1", "t2"] }, { kind: "thread.deleted", botId: "b2", threadIds: ["t3"] }]);
    expect(deletions.deletedAt("b1", "t2")).toBe(101);
    deletions.noted({ threadId: "t4", botId: "b1" });
    await Promise.resolve();
    expect(frames.at(-1)).toEqual({ kind: "thread.deleted", botId: "b1", threadIds: ["t4"] });
  });

  it("says nothing of a room's conversation or a deleted bot's: the change names no bot", async () => {
    const { frames, deletions } = harness();
    deletions.noted({ threadId: "room-thread" });
    await Promise.resolve();
    expect(frames).toEqual([]);
    expect(deletions.deletedAt("b1", "room-thread")).toBeUndefined();
  });

  it("says nothing of a conversation no list ever showed", async () => {
    const { frames, deletions } = harness({ unlisted: (threadId) => threadId === "prepared" });
    deletions.noted({ threadId: "prepared", botId: "b1" });
    await Promise.resolve();
    expect(frames).toEqual([]);
    expect(deletions.deletedAt("b1", "prepared")).toBeUndefined();
  });

  it("answers only for the bot the conversation was of, and unknown for one it never saw go", () => {
    const { deletions } = harness();
    deletions.noted({ threadId: "t1", botId: "b1" });
    expect(deletions.deletedAt("b2", "t1")).toBeUndefined();
    expect(deletions.deletedAt("b1", "never")).toBeUndefined();
  });

  it("keeps only the newest deletions", () => {
    const { deletions } = harness({ remembered: 2 });
    for (const threadId of ["t1", "t2", "t3"]) deletions.noted({ threadId, botId: "b1" });
    expect(["t1", "t2", "t3"].map((threadId) => deletions.deletedAt("b1", threadId) !== undefined)).toEqual([false, true, true]);
  });
});

describe("the paged-threads host", () => {
  const host = () => createThreadPagesHost({
    store: { bot: () => null, taskByThread: () => undefined }, broadcast: () => {}, wireBot: () => { throw new Error("unused"); }, visibleFor: () => { throw new Error("unused"); },
    unlisted: () => false, claimed: (threadId) => threadId === "claimed", awaitingAnswer: () => ["parked"], armedThreads: (botId) => (botId === "b1" ? ["armed"] : []),
  });

  it("gives the delete frame only to a stream that asked for paged threads, and every other frame to all", () => {
    const pages = host();
    const paging = {}, plain = {};
    pages.opened(paging, new URL("http://x/api/events?threads=page"));
    pages.opened(plain, new URL("http://x/api/events?frames=thread"));
    expect([pages.takes(paging, "thread.deleted"), pages.takes(plain, "thread.deleted")]).toEqual([true, false]);
    expect([pages.takes(paging, "bot"), pages.takes(plain, "bot"), pages.takes(plain, "bot.deleted")]).toEqual([true, true, true]);
    expect(asksForThreadPages(new URL("http://x/api/bots?threads=all"))).toBe(false);
  });

  it("builds the guards of one bot from what the server knows", () => {
    const guards = host().guardsFor("b1");
    expect([guards.running!.has("claimed"), guards.running!.has("other")]).toEqual([true, false]);
    expect([guards.waiting!.has("parked"), guards.waiting!.has("other")]).toEqual([true, false]);
    expect([guards.armed!.has("armed"), host().guardsFor("b2").armed!.has("armed")]).toEqual([true, false]);
  });
});
