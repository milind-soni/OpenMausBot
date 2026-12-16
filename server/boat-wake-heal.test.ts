import { describe, expect, it } from "vitest";

import type { WakeTimeoutOutcome } from "./boat-recovery.ts";
import { classifyWakeMiss, createWakeHeal, createWakeHealing, WAKE_HEAL } from "./boat-wake-heal.ts";
import type { WakeMiss } from "./boat-wake.ts";

const MINUTE = 60_000;
const BOX = "bx_23456789", OTHER = "bx_3456789a";
const asleep = (over: Partial<WakeMiss> = {}): WakeMiss => ({ boxId: BOX, began: 0, at: 0, state: "archiving", stateMs: 150_000, resumes: 1, takeBack: true, resume: { status: 409, code: "resume_in_progress" }, ...over });

describe("which waits that did not wake a new computer would fix", () => {
  it("counts a computer that stayed asleep, with or without a resume", () => {
    expect(classifyWakeMiss(asleep()).kind).toBe("asleep");
    expect(classifyWakeMiss(asleep({ state: "archived", resumes: 60, takeBack: undefined, resume: { status: 202 } })).kind).toBe("asleep");
    expect(classifyWakeMiss(asleep({ resumes: 0, takeBack: undefined, resume: undefined })).kind).toBe("asleep");
  });

  it("replaces at once a computer the relay says cannot wake as it is", () => {
    expect(classifyWakeMiss(asleep({ state: "archived", resume: { status: 409, code: "resume_failed", cannotWake: true } })).kind).toBe("cannot");
  });

  it.each([
    ["the plan's hours used up", asleep({ state: "archived", error: { status: 429, code: "limit_reached", reason: "hours_used", message: "used up" } })],
    ["the starts made too often", asleep({ state: "archived", error: { status: 429, code: "limit_reached", reason: "too_many_starts", message: "too often" } })],
    ["the account's computers busy", asleep({ state: "archived", error: { status: 429, code: "rate_limited", message: "busy" } })],
    ["a subscription that ended", asleep({ state: "archived", error: { status: 402, code: "subscription_inactive", message: "ended" } })],
    ["a key refused", asleep({ state: "archived", error: { status: 401, message: "refused" } })],
    ["an action not allowed", asleep({ state: "archived", error: { status: 403, message: "refused" } })],
    ["the relay unreachable", asleep({ state: "archived", error: { status: 502, code: "upstream_unavailable", message: "unreachable" } })],
    ["no answer at all", asleep({ state: "archived", error: { message: "fetch failed" } })],
    ["the computer gone", asleep({ state: "archived", error: { status: 404, code: "not_found", message: "gone" } })],
    ["a state that could not be read", asleep({ state: null })],
    ["a computer the provider reports broken", asleep({ state: "error" })],
    ["a computer still being made", asleep({ state: "provisioning" })],
    ["a resume answered by a limit", asleep({ state: "archived", resume: { status: 429, code: "limit_reached", reason: "too_many_starts" } })],
    ["a resume the provider failed", asleep({ state: "archived", resume: { status: 503, code: "upstream_error" } })],
    ["a computer not found when it was to be woken", null],
  ])("never replaces for %s", (_name, miss) => {
    expect(classifyWakeMiss(miss).kind).toBe("outside");
  });
});

describe("when a computer that does not wake is replaced", () => {
  const clock = () => { let at = 0; return { now: () => at, move: (ms: number) => { at += ms; } }; };

  it(`after ${WAKE_HEAL.misses} waits in a row that found it asleep, spread over at least ${WAKE_HEAL.spanMs / MINUTE} minutes`, () => {
    const time = clock(), heal = createWakeHeal({ now: time.now });
    expect(heal.missed("bot", BOX, asleep())).toMatchObject({ replace: false, outside: false });
    time.move(5 * MINUTE);
    expect(heal.missed("bot", BOX, asleep())).toMatchObject({ replace: false });
    time.move(5 * MINUTE);
    // Three, but within ten minutes: a routine's own tries, not yet a computer that stays asleep.
    expect(heal.missed("bot", BOX, asleep())).toMatchObject({ replace: false, why: expect.stringContaining("3 in a row, but over 10 of the 30 minutes") });
    time.move(20 * MINUTE);
    expect(heal.missed("bot", BOX, asleep())).toMatchObject({ replace: true, why: expect.stringContaining("4 times in a row over 30 minutes") });
  });

  it("starts the count again once it wakes, or after a failure a new computer would not fix", () => {
    const time = clock(), heal = createWakeHeal({ now: time.now });
    heal.missed("bot", BOX, asleep());
    time.move(20 * MINUTE);
    heal.missed("bot", BOX, asleep());
    heal.woke(BOX);
    time.move(20 * MINUTE);
    expect(heal.missed("bot", BOX, asleep())).toMatchObject({ replace: false, why: expect.stringContaining("1 of the 3 in a row") });
    time.move(20 * MINUTE);
    expect(heal.missed("bot", BOX, asleep({ error: { status: 502, message: "unreachable" } }))).toMatchObject({ replace: false, outside: true });
    time.move(20 * MINUTE);
    expect(heal.missed("bot", BOX, asleep())).toMatchObject({ replace: false, why: expect.stringContaining("1 of the 3 in a row") });
  });

  it("replaces one the relay says cannot wake at once, but never while another computer of this installation does not wake either", () => {
    const time = clock(), heal = createWakeHeal({ now: time.now });
    const cannot = asleep({ state: "archived", resume: { status: 409, code: "resume_failed", cannotWake: true } });
    heal.missed("other-bot", OTHER, asleep({ boxId: OTHER, error: { status: 502, message: "unreachable" } }));
    time.move(10 * MINUTE);
    expect(heal.missed("bot", BOX, cannot)).toMatchObject({ replace: false, outside: true, why: expect.stringContaining("another of this installation's computers") });
    time.move(WAKE_HEAL.outageMs);
    expect(heal.missed("bot", BOX, cannot)).toMatchObject({ replace: true });
  });

  it("hands the computer to the recovery only when the rule says so, and goes on with what the owner has after a replacement", async () => {
    const time = clock(), asked: string[] = [];
    let outcome: WakeTimeoutOutcome = { kind: "kept", why: "a person or a turn is using it" };
    const healing = createWakeHealing({ heal: createWakeHeal({ now: time.now }), missOf: () => asleep({ state: "archived", resume: { status: 409, code: "resume_failed", cannotWake: true } }),
      replace: async (owner, boxId, ctx) => { asked.push(`${owner} ${boxId} ${ctx.why}`); return outcome; } });
    expect(await healing.failed("bot", BOX)).toMatchObject({ next: false, why: expect.stringContaining("Not replaced: a person or a turn is using it") });
    outcome = { kind: "replaced" };
    expect(await healing.failed("bot", BOX)).toMatchObject({ next: true, why: expect.stringContaining("Set aside for a new computer") });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatch(/^bot bx_23456789 the Cloud's relay says it cannot wake as it is \(resume_failed\)$/);

    const quiet = createWakeHealing({ heal: createWakeHeal({ now: time.now }), missOf: () => asleep({ error: { status: 429, reason: "hours_used", message: "used up" } }),
      replace: async () => { throw new Error("never asked"); } });
    expect(await quiet.failed("bot", BOX)).toMatchObject({ next: false, why: expect.stringMatching(/the wait ended on 429 hours_used: used up\. Not replaced: a plan or rate limit \(hours_used\)$/) });
  });
});
