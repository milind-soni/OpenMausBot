import { describe, expect, it, vi } from "vitest";
import { createCallStanding, createComputerCallGate, createControlAnswer, fromEarlierTurn, runningCallAsked, takesAsked } from "./computer-call-gate.ts";
import type { AutoVmClaimSlot } from "../auto-vm-claims.ts";
import { botsWorking } from "../bots-working.ts";
import { Store } from "../store.ts";
import { askToUseYourComputer, cancelYourComputerAsks, resolveYourComputerAsk, YOUR_COMPUTER_WAITING } from "../your-computer-consent.ts";

it.each([5_000, 5_001, 8_000, 45_000, 45_001])("checks concurrent startup at %i ms", async (duration) => {
  vi.useFakeTimers();
  try {
    const owner = { threadId: "t", generation: "g", botId: "b" };
    const start = Date.now();
    const slot: AutoVmClaimSlot = {
      owner, lazy: true,
      claim: async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(duration);
        slot.localVmStartup = { start, end: Date.now() };
      },
    };
    const gate = createComputerCallGate({
      autoVmClaims: new Map([["t", slot]]),
      sharedVm: { snapshot: () => ({ held: false, helpReason: null }), takeSequence: () => 0 },
      computerGateAnswers: {
        waitForClaim: async (claim: Promise<void>) => { await claim; return false; },
        personCame: () => false,
        waited: () => "expired",
      },
      turnComputerResources: new Map(),
      internalCapabilityIsActive: () => true,
      COMPUTER_CALL_WAIT_MS: 45_000, COMPUTER_CALL_ACT_WITHIN_MS: 5_000,
      COMPUTER_CALL_POLL_MS: 250, COMPUTER_WAIT_MAX_MS: 60_000,
    } as unknown as Parameters<typeof createComputerCallGate>[0]);
    const [first, second] = await Promise.all([gate(owner), gate(owner)]);
    expect(first.held).toBe(duration > 45_000);
    expect(first.takeSequence).toBe(duration > 45_000 ? undefined : 0);
    expect(first.startupMs).toBe(duration > 45_000 ? undefined : duration);
    expect(second.held).toBe(duration > 5_000);
    expect(second.startupMs).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])("says how often people took a computer, and for which turn it answers, only when asked: %s", async (countTakes) => {
  const owner = { threadId: "t", generation: "g", botId: "b", turnStartedAt: 12 };
  const gate = createComputerCallGate({
    autoVmClaims: new Map(), turnComputerResources: new Map(),
    sharedVm: { snapshot: () => ({ held: false, helpReason: null }), takeSequence: () => 7 },
    computerGateAnswers: { personCame: () => false },
    internalCapabilityIsActive: () => true,
    COMPUTER_CALL_WAIT_MS: 45_000, COMPUTER_CALL_ACT_WITHIN_MS: 5_000,
    COMPUTER_CALL_POLL_MS: 250, COMPUTER_WAIT_MAX_MS: 60_000,
  } as unknown as Parameters<typeof createComputerCallGate>[0]);
  expect(await gate(owner, undefined, undefined, undefined, countTakes)).toEqual({ held: false, helpOpen: false, ...(countTakes ? { takeSequence: 7, turn: 12 } : {}) });
});

it.each([
  ["", [undefined, false]],
  ["takes=", [undefined, true]],
  ["takes=0", [0, true]],
  ["takes=12", [12, true]],
  ["takes=-1", [undefined, true]],
  ["takes=1.5", [undefined, true]],
  ["takes=9007199254740993", [undefined, true]],
])("reads what a check asks about takes from %j", (query, asked) => {
  expect(takesAsked(new URLSearchParams(query))).toEqual(asked);
});

it.each([
  ["99", 100, true],
  ["100", 100, true],
  ["101", 100, false],
  [null, 100, false],
  ["soon", 100, false],
  ["99", undefined, false],
])("knows a call of an earlier turn by when it was sent: at %j in a turn begun at %s", (arrived, turnStartedAt, earlier) => {
  expect(fromEarlierTurn(arrived, { turnStartedAt })).toBe(earlier);
});

it.each([
  ["running=12&takes=3", { arrived: "12", since: 3 }],
  ["running=12", { arrived: "12", since: undefined }],
  ["takes=3&arrived=12", null],
])("tells the question about a call under way from a check: %s", (query, asked) => {
  expect(runningCallAsked(new URLSearchParams(query))).toEqual(asked);
});

it.each([
  ["on", { arrived: "101", since: 3 }, {}],
  ["on", { arrived: "101", since: undefined }, { lastTake: 4 }],
  ["person", { arrived: "101", since: 3 }, { lastTake: 4 }],
  ["person", { arrived: "101", since: undefined }, { held: true }],
  ["ended", { arrived: "100", since: 3 }, {}],
  ["ended", { arrived: "101", since: 3 }, { active: false, held: true }],
] as const)("says how a call under way stands: %s for %j with %j", (standing, call, now) => {
  const { held = false, lastTake = 3, active = true } = now as { held?: boolean; lastTake?: number; active?: boolean };
  const ask = createCallStanding({
    sharedVm: { snapshot: () => ({ held }), lastTake: () => lastTake },
    computerGateAnswers: { personCame: (_owner: unknown, person: { held(): boolean; lastTake(): number }, since: number) => person.held() || person.lastTake() > since },
    internalCapabilityIsActive: () => active,
  } as unknown as Parameters<typeof createCallStanding>[0]);
  expect(ask({ threadId: "t", generation: "g", botId: "b", turnStartedAt: 100 }, call)).toBe(standing);
});

