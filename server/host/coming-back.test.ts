import { describe, expect, it, vi } from "vitest";

import { COMING_BACK_CLOSE, COMING_BACK_OPEN, OPENER_MAX_WORDS, comingBackApplies, createComingBack, previousPersonMessageAt } from "./coming-back.ts";

const H = 3_600_000, NOW = Date.parse("2026-12-11T12:00:00");
const day = (back: number) => new Date(NOW - back * 24 * H).toISOString().slice(0, 10);
const file = (...asks: Array<[string, number, number]>) => asks.map(([t, n, ago]) => `- ${t} · seen ${n} · last ${day(ago)}`).join("\n");
const made = (usual: string | null, previous: number | undefined, missed = "") =>
  createComingBack({ readUsual: () => usual, previousAt: () => previous, missed: { note: () => missed }, now: () => NOW });
const make = (usual: string | null, previous: number | undefined, missed = "") => {
  const back = made(usual, previous, missed);
  return { note: (botId: string, threadId: string, text = "hi", attached = false) => back.note(botId, threadId, { skills: true, text, attached }) };
};
// The note has its own markers, so it never reads as part of the person's message.
const framed = (text: string) => `${COMING_BACK_OPEN}\n${text}\n${COMING_BACK_CLOSE}`;
const usual = file(["MRR and ARR", 5, 1], ["the deploy status", 4, 2], ["churn by plan", 3, 3], ["old thing", 9, 40]);
const OPENER = 'The person is back after a while. They often ask you for: MRR and ARR; the deploy status; churn by plan. If their message asks for anything at all, answer it and do not mention these. Otherwise offer these in one short line, such as "Want MRR and ARR, or something else?". Never run them unasked.';

describe("coming back", () => {
  it("offers usual asks after six hours away, never one last seen 40 days ago", () => {
    expect(make(usual, NOW - 7 * H).note("b", "t")).toBe(framed(OPENER));
  });
  it("offers on a short greeting after six hours", () => expect(make(usual, NOW - 7 * H).note("b", "t", "hi")).toBe(framed(OPENER)));
  it("no opener on a real request after six hours", () => {
    expect(make(usual, NOW - 7 * H).note("b", "t", "hi, draft an email to my landlord about the heater")).toBe("");
  });
  it("five words still offered, six not", () => {
    expect(OPENER_MAX_WORDS).toBe(5);
    expect(make(usual, NOW - 7 * H).note("b", "t", "  good morning, how are you ")).toBe(framed(OPENER));
    expect(make(usual, NOW - 7 * H).note("b", "t", "good morning, how are you today")).toBe("");
  });
  it("no opener when the message has an attachment", () => {
    expect(make(usual, NOW - 7 * H).note("b", "t", "hi", true)).toBe("");
    expect(make(usual, NOW - 7 * H).note("b", "t", '<attached-image path="/x.png" />')).toBe("");
  });
  it("counts words in a language written without spaces", () => {
    expect(make(usual, NOW - 7 * H).note("b", "t", "帮我写一封给房东的邮件关于暖气问题")).toBe("");
  });
  it("offers on an empty message with nothing attached, and not with a file marker", () => {
    expect(make(usual, NOW - 7 * H).note("b", "t", "")).toBe(framed(OPENER));
    expect(make(usual, NOW - 7 * H).note("b", "t", '<attached-file path="/x.pdf" />')).toBe("");
  });
  it("a missed rule still shows on a long message", () => {
    expect(make(usual, NOW - 7 * H, "Remember: X").note("b", "t", "hi, draft an email to my landlord about the heater")).toBe(framed("Remember: X"));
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
    // slash commands skip the note so missed-rule reminders are not spent on a turn whose recall block is stripped
    expect(comingBackApplies({ ...person, slashCommand: true })).toBe(false);
  });

  it("leaves out a missed rule when the bot cannot write skills this turn", () => {
    const back = made(usual, NOW - H, "Remember: X");
    expect(back.note("b", "t", { skills: false, text: "hi", attached: false })).toBe("");
    expect(made(usual, NOW - 7 * H, "Remember: X").note("b", "t", { skills: false, text: "hi", attached: false })).toBe(framed(OPENER));
  });

  it("a failing read never fails the turn", () => {
    const back = createComingBack({ readUsual: () => null, previousAt: () => undefined, missed: { note: () => { throw new Error("disk full"); } }, now: () => NOW });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(back.note("b", "t", { skills: true, text: "hi", attached: false })).toBe("");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    warn.mockRestore();
  });
});
