import { describe, expect, it } from "vitest";

import { createWakeHealing, movedOn, shouldReplace, WAKE_HEAL, WAKE_REPLACEMENTS, wakeReplaceLimited, type WakeHealingDeps } from "./boat-wake-heal.ts";
import type { MissRecord } from "./host/cloud-computer-lifecycle.ts";

const MINUTE = 60_000;
const BOX = "bx_23456789";
const stuck = (at: number, over: Partial<MissRecord> = {}): MissRecord => ({ at, reason: "still_stopping", retry: "later", newComputerHelps: false, state: "archiving", ...over });
const failed = (at: number, reason: MissRecord["reason"], newComputerHelps = false, retry: MissRecord["retry"] = "later"): MissRecord => ({ at, reason, retry, newComputerHelps, state: "archived" });

describe("when a computer that keeps not waking is replaced", () => {
  it(`after ${WAKE_HEAL.misses} waits in a row that found it stuck stopping, spread over at least ${WAKE_HEAL.spanMs / MINUTE} minutes`, () => {
    expect(shouldReplace([stuck(0), stuck(30 * MINUTE)], [], 31 * MINUTE)).toMatchObject({ replace: false, why: expect.stringContaining("2 of the 3") });
    // Three within the hour (one routine occurrence's tries and the next): not yet.
    expect(shouldReplace([stuck(0), stuck(20 * MINUTE), stuck(40 * MINUTE)], [], 41 * MINUTE)).toMatchObject({ replace: false, why: expect.stringContaining("over 40 of the 60 minutes") });
    expect(shouldReplace([stuck(0), stuck(20 * MINUTE), stuck(40 * MINUTE), stuck(60 * MINUTE)], [], 61 * MINUTE))
      .toEqual({ replace: true, why: "it stayed stuck stopping 4 times in a row over 60 minutes" });
  });

  it("never counts a wait that did not find it stopping to its end: waking, not ready yet, or asleep with its resumes taken", () => {
    for (const working of ["waking", "not_ready_yet", "still_asleep"] as const) {
      expect(shouldReplace([failed(0, working), failed(40 * MINUTE, working), failed(90 * MINUTE, working)], [], 91 * MINUTE), working).toMatchObject({ replace: false });
      // And such a wait breaks a run of stuck ones.
      expect(shouldReplace([stuck(0), stuck(30 * MINUTE), failed(40 * MINUTE, working), stuck(90 * MINUTE)], [], 91 * MINUTE)).toMatchObject({ replace: false, why: expect.stringContaining("1 of the 3") });
    }
  });

  it("counts a wait in which the provider accepted the take-back and the computer still stayed archiving: accepting and ignoring is stuck too", () => {
    const since = { stateSince: -5 * MINUTE };
    expect(shouldReplace([stuck(0, { ...since, resumed: true }), stuck(30 * MINUTE, { ...since, resumed: true }), stuck(70 * MINUTE, { ...since, resumed: true })], [], 71 * MINUTE))
      .toMatchObject({ replace: true });
  });

  it("breaks a run where the relay says a resume was accepted between two waits: something else woke it meanwhile", () => {
    expect(shouldReplace([stuck(0), stuck(30 * MINUTE, { resumedBetween: true }), stuck(70 * MINUTE)], [], 71 * MINUTE))
      .toMatchObject({ replace: false, why: expect.stringContaining("2 of the 3") });
  });

  it("counts a run only while the relay says the computer never left the same stop", () => {
    const since = (at: number) => ({ stateSince: at });
    expect(shouldReplace([stuck(0, since(-5 * MINUTE)), stuck(30 * MINUTE, since(-5 * MINUTE)), stuck(70 * MINUTE, since(-5 * MINUTE))], [], 71 * MINUTE)).toMatchObject({ replace: true });
    // It moved (a new stop began) between the second and the third: a run of one.
    expect(shouldReplace([stuck(0, since(-5 * MINUTE)), stuck(30 * MINUTE, since(-5 * MINUTE)), stuck(70 * MINUTE, since(60 * MINUTE))], [], 71 * MINUTE))
      .toMatchObject({ replace: false, why: expect.stringContaining("1 of the 3") });
  });

  it("at once on the relay's typed reasons where a new computer helps, never on the same reason where it does not", () => {
    expect(shouldReplace([failed(0, "cannot_wake", true, "never")], [], MINUTE)).toMatchObject({ replace: true });
    expect(shouldReplace([failed(0, "snapshot_expired", true, "never")], [], MINUTE)).toMatchObject({ replace: true });
    expect(shouldReplace([stuck(0), stuck(40 * MINUTE), failed(70 * MINUTE, "cannot_wake", false, "never")], [], 71 * MINUTE)).toMatchObject({ replace: false });
  });

  it.each(["plan_hours", "plan_computers", "too_many_starts", "service_busy", "usage_unknown", "provider_unavailable", "subscription_inactive", "unauthorized", "not_allowed", "gone", "broken", "state_unread"] as const)(
    "never after a last wait that failed for %s, however long it was stuck before", (reason) => {
      expect(shouldReplace([stuck(0), stuck(30 * MINUTE), stuck(70 * MINUTE), failed(71 * MINUTE, reason)], [], 72 * MINUTE)).toMatchObject({ replace: false });
    });

  it("never while the relay holds replacements, whatever the reason, nor while another of this Cloud's computers also did not wake lately", () => {
    expect(shouldReplace([stuck(0), stuck(30 * MINUTE), stuck(70 * MINUTE, { hold: true })], [], 71 * MINUTE)).toEqual({ replace: false, why: "the Cloud's relay holds automatic replacements now" });
    expect(shouldReplace([{ ...failed(0, "cannot_wake", false, "never"), hold: true }], [], MINUTE)).toMatchObject({ replace: false });
    const misses = [stuck(0), stuck(30 * MINUTE), stuck(70 * MINUTE)];
    expect(shouldReplace(misses, [60 * MINUTE], 71 * MINUTE)).toMatchObject({ replace: false, why: expect.stringContaining("another of this Cloud's computers") });
    expect(shouldReplace(misses, [5 * MINUTE], 71 * MINUTE)).toMatchObject({ replace: true });
  });
});

