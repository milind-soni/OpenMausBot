// Every window is exercised from both sides, and every state is built through decideRoomPost, never by hand.
import { describe, expect, it } from "vitest";

import {
  decideRoomPost,
  emptyRoomPostBudget,
  lastHumanRoomMessageAt,
  type RoomPostBudget,
  type RoomPostRefusal,
} from "./room-post-budget.ts";

const T0 = 1_760_000_000_000;

const post = (
  budget: RoomPostBudget,
  botId: string,
  text: string,
  now: number,
  lastHumanAt?: number,
  scheduled?: boolean,
) => {
  const attempt = { botId, botName: botId, text, now, ...(scheduled ? { scheduled } : {}) };
  return decideRoomPost(budget, lastHumanAt === undefined ? attempt : { ...attempt, lastHumanAt });
};

const seed = (
  entries: Array<{ botId: string; text: string; now: number; lastHumanAt?: number; scheduled?: boolean }>,
): RoomPostBudget => {
  let budget = emptyRoomPostBudget();
  for (const entry of entries) {
    const decision = post(budget, entry.botId, entry.text, entry.now, entry.lastHumanAt, entry.scheduled);
    if (!decision.allowed) throw new Error(`seed post was refused: ${decision.refusal}`);
    budget = decision.budget;
  }
  return budget;
};

/** Three bots, one post each, with the person speaking once in the middle so the ceiling lets the third through. */
const RING_SPOKE_AT = T0 + 1_500;
const ringSetUp = (): RoomPostBudget =>
  seed([
    { botId: "a", text: "one", now: T0 },
    { botId: "b", text: "two", now: T0 + 1_000 },
    { botId: "c", text: "three", now: T0 + 2_000, lastHumanAt: RING_SPOKE_AT },
  ]);

/** Ten posts inside a minute, each answered, so only the sender window is left to stop the eleventh. */
const floodedByOneBot = (): RoomPostBudget =>
  seed(
    Array.from({ length: 10 }, (_, i) => ({
      botId: "a",
      text: `flood ${i}`,
      now: T0 + i * 100,
      lastHumanAt: T0 + i * 100 - 50,
    })),
  );

