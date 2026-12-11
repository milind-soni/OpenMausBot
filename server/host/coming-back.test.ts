import { describe, expect, it, vi } from "vitest";

import { COMING_BACK_CLOSE, COMING_BACK_OPEN, comingBackApplies, createComingBack, previousPersonMessageAt } from "./coming-back.ts";

const H = 3_600_000, NOW = Date.parse("2026-12-11T12:00:00");
const day = (back: number) => new Date(NOW - back * 24 * H).toISOString().slice(0, 10);
const file = (...asks: Array<[string, number, number]>) => asks.map(([t, n, ago]) => `- ${t} · seen ${n} · last ${day(ago)}`).join("\n");
const made = (usual: string | null, previous: number | undefined, missed = "") =>
  createComingBack({ readUsual: () => usual, previousAt: () => previous, missed: { note: () => missed }, now: () => NOW });
const make = (usual: string | null, previous: number | undefined, missed = "") => {
  const back = made(usual, previous, missed);
  return { note: (botId: string, threadId: string) => back.note(botId, threadId, { skills: true }) };
};
// The note has its own markers, so it never reads as part of the person's message.
const framed = (text: string) => `${COMING_BACK_OPEN}\n${text}\n${COMING_BACK_CLOSE}`;
const usual = file(["MRR and ARR", 5, 1], ["the deploy status", 4, 2], ["churn by plan", 3, 3], ["old thing", 9, 40]);
const OPENER = 'The person is back after a while. They often ask you for: MRR and ARR; the deploy status; churn by plan. If their message does not already ask for something, offer these in one short line, such as "Want MRR and ARR, or something else?". Never run them unasked.';

describe("coming back", () => {
  it("offers usual asks after six hours away, never one last seen 40 days ago", () => {
    expect(make(usual, NOW - 7 * H).note("b", "t")).toBe(framed(OPENER));
  });
  it("says nothing within six hours", () => expect(make(usual, NOW - 5 * H).note("b", "t")).toBe(""));
  it("says nothing on the very first message ever", () => expect(make(usual, undefined).note("b", "t")).toBe(""));
  it("puts a missed rule first, then the opener", () => {
    expect(make(usual, NOW - 7 * H, "Remember: X").note("b", "t")).toBe(framed(`Remember: X\n\n${OPENER}`));
  });
  it("shows a missed rule within six hours too", () => expect(make(usual, NOW - H, "Remember: X").note("b", "t")).toBe(framed("Remember: X")));
  it("nothing when there are no offered asks and no missed rules", () => {
    expect(make(file(["rare", 2, 1]), NOW - 7 * H).note("b", "t")).toBe("");
    expect(make(null, NOW - 7 * H).note("b", "t")).toBe("");
  });
  it("counts an earlier message in the same chat", () => {
    expect(make(usual, previousPersonMessageAt([], [NOW - 7 * H, NOW])).note("b", "t")).toBe(framed(OPENER));
    expect(make(usual, previousPersonMessageAt([], [NOW - H, NOW])).note("b", "t")).toBe("");
    expect(previousPersonMessageAt([5, 9], [3, 7, 1])).toBe(9);
    expect(previousPersonMessageAt([], [1])).toBeUndefined();
  });

  it("applies only to the person's own first send in a 1:1 chat", () => {
    const person = { conversations: true, personLine: true, recoveryRetry: false, memoryEnabled: true, owner: true };
    expect(comingBackApplies(person)).toBe(true);
    // personLine is false for a peer ask, a card continuation and a computer-selection continuation
    expect(comingBackApplies({ ...person, personLine: false })).toBe(false);
    expect(comingBackApplies({ ...person, recoveryRetry: true })).toBe(false);
    expect(comingBackApplies({ ...person, conversations: false })).toBe(false);
    expect(comingBackApplies({ ...person, memoryEnabled: false })).toBe(false);
    // a teammate on a shared bot, or a guest on a personal Cloud, never sees the owner's asks or words
    expect(comingBackApplies({ ...person, owner: false })).toBe(false);
  });

  it("leaves out a missed rule when the bot cannot write skills this turn", () => {
    const back = made(usual, NOW - H, "Remember: X");
    expect(back.note("b", "t", { skills: false })).toBe("");
    expect(made(usual, NOW - 7 * H, "Remember: X").note("b", "t", { skills: false })).toBe(framed(OPENER));
  });

  it("a failing read never fails the turn", () => {
    const back = createComingBack({ readUsual: () => null, previousAt: () => undefined, missed: { note: () => { throw new Error("disk full"); } }, now: () => NOW });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(back.note("b", "t", { skills: true })).toBe("");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    warn.mockRestore();
  });
});