describe("handing a computer that keeps not waking to the recovery", () => {
  const THREE = [stuck(0), stuck(30 * MINUTE), stuck(70 * MINUTE)];
  type Outcome = Awaited<ReturnType<WakeHealingDeps["replace"]>>;
  function handing(over: Partial<WakeHealingDeps> = {}) {
    const world = { misses: [] as MissRecord[], outcome: { kind: "kept", why: "a person or a turn is using it" } as Outcome, forgot: [] as string[], up: [] as string[],
      asked: [] as Array<{ owner: string; boxId: string } & Parameters<WakeHealingDeps["replace"]>[2]> };
    const healing = createWakeHealing({ now: () => 71 * MINUTE, lane: (_owner, work) => work(),
      lifecycle: { misses: () => world.misses, othersMissedAt: () => [], up: (boxId) => { world.up.push(boxId); world.misses = []; }, forget: (boxId) => { world.forgot.push(boxId); world.misses = []; } },
      replace: async (owner, boxId, ctx) => { world.asked.push({ owner, boxId, ...ctx }); return world.outcome; }, ...over });
    return { world, healing };
  }

  it("happens only when the rule says so, with the asker and the wait it was decided on, and says nothing for one that never failed", async () => {
    const { world, healing } = handing();
    expect(await healing.replaceIfStuck("bot", BOX)).toEqual({ next: false, why: "no wait has failed to wake it", quiet: true });
    world.misses = THREE.slice(0, 2);
    expect(await healing.replaceIfStuck("bot", BOX)).toMatchObject({ next: false, why: expect.stringContaining("2 of the 3") });
    expect(world.asked).toEqual([]);
    world.misses = THREE;
    const turn = { threadId: "chat", generation: "g1" }, { signal } = new AbortController();
    expect(await healing.replaceIfStuck("bot", BOX, { turn, signal })).toEqual({ next: false, why: "not replaced: a person or a turn is using it" });
    expect(world.asked).toEqual([{ owner: "bot", boxId: BOX, why: "it stayed stuck stopping 3 times in a row over 70 minutes", last: THREE[2], turn, signal }]);
    expect([world.forgot, world.up]).toEqual([[], []]);
  });

  it("forgets one that was replaced or is gone, and only the failed waits of one that is ready after all", async () => {
    const { world, healing } = handing();
    for (const [kind, why] of [["replaced", expect.stringMatching(/^set aside for a new computer: it stayed stuck stopping/)], ["gone", "it is gone"], ["answers", "it is ready after all"]] as const) {
      world.misses = THREE;
      world.outcome = { kind };
      expect(await healing.replaceIfStuck("bot", BOX)).toEqual({ next: true, why });
    }
    expect([world.forgot, world.up]).toEqual([[BOX, BOX], [BOX]]);
  });

  it("is decided again once it is this computer's turn: what another ask replaced meanwhile, or a wait since found passing, is not replaced", async () => {
    let before: Promise<unknown> = Promise.resolve();
    const { world, healing } = handing({ lane: (_owner, work) => { const mine = before.then(work); before = mine.catch(() => undefined); return mine; } });
    world.misses = THREE;
    world.outcome = { kind: "replaced" };
    const [first, second] = await Promise.all([healing.replaceIfStuck("bot", BOX), healing.replaceIfStuck("bot", BOX)]);
    expect(first).toMatchObject({ next: true, why: expect.stringContaining("set aside for a new computer") });
    expect(second).toEqual({ next: true, why: "it woke or was replaced meanwhile" });
    expect(world.asked).toHaveLength(1);

    world.misses = THREE;
    let go!: () => void;
    before = new Promise<void>((resolve) => { go = resolve; });
    const late = healing.replaceIfStuck("bot", BOX);
    world.misses = [...THREE, failed(71 * MINUTE, "plan_hours")];
    go();
    expect(await late).toEqual({ next: false, why: "not replaced: its last wait did not find it stuck stopping (plan_hours)" });
    expect(world.asked).toHaveLength(1);
  });
});

