import { describe, expect, it } from "vitest";

import { meetingWorkCard, recapInstruction, refreshMeetingCard, writeMeetingRecord, type MeetingRecordDeps } from "./meeting-record.ts";
import type { MeetingItem, MeetingRecord } from "./room-meetings.ts";
import { WIDGET_LIMITS } from "../shared/widget.ts";
import { readWidgetText } from "../shared/widget-text.ts";

function meeting(spokenLines: number, items: Array<Partial<MeetingItem>> = []): MeetingRecord {
  return {
    id: "meeting-1", groupId: "room-1", threadId: "thread-meeting", title: "Meeting · 18 Dec", startKey: "k", starter: { actor: "owner", client: "window-aaaaaaaa" },
    startedAt: 0, lastBeatAt: 0, state: "ended", endedAt: 7 * 60_000, spokenLines, wrote: {},
    items: items.map((item, at) => ({ n: at + 1, botId: "theo", title: `Work ${at + 1}`, details: "", at: 0, state: "sent", threadId: `thread-${at + 1}`, ...item })),
  };
}

function setup(record: MeetingRecord, options: { voice?: boolean; recapRefusal?: string } = {}) {
  const written: string[] = [];
  const cards: Array<{ root: unknown; fallback: string; messageId?: string }> = [];
  const deps: MeetingRecordDeps = {
    meetings: { markWrote: (_id, step) => { record.wrote = { ...record.wrote, ...step }; } },
    voice: () => (options.voice === false ? null : { id: "maya", name: "Maya" }),
    botName: (botId) => ({ theo: "Theo", maya: "Maya" })[botId] ?? botId,
    activity: (_threadId, line) => { written.push(`activity: ${line}`); },
    say: (_threadId, botId, text) => { written.push(`${botId}: ${text}`); },
    card: (_threadId, _botId, root, fallback, messageId) => { cards.push({ root, fallback, messageId }); written.push("card"); return "card-1"; },
    recap: (_meeting, botId, instruction) => { written.push(`recap by ${botId}: ${instruction.split("\n")[0]}`); return options.recapRefusal ?? null; },
  };
  return { deps, written, cards };
}

