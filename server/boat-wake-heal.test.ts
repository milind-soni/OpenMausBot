import { describe, expect, it } from "vitest";

import { createWakeHealing, shouldReplace, WAKE_HEAL } from "./boat-wake-heal.ts";
import type { MissRecord } from "./host/cloud-computer-lifecycle.ts";

const MINUTE = 60_000;
const BOX = "bx_23456789";
const down = (at: number, reason: MissRecord["reason"] = "still_stopping"): MissRecord => ({ at, reason, retry: "later", newComputerHelps: false, state: "archiving" });
const failed = (at: number, reason: MissRecord["reason"], newComputerHelps = false, retry: MissRecord["retry"] = "later"): MissRecord => ({ at, reason, retry, newComputerHelps, state: "archived" });

describe("when a computer that keeps not waking is replaced", () => {
  it(`after ${WAKE_HEAL.misses} waits in a row that found it still down, spread over at least ${WAKE_HEAL.spanMs / MINUTE} minutes`, () => {
    expect(shouldReplace([down(0), down(5 * MINUTE)], [], 6 * MINUTE)).toMatchObject({ replace: false, why: expect.stringContaining("2 of the 3") });
    // A routine's own tries (5, 12 and 20 minutes after its time) are not enough on their own.
    expect(shouldReplace([down(0), down(5 * MINUTE), down(12 * MINUTE)], [], 13 * MINUTE)).toMatchObject({ replace: false, why: expect.stringContaining("over 12 of the 30 minutes") });
    expect(shouldReplace([down(0), down(5 * MINUTE), down(12 * MINUTE), down(60 * MINUTE, "still_asleep")], [], 61 * MINUTE))
      .toEqual({ replace: true, why: "it stayed down (still_asleep) 4 times in a row over 60 minutes" });
  });

  it("at once when the computer as it is never wakes and a new one would, never for the same reason when a new one would not", () => {
    expect(shouldReplace([failed(0, "cannot_wake", true, "never")], [], MINUTE)).toMatchObject({ replace: true });
    expect(shouldReplace([failed(0, "snapshot_expired", true, "never")], [], MINUTE)).toMatchObject({ replace: true });
    // Held by the relay on a refusal that may be the provider's own trouble: no.
    expect(shouldReplace([down(0), down(40 * MINUTE), failed(41 * MINUTE, "cannot_wake", false, "never")], [], 42 * MINUTE)).toMatchObject({ replace: false });
  });

  it.each(["plan_hours", "plan_computers", "too_many_starts", "service_busy", "usage_unknown", "provider_unavailable", "subscription_inactive", "unauthorized", "not_allowed", "gone", "broken", "state_unread"] as const)(
    "never after a last wait that failed for %s, however long it stayed down before", (reason) => {
      expect(shouldReplace([down(0), down(20 * MINUTE), down(40 * MINUTE), failed(41 * MINUTE, reason)], [], 42 * MINUTE)).toMatchObject({ replace: false });
    });

  it("counts only the waits since the last one that failed for another reason", () => {
    expect(shouldReplace([down(0), down(20 * MINUTE), failed(30 * MINUTE, "provider_unavailable"), down(40 * MINUTE), down(80 * MINUTE)], [], 81 * MINUTE))
      .toMatchObject({ replace: false, why: expect.stringContaining("2 of the 3") });
  });

  it("never while another of this Cloud's computers also did not wake lately: that is the provider's trouble", () => {
    const misses = [down(0), down(20 * MINUTE), down(40 * MINUTE)];
    expect(shouldReplace(misses, [35 * MINUTE], 41 * MINUTE)).toMatchObject({ replace: false, why: expect.stringContaining("another of this Cloud's computers") });
    expect(shouldReplace(misses, [5 * MINUTE], 41 * MINUTE)).toMatchObject({ replace: true });
  });

  it("hands the computer to the recovery only when the rule says so, forgets it once replaced, and says nothing for one that never failed", async () => {
    let misses: MissRecord[] = [], outcome: { kind: "kept"; why: string } | { kind: "replaced" | "gone" | "answers" } = { kind: "kept", why: "a person or a turn is using it" };
    const forgot: string[] = [], asked: string[] = [];
    const healing = createWakeHealing({ now: () => 41 * MINUTE,
      lifecycle: { misses: () => misses, othersMissedAt: () => [], forget: (boxId) => { forgot.push(boxId); } },
      replace: async (owner, boxId, ctx) => { asked.push(`${owner} ${boxId} ${ctx.why}`); return outcome; } });
    expect(await healing.replaceIfStuck("bot", BOX)).toEqual({ next: false, why: "no wait has failed to wake it", quiet: true });
    misses = [down(0), down(20 * MINUTE)];
    expect(await healing.replaceIfStuck("bot", BOX)).toMatchObject({ next: false });
    expect(asked).toEqual([]);
    misses = [down(0), down(20 * MINUTE), down(40 * MINUTE)];
    expect(await healing.replaceIfStuck("bot", BOX)).toEqual({ next: false, why: "not replaced: a person or a turn is using it" });
    outcome = { kind: "replaced" };
    expect(await healing.replaceIfStuck("bot", BOX)).toMatchObject({ next: true, why: expect.stringMatching(/^set aside for a new computer: it stayed down/) });
    expect(forgot).toEqual([BOX]);
    outcome = { kind: "answers" };
    expect(await healing.replaceIfStuck("bot", BOX)).toEqual({ next: true, why: "it is ready after all" });
    expect(forgot).toEqual([BOX]);
  });
});