describe("the last look at a computer that keeps not waking", () => {
  const iso = (at: number) => new Date(at).toISOString();
  const LAST = { at: 70 * MINUTE, stateSince: 5 * MINUTE };
  const asleep = (over: Record<string, unknown> = {}) => ({ id: BOX, state: "archiving", stateSince: iso(LAST.stateSince), resumedAt: iso(69 * MINUTE), ...over });

  it("lets it be replaced while it is as its last wait left it, also where the relay does not say since when", () => {
    expect(movedOn(asleep(), BOX, LAST)).toBeNull();
    expect(movedOn(asleep({ state: "archived" }), BOX, LAST)).toBeNull();
    expect(movedOn({ id: BOX, state: "archiving" }, BOX, LAST)).toBeNull();
    expect(movedOn(asleep(), BOX, { at: LAST.at })).toBeNull();
    expect(movedOn(asleep(), BOX)).toBeNull();
  });

  it("leaves one whose state it cannot read, or that the relay holds or the provider reports neither asleep nor ready", () => {
    for (const unread of [null, undefined, "", {}, { id: BOX }, asleep({ state: null }), asleep({ id: "bx_other" })]) {
      expect(movedOn(unread, BOX, LAST), JSON.stringify(unread)).toEqual({ kind: "kept", why: "its state could not be read" });
    }
    expect(movedOn(asleep({ replace: "hold" }), BOX, LAST)).toEqual({ kind: "kept", why: "the Cloud's relay holds automatic replacements now" });
    expect(movedOn(asleep({ state: "error" }), BOX, LAST)).toEqual({ kind: "kept", why: "the provider now reports it error" });
  });

  it("leaves one that was woken, or began another stop, since its last wait, and goes on with one that is ready", () => {
    const moved = { kind: "kept", why: "something woke it, or it left its stop, since its last wait" };
    expect(movedOn(asleep({ resumedAt: iso(LAST.at + 1) }), BOX, LAST)).toEqual(moved);
    expect(movedOn(asleep({ stateSince: iso(71 * MINUTE) }), BOX, LAST)).toEqual(moved);
    expect(movedOn(asleep({ state: "ready" }), BOX, LAST)).toEqual({ kind: "answers" });
  });
});

it("tries a computer the provider would not stop or rename again half an hour after that refusal, not after the try began", () => {
  const refused = { owner: "bot", boxId: BOX, at: 0, wake: true as const, unchanged: true as const, refusedAt: 10 * MINUTE };
  const retry = WAKE_REPLACEMENTS.unchangedRetryMs;
  expect(wakeReplaceLimited([refused], "bot", BOX, retry + 5 * MINUTE)).toBe("the provider would not stop or rename it 25 minutes ago; tried again after 30");
  expect(wakeReplaceLimited([refused], "bot", BOX, retry + 10 * MINUTE)).toBeNull();
});
