import { describe, expect, it } from "vitest";

import { createWakeHealing, shouldReplace, WAKE_HEAL } from "./boat-wake-heal.ts";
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

  it("never counts a wait the provider was working on: resume in progress, not ready yet, or asleep with its resumes taken", () => {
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

  it("hands the computer to the recovery only when the rule says so, forgets it once replaced, and says nothing for one that never failed", async () => {
    let misses: MissRecord[] = [], outcome: { kind: "kept"; why: string } | { kind: "replaced" | "gone" | "answers" } = { kind: "kept", why: "a person or a turn is using it" };
    const forgot: string[] = [], asked: string[] = [];
    const healing = createWakeHealing({ now: () => 71 * MINUTE,
      lifecycle: { misses: () => misses, othersMissedAt: () => [], forget: (boxId) => { forgot.push(boxId); } },
      replace: async (owner, boxId, ctx) => { asked.push(`${owner} ${boxId} ${ctx.why}`); return outcome; } });
    expect(await healing.replaceIfStuck("bot", BOX)).toEqual({ next: false, why: "no wait has failed to wake it", quiet: true });
    misses = [stuck(0), stuck(30 * MINUTE)];
    expect(await healing.replaceIfStuck("bot", BOX)).toMatchObject({ next: false });
    expect(asked).toEqual([]);
    misses = [stuck(0), stuck(30 * MINUTE), stuck(70 * MINUTE)];
    expect(await healing.replaceIfStuck("bot", BOX)).toEqual({ next: false, why: "not replaced: a person or a turn is using it" });
    outcome = { kind: "replaced" };
    expect(await healing.replaceIfStuck("bot", BOX)).toMatchObject({ next: true, why: expect.stringMatching(/^set aside for a new computer: it stayed stuck stopping/) });
    expect(forgot).toEqual([BOX]);
    outcome = { kind: "answers" };
    expect(await healing.replaceIfStuck("bot", BOX)).toEqual({ next: true, why: "it is ready after all" });
    expect(forgot).toEqual([BOX]);
  });
});