describe("a meeting's record", () => {
  it("keeps the final choice with the question and never publishes an unasked blocker", () => {
    const question = { botId: "theo", source: { threadId: "source", messageId: "m" }, question: "Which repo?", choices: ["Stars", "Growth"] };
    const record = meeting(4, [{ blocker: question, title: question.question, details: "Growth" }]);
    record.blockers = { token: "a", active: 1, entries: [
      { ...question, answer: "Growth", presented: true },
      { ...question, question: "Still needed?", presented: true },
      { ...question, question: "Never asked?" },
      { ...question, question: "Left from last time?", presented: true, answer: null, carried: true },
    ] };
    const { deps, written, cards } = setup(record);
    writeMeetingRecord(deps, record);
    expect(written.join(" ")).toContain("Still needed?");
    expect(written.join(" ")).not.toContain("Never asked?");
    expect(written.join(" ")).not.toContain("Left from last time?");
    expect(cards[0]?.fallback).toContain("Which repo? · Growth");
    expect(cards[0]?.fallback).toContain("Answered in its original chat");
    expect(recapInstruction(record, deps.botName)).toContain("Which repo? · Growth");
  });

  it("labels a withdrawn decision in the card and recap so it isn't assigned as work", () => {
    const blocker = { botId: "theo", source: { threadId: "src", messageId: "old" }, question: "Which repo?", choices: ["A", "B"], withdrawn: true as const };
    const record = meeting(4, [{ blocker, state: "sent", title: blocker.question, details: "We're done here." }]);
    expect(meetingWorkCard(record, () => "Theo").fallback).toContain("Closed without further work");
    expect(recapInstruction(record, () => "Theo")).toContain("Closed without further work");
  });

  it("says nothing was said for an empty meeting, in the lead's voice, and writes nothing else", () => {
    const record = meeting(0);
    const { deps, written } = setup(record);
    writeMeetingRecord(deps, record);
    writeMeetingRecord(deps, record);
    expect(written).toEqual(["maya: Nothing was said in this meeting."]);
    expect(record.wrote).toEqual({ ended: true, card: "none", recap: "skipped" });
  });

  it("writes the end, the work card and the recap once each", () => {
    const record = meeting(6, [{ title: "Fix the footer" }, { title: "Old idea", state: "dropped" }]);
    const { deps, written, cards } = setup(record);
    writeMeetingRecord(deps, record);
    writeMeetingRecord(deps, record);
    expect(written).toEqual([
      "activity: Meeting ended · 7 min",
      "card",
      "recap by maya: The meeting has ended. Write its recap here in eight short lines or fewer: what was decided, what is still open, and who owes what. If someone promised work out loud that isn't in the saved list, say it wasn't saved so it can be handed over. Don't start any work or ask anything: this is the record only.",
    ]);
    expect(cards[0]!.fallback).toContain("Theo: Fix the footer");
    expect(cards[0]!.fallback).not.toContain("Old idea");
    expect(record.wrote).toEqual({ ended: true, card: "card-1", recap: "started" });
  });

  it("skips the recap for a short meeting and says when no work was taken", () => {
    const record = meeting(2);
    const { deps, written } = setup(record);
    writeMeetingRecord(deps, record);
    expect(written).toEqual(["activity: Meeting ended · 7 min", "activity: No work was taken in this meeting."]);
    expect(record.wrote.recap).toBe("skipped");
  });

  it("says why the recap could not start", () => {
    const record = meeting(5);
    const { deps, written } = setup(record, { recapRefusal: "Maya is on hold." });
    writeMeetingRecord(deps, record);
    expect(written.at(-1)).toBe("activity: No recap: Maya is on hold.");
  });

  it("lists saved work in the recap request, not yet as started: its chat can still refuse it", () => {
    const text = recapInstruction(meeting(5, [{ title: "Fix the footer" }, { title: "Gone", state: "dropped" }]), (id) => (id === "theo" ? "Theo" : id));
    expect(text).toContain("\n- Theo: Fix the footer · Starting…");
    expect(text).not.toContain("Gone");
    expect(recapInstruction(meeting(5), (id) => id)).toContain("No work was saved in the meeting.");
  });

  it("tells the recap what did not start, and why", () => {
    const blocker = { botId: "theo", source: { threadId: "src", messageId: "old" }, question: "Which repo?", choices: ["A", "B"] };
    const text = recapInstruction(meeting(5, [
      { title: "Fix the footer", state: "refused", reason: "Theo is on hold." },
      { title: blocker.question, details: "A", blocker },
      { title: blocker.question, details: "Not needed", blocker: { ...blocker, withdrawn: true }, state: "refused", reason: "It changed." },
      { title: blocker.question, details: "B", blocker: { ...blocker, source: { ...blocker.source, requestId: "live" } } },
    ]), () => "Theo");
    expect(text).toContain("- Theo: Fix the footer · Didn't start: Theo is on hold.");
    expect(text).toContain("- Theo: Which repo? · A · Starting…");
    expect(text).toContain("- Theo: Which repo? · B · Answered in its original chat");
    expect(text).toContain("- Theo: Which repo? · Not needed · Closed without further work · Didn't start: It changed.");
  });

  it("links each started piece, says why one did not start, and keeps the card to twenty rows", () => {
    const record = meeting(5, [
      { title: "Started" },
      { title: "Refused", state: "refused", reason: "Theo is archived." },
      ...Array.from({ length: 21 }, (_, at) => ({ title: `More ${at}` })),
    ]);
    const { root, fallback } = meetingWorkCard(record, () => "Theo");
    const json = JSON.stringify(root);
    expect(json).toContain('"type":"open_thread"');
    expect(json).toContain('"threadId":"thread-1"');
    expect(fallback).toContain("Didn't start: Theo is archived.");
    expect(json).toContain("More not shown: 3");
  });

  it("shortens long answers until the thread takes the card, and keeps its words translatable", () => {
    const record = meeting(5, Array.from({ length: 20 }, (_, at) => ({ title: `Question ${at}?`, details: "Long answer. ".repeat(300), state: "refused" as const, reason: "Because. ".repeat(100),
      blocker: { botId: "theo", source: { threadId: "src", messageId: "m" }, question: `Question ${at}?`, choices: [] } })));
    const { root, fallback } = meetingWorkCard(record, () => "Theo");
    expect(JSON.stringify(root).length).toBeLessThanOrEqual(WIDGET_LIMITS.bytes);
    expect(fallback).toContain("Question 19?");
    const texts: unknown[] = [];
    JSON.stringify(root, (key, value) => { if (key === "i18n") texts.push(value); return value; });
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(readWidgetText(text)).toEqual(text);
  });

  it("updates the posted card as its work moves on", () => {
    const record = meeting(5, [{ title: "Fix the footer" }]);
    record.wrote = { ended: true, card: "card-9", recap: "started" };
    const { deps, cards } = setup(record);
    refreshMeetingCard(deps, record);
    expect(cards[0]!.messageId).toBe("card-9");
  });
});