describe("decideRoomPost", () => {
  it("allows the first post into a quiet room and records it", () => {
    const decision = post(emptyRoomPostBudget(), "a", "hello", T0);
    expect(decision.allowed).toBe(true);
    expect(decision.budget.posts).toEqual([{ botId: "a", text: "hello", at: T0 }]);
  });

  it("refuses an identical repost inside the duplicate window and allows it after", () => {
    const budget = seed([{ botId: "a", text: "same", now: T0 }]);
    const soon = post(budget, "a", "same", T0 + 59_999);
    expect(soon.allowed).toBe(false);
    expect(soon.allowed === false && soon.refusal).toBe("duplicate");
    expect(soon.budget.posts).toHaveLength(1);

    const later = post(budget, "a", "same", T0 + 60_001);
    expect(later.allowed).toBe(true);
  });

  it("lets a different bot say the same words", () => {
    const budget = seed([{ botId: "a", text: "same", now: T0 }]);
    expect(post(budget, "b", "same", T0 + 10).allowed).toBe(true);
  });

  it("trips the breaker when a third bot closes the ring back onto the first", () => {
    const closing = post(ringSetUp(), "a", "four", T0 + 3_000, RING_SPOKE_AT);
    expect(closing.allowed).toBe(false);
    expect(closing.allowed === false && closing.refusal).toBe("ring");
    expect(closing.budget.trippedAt).toBe(T0 + 3_000);

    const afterwards = post(closing.budget, "d", "unrelated", T0 + 4_000, T0 + 3_900);
    expect(afterwards.allowed === false && afterwards.refusal).toBe("breaker");
    const cooled = post(closing.budget, "d", "unrelated", T0 + 3_000 + 5 * 60_000 + 1);
    expect(cooled.allowed).toBe(true);
  });

  it("does not call a two-bot back-and-forth a ring", () => {
    const budget = seed([
      { botId: "a", text: "one", now: T0 },
      { botId: "b", text: "two", now: T0 + 1_000 },
    ]);
    const third = post(budget, "a", "three", T0 + 2_000);
    expect(third.allowed).toBe(false);
    expect(third.allowed === false && third.refusal).toBe("escalate");

    const answered = post(budget, "a", "three", T0 + 2_000, T0 + 1_500);
    expect(answered.allowed).toBe(true);
  });

  it("lets a chain of scheduled reports through with nobody answering", () => {
    const budget = seed(["a", "b", "c", "d", "e"].map((botId, i) => ({ botId, text: `report ${i}`, now: T0 + i * 1_000, scheduled: true })));
    expect(budget.posts).toHaveLength(5);
  });

  it("lets a scheduled report into a room its bots have already filled", () => {
    const full = seed([
      { botId: "a", text: "one", now: T0 },
      { botId: "b", text: "two", now: T0 + 1_000 },
    ]);
    expect(post(full, "c", "three", T0 + 2_000).allowed).toBe(false);
    expect(post(full, "c", "three", T0 + 2_000, undefined, true).allowed).toBe(true);
  });

  it("gives bots their own two unanswered posts after scheduled reports, and no more", () => {
    const budget = seed([
      { botId: "a", text: "report one", now: T0, scheduled: true },
      { botId: "b", text: "report two", now: T0 + 1_000, scheduled: true },
      { botId: "c", text: "reply one", now: T0 + 2_000 },
      { botId: "d", text: "reply two", now: T0 + 3_000 },
    ]);
    const third = post(budget, "e", "reply three", T0 + 4_000);
    expect(third.allowed === false && third.refusal).toBe("escalate");
    expect(third.allowed === false && third.message).toContain("already taken 2 bot posts");
  });

  it("still stops scheduled posts that repeat, loop or flood", () => {
    const one = seed([{ botId: "a", text: "same", now: T0, scheduled: true }]);
    const repeated = post(one, "a", "same", T0 + 1_000, undefined, true);
    expect(repeated.allowed === false && repeated.refusal).toBe("duplicate");

    const ring = seed(["a", "b", "c"].map((botId, i) => ({ botId, text: `report ${i}`, now: T0 + i * 1_000, scheduled: true })));
    const looped = post(ring, "a", "report again", T0 + 3_000, undefined, true);
    expect(looped.allowed === false && looped.refusal).toBe("ring");
    const shut = post(looped.budget, "d", "late report", T0 + 4_000, undefined, true);
    expect(shut.allowed === false && shut.refusal).toBe("breaker");

    const flood = seed(Array.from({ length: 10 }, (_, i) => ({ botId: "a", text: `flood ${i}`, now: T0 + i * 100, scheduled: true })));
    const eleventh = post(flood, "a", "flood 10", T0 + 1_500, undefined, true);
    expect(eleventh.allowed === false && eleventh.refusal).toBe("sender-rate");
  });

  it("sends the room to the human on its third unanswered bot post", () => {
    const budget = seed([
      { botId: "a", text: "one", now: T0 },
      { botId: "b", text: "two", now: T0 + 1_000 },
    ]);
    const third = post(budget, "c", "three", T0 + 2_000);
    expect(third.allowed).toBe(false);
    expect(third.allowed === false && third.refusal).toBe("escalate");
    expect(third.allowed === false && third.message).toMatch(/ask the user/i);
    expect(third.allowed === false && third.message).toMatch(/write in the room themselves re-opens it/i);

    const later = post(budget, "c", "three", T0 + 5 * 60_000 + 1_001);
    expect(later.allowed).toBe(true);
  });

  it("re-arms the ceiling when the person writes in the room", () => {
    const budget = seed([
      { botId: "a", text: "one", now: T0 },
      { botId: "b", text: "two", now: T0 + 1_000 },
    ]);
    const answered = post(budget, "c", "three", T0 + 2_000, T0 + 1_500);
    expect(answered.allowed).toBe(true);

    const fourth = post(answered.budget, "d", "four", T0 + 2_500, T0 + 1_500);
    expect(fourth.allowed).toBe(true);
    const fifth = post(fourth.budget, "e", "five", T0 + 3_000, T0 + 1_500);
    expect(fifth.allowed === false && fifth.refusal).toBe("escalate");
  });

  it("caps one bot at ten posts a minute, and lets the cap lapse with the minute", () => {
    const flooded = floodedByOneBot();
    expect(flooded.posts).toHaveLength(10);
    const eleventh = post(flooded, "a", "one too many", T0 + 1_100, T0 + 1_050);
    expect(eleventh.allowed === false && eleventh.refusal).toBe("sender-rate");

    const afterTheMinute = post(flooded, "a", "one too many", T0 + 60_100, T0 + 60_050);
    expect(afterTheMinute.allowed).toBe(true);
  });

  it("reaches every one of its rules from an empty budget", () => {
    const refusals = new Set<RoomPostRefusal>();
    const record = (decision: ReturnType<typeof post>) => {
      if (!decision.allowed) refusals.add(decision.refusal);
      return decision;
    };

    record(post(seed([{ botId: "a", text: "same", now: T0 }]), "a", "same", T0 + 1));
    record(post(seed([
      { botId: "a", text: "one", now: T0 },
      { botId: "b", text: "two", now: T0 + 1 },
    ]), "c", "three", T0 + 2));
    record(post(floodedByOneBot(), "a", "one too many", T0 + 1_100, T0 + 1_050));
    const ring = record(post(ringSetUp(), "a", "four", T0 + 3_000, RING_SPOKE_AT));
    record(post(ring.budget, "d", "unrelated", T0 + 4_000, RING_SPOKE_AT));

    expect([...refusals].sort()).toEqual(["breaker", "duplicate", "escalate", "ring", "sender-rate"]);
  });

  it("tells the model to stop rather than to retry, whichever rule refuses", () => {
    const messages: string[] = [];
    const duplicate = post(seed([{ botId: "a", text: "same", now: T0 }]), "a", "same", T0 + 1);
    const ceiling = post(
      seed([
        { botId: "a", text: "one", now: T0 },
        { botId: "b", text: "two", now: T0 + 1 },
      ]),
      "c",
      "three",
      T0 + 2,
    );
    const ring = post(ringSetUp(), "a", "four", T0 + 3_000, RING_SPOKE_AT);
    const rate = post(floodedByOneBot(), "a", "one too many", T0 + 1_100, T0 + 1_050);
    for (const decision of [duplicate, ceiling, ring, rate]) {
      expect(decision.allowed).toBe(false);
      if (decision.allowed) continue;
      messages.push(decision.message);
      expect(decision.message, decision.refusal).toMatch(/do not (retry|post|call)/i);
    }
    expect(messages).toHaveLength(4);
    expect(rate.allowed === false && rate.message).toMatch(/do not retry this call/i);
  });

  it("forgets posts older than every window it consults", () => {
    const budget = seed([{ botId: "a", text: "ancient", now: T0 }]);
    const decision = post(budget, "a", "fresh", T0 + 5 * 60_000 + 1);
    expect(decision.allowed).toBe(true);
    expect(decision.budget.posts.map((entry) => entry.text)).toEqual(["fresh"]);
  });
});

