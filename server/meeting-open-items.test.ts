import { describe, expect, it } from "vitest";

import { meetingOpenItemCounts, meetingOpenItems, meetingOpenItemsPrompt, type OpenItemSources } from "./meeting-open-items.ts";
import type { MeetingRecord } from "./room-meetings.ts";

const DAY = 24 * 60 * 60_000;
const NOW = 100 * DAY;

function sources(overrides: Partial<OpenItemSources> = {}): OpenItemSources {
  return {
    cards: () => [
      { threadId: "t-chat", botId: "theo", title: "Approve the deploy?", at: NOW - 3_000, copyOf: null },
      { threadId: "t-chat", botId: "theo", title: "Copy of a card", at: NOW - 2_000, copyOf: "m-1" },
      { threadId: "t-private", botId: "theo", title: "Secret card", at: NOW - 1_000, copyOf: null },
      { threadId: "t-meeting", botId: "theo", title: "Card in the meeting", at: NOW, copyOf: null },
      { threadId: "t-chat", botId: "maya", title: "Maya's card", at: NOW, copyOf: null },
    ],
    parked: () => [{ threadId: "t-work", text: "Which plan do you want?", at: NOW - 5_000 }],
    routinesWaiting: () => [{ threadId: undefined, text: "No thread", at: NOW }],
    pending: () => [
      { threadId: "t-work", text: "Watching the build", at: NOW - DAY },
      { threadId: "t-work", text: "Too old", at: NOW - 8 * DAY },
    ],
    reaches: (_meeting, threadId) => threadId !== "t-private",
    title: (threadId) => ({ "t-chat": "Deploys", "t-work": "Pricing" })[threadId],
    redact: (text) => text.replace("sk-secret", "[secret]"),
    now: () => NOW,
    ...overrides,
  };
}

describe("a bot's open items in a meeting", () => {
  it("brings what waits on the person first, newest first, then recent pending work, each where it may be told", () => {
    expect(meetingOpenItems(sources(), "t-meeting", "theo")).toEqual([
      { threadId: "t-chat", text: 'In "Deploys": Approve the deploy?', at: NOW - 3_000, needsYou: true },
      { threadId: "t-work", text: 'In "Pricing": Which plan do you want?', at: NOW - 5_000, needsYou: true },
      { threadId: "t-work", text: 'In "Pricing": Watching the build', at: NOW - DAY, needsYou: false },
    ]);
  });

  it("scrubs secrets and keeps each item short", () => {
    const long = sources({ cards: () => [{ threadId: "t-chat", botId: "theo", title: `Use sk-secret ${"x".repeat(300)}`, at: NOW, copyOf: null }], parked: () => [], pending: () => [] });
    const [item] = meetingOpenItems(long, "t-meeting", "theo");
    expect(item!.text).toContain("[secret]");
    expect(item!.text.length).toBeLessThanOrEqual(150);
  });

  it("writes nothing for a bot with nothing open, and a bounded prompt otherwise", () => {
    expect(meetingOpenItemsPrompt([])).toBe("");
    const prompt = meetingOpenItemsPrompt(meetingOpenItems(sources(), "t-meeting", "theo"));
    expect(prompt).toContain("Waiting on the person:\n- In \"Deploys\": Approve the deploy?");
    expect(prompt).toContain("Also pending:\n- In \"Pricing\": Watching the build");
    expect(prompt.length).toBeLessThanOrEqual(1_200);
  });

  it("counts only what waits on the person, per bot", () => {
    const meeting = { threadId: "t-meeting" } as MeetingRecord;
    expect(meetingOpenItemCounts(sources({ parked: () => [] }), meeting, ["theo", "maya", "ravi"])).toEqual({ theo: 1, maya: 1 });
  });
});
