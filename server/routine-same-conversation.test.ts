import { expect, it } from "vitest";
import { startsFreshEachRun } from "./routine-same-conversation.ts";

it("starts a scheduled run fresh in the conversation it keeps, and leaves an event's conversation whole", () => {
  expect(startsFreshEachRun({ sameConversation: true, target: "bot", triggerSource: "schedule" })).toBe(true);
  expect(startsFreshEachRun({ sameConversation: true, target: "bot", triggerSource: "manual" })).toBe(true);
  expect(startsFreshEachRun({ sameConversation: true, target: "bot" })).toBe(true);
  expect(startsFreshEachRun({ sameConversation: true, target: "bot", triggerSource: "webhook" })).toBe(false);
  expect(startsFreshEachRun({ target: "bot", triggerSource: "schedule" })).toBe(false);
  expect(startsFreshEachRun({ sameConversation: true, target: "room-message", triggerSource: "schedule" })).toBe(false);
});