describe("lastHumanRoomMessageAt", () => {
  const person = (at: number, via?: string) => ({ role: "user", kind: "text", at, ...(via ? { via } : {}) });
  const roomPost = (at: number) => ({ role: "bot", kind: "text", at, peerPost: {} });
  const roomStore = (tasks: Array<{ threadId: string; updatedAt: number; messages: object[] }>) => ({
    groupTasks: () => tasks.map(({ threadId, updatedAt }) => ({ threadId, updatedAt, createdAt: T0 - 60 * 60_000, title: "" })),
    messagesFor: (threadId: string) => tasks.find((task) => task.threadId === threadId)?.messages ?? [],
  });
  const room = { id: "room", threadId: "current" };

  it("counts a person's reply in a post's own thread, not only in the current one", () => {
    const store = roomStore([
      { threadId: "current", updatedAt: T0 - 60_000, messages: [person(T0 - 60_000)] },
      { threadId: "post", updatedAt: T0 - 1_000, messages: [roomPost(T0 - 2_000), person(T0 - 1_000)] },
    ]);
    expect(lastHumanRoomMessageAt(store as never, room, T0)).toBe(T0 - 1_000);
  });

  it("reads the current thread whatever its age, and skips lines stamped through the HTTP API", () => {
    const store = roomStore([
      { threadId: "current", updatedAt: T0 - 10 * 60_000, messages: [person(T0 - 10 * 60_000)] },
      { threadId: "api", updatedAt: T0 - 1_000, messages: [person(T0 - 1_000, "api")] },
    ]);
    expect(lastHumanRoomMessageAt(store as never, room, T0)).toBe(T0 - 10 * 60_000);
  });

  it("skips a scheduled run's prompt that opens its own room thread", () => {
    const store = roomStore([
      { threadId: "current", updatedAt: T0 - 60_000, messages: [person(T0 - 60_000)] },
      { threadId: "routine", updatedAt: T0 - 1_000, messages: [person(T0 - 1_000)] },
    ]);
    expect(lastHumanRoomMessageAt(store as never, room, T0)).toBe(T0 - 60_000);
  });
});