it("only looks when asked about a call under way, and counts a call that wants to act once", async () => {
  const gate = vi.fn(async () => ({ held: false, helpOpen: false }));
  const counted = vi.fn();
  const answer = createControlAnswer({ gate, standing: () => "on", counted });
  const turn = { turnStartedAt: 100 };
  expect(await answer(turn, new URLSearchParams("botId=b&running=101&takes=3"))).toEqual({ standing: "on" });
  expect(await answer(turn, new URLSearchParams("takes=&arrived=99"))).toMatchObject({ held: true });
  expect([gate, counted].map((called) => called.mock.calls.length)).toEqual([0, 0]);
  await answer(turn, new URLSearchParams("takes=&arrived=101"));
  await answer(turn, new URLSearchParams("takes=3&arrived=101"));
  expect(counted.mock.calls).toEqual([[turn, false], [turn, true]]);
  expect(gate.mock.calls.map((asked: unknown[]) => asked.slice(3))).toEqual([[undefined, true], [3, true]]);
});

describe.each(["conversation", "room"] as const)("a call in a %s that asks to use the person's computer", (where) => {
  function turn() {
    const store = new Store(() => ({ instanceId: "claude", model: "m" }));
    const bot = store.createBot({ name: "Scout" });
    const threadId = where === "room" ? store.createGroup("Launch", [bot.id]).threadId : bot.threadId;
    if (where === "room") store.setActivity(bot.id, "working", threadId);
    else store.setTaskActivity(bot.id, threadId, "working");
    const owner = { threadId, generation: "g", botId: bot.id };
    const slot: AutoVmClaimSlot = { owner, lazy: true, claim: () => askToUseYourComputer({ store }, bot, owner) };
    const gate = createComputerCallGate({
      autoVmClaims: new Map([[threadId, slot]]),
      sharedVm: { snapshot: () => ({ held: false, helpReason: null }), takeSequence: () => 0, lastTake: () => 0 },
      computerGateAnswers: {
        waitForClaim: (claim: Promise<void>, until: number, _owner: unknown, _person: unknown, _since: number, signal?: AbortSignal) => new Promise<boolean>((resolve) => {
          const done = () => resolve(false);
          claim.then(done, done);
          setTimeout(done, until - Date.now());
          signal?.addEventListener("abort", done, { once: true });
        }),
        personCame: () => false, contention: () => undefined, waited: () => "expired",
        held: (blockedReason: string, helpOpen: boolean) => ({ held: true, helpOpen, blockedReason }),
      },
      turnComputerResources: new Map(),
      internalCapabilityIsActive: () => true,
      COMPUTER_CALL_WAIT_MS: 45_000, COMPUTER_CALL_ACT_WITHIN_MS: 5_000,
      COMPUTER_CALL_POLL_MS: 250, COMPUTER_WAIT_MAX_MS: 60_000,
    } as unknown as Parameters<typeof createComputerCallGate>[0]);
    const cards = () => store.messagesFor(threadId).filter((message) => message.card?.requestId);
    return { call: (signal?: AbortSignal) => gate(owner, signal), cards, threadId,
      answer: (behavior: string) => resolveYourComputerAsk(cards().at(-1)!.card!.requestId!, behavior),
      state: () => [(store.taskByThread(bot.id, threadId) ?? store.roomActivities.of(bot.id, threadId)).activity, botsWorking(store)] };
  }
  const WAITS = ["waiting-on-you", false], WORKS = ["working", true];

  it("waits on them only while a call does, and again when a later call waits on the same card", async () => {
    vi.useFakeTimers();
    try {
      const at = turn();
      const first = at.call();
      expect(at.state()).toEqual(WAITS);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await first).toMatchObject({ held: true, blockedReason: YOUR_COMPUTER_WAITING });
      expect(at.cards()[0]!.card!.answered).toBeUndefined();
      expect(at.state()).toEqual(WORKS);

      const gone = new AbortController();
      const [second, third] = [at.call(gone.signal), at.call()];
      expect(at.state()).toEqual(WAITS);
      gone.abort();
      await second;
      expect(at.state(), "the other call still waits").toEqual(WAITS);
      at.answer("allow");
      expect(at.state()).toEqual(WORKS);
      expect(await third).toMatchObject({ held: false });
      expect(at.state()).toEqual(WORKS);
      expect(at.cards()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["answered", "closed"])("a card %s after its call returned leaves the turn working", async (end) => {
    vi.useFakeTimers();
    try {
      const at = turn();
      const call = at.call();
      await vi.advanceTimersByTimeAsync(45_000);
      await call;
      if (end === "answered") at.answer("deny");
      else cancelYourComputerAsks(at.threadId, "g");
      expect(at.cards()[0]!.card!.answered).toBe("deny");
      expect(at.state()).toEqual(WORKS);
    } finally {
      vi.useRealTimers();
    }
  });
});
