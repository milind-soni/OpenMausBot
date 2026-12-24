import { expect, it } from "vitest";
import type { HandoffView } from "../coordinator.ts";
import { meetingItemSources } from "./meeting-item-sources.ts";

it("counts work parked on the person, not on the bot that gave it", () => {
  const parked = (id: string, decide?: HandoffView["decide"]) => ({ threadId: id, text: id, createdAt: 1, decide }) as HandoffView;
  const sources = meetingItemSources({
    store: { botByThread: () => undefined, taskByThread: () => undefined, groupByThread: () => undefined, groupTaskByThread: () => undefined } as never,
    openCards: () => [], runs: () => [], waits: () => [], checkBacks: () => [], reaches: () => true, redact: (text) => text,
    parked: () => [parked("for-the-person"), parked("for-the-requester", {}), parked("with-a-default", { default: "Wait" })],
  });
  expect(sources.parked("theo")).toEqual([{ threadId: "for-the-person", text: "for-the-person", at: 1 }]);
});
