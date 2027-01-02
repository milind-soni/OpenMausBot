import { describe, expect, it } from "vitest";
import type { HandoffView } from "../coordinator.ts";
import { askAgainMessage, askedRound, askedTurnStarted } from "./room-ask-again.ts";

const bots = (...ids: string[]) => ids.map((id) => ({ id }));
/** The message a rescue may send again for the last bot in `turns`, after each of them has started a turn in that order. */
const afterTurns = (named: string[], asked: string[], turns: string[], work: object[] = []) => {
  const operation = { threadId: "room", cancelled: false, requestMessageId: "ask-1", asked: askedRound(bots(...named), bots(...asked)) };
  for (const botId of turns) askedTurnStarted(operation.asked, botId);
  return askAgainMessage([operation], work as HandoffView[], (one) => one.threadId === "lane" ? "room" : undefined, "room", turns.at(-1)!);
};

describe("askAgainMessage", () => {
  it.each([
    ["the first of a line that names no one", [], ["pip", "scout"], ["pip"]],
    ["the second of a line that names no one", [], ["pip", "scout"], ["pip", "scout"]],
    ["the one bot a line names", ["ben"], ["ben"], ["ben"]],
    ["the first of two named bots, while the other waits", ["ada", "ben"], ["ada", "ben"], ["ada"]],
  ])("names the person's line for %s", (_label, named, asked, turns) => {
    expect(afterTurns(named, asked, turns)).toBe("ask-1");
  });

  it.each([
    ["a bot only another bot called in", ["ada"], ["ada"], ["ada", "ben"]],
    ["a line that names a bot that had its turn", ["ada", "ben"], ["ada", "ben"], ["ada", "ben"]],
    ["a bot on its second turn", [], ["pip", "scout"], ["pip", "scout", "pip"]],
  ])("names nothing for %s", (_label, named, asked, turns) => {
    expect(afterTurns(named, asked, turns)).toBeUndefined();
  });

  it("names nothing while another bot is on work handed out in the room, which the stop would end", () => {
    const quiet = (work: object) => afterTurns([], ["pip", "scout"], ["pip", "scout"], [work]);
    expect(quiet({ botId: "cid", parentId: "p", groupId: "g", threadId: "room" })).toBeUndefined();
    expect(quiet({ botId: "cid", parentId: "p", threadId: "lane" })).toBeUndefined();
    expect(quiet({ botId: "cid", parentId: "p", groupId: "g", threadId: "elsewhere" })).toBe("ask-1");
    expect(quiet({ botId: "cid", groupId: "g", threadId: "room" })).toBe("ask-1");
    expect(quiet({ botId: "scout", parentId: "p", groupId: "g", threadId: "room" })).toBe("ask-1");
  });

  it("names nothing for a round no person's line started, a stopped one, or another thread's", () => {
    const asked = askedRound([], bots("pip"));
    askedTurnStarted(asked, "pip");
    const operation = { threadId: "room", cancelled: false, requestMessageId: "ask-1", asked };
    expect(askAgainMessage([{ ...operation, asked: undefined }], [], () => undefined, "room", "pip")).toBeUndefined();
    expect(askAgainMessage([{ ...operation, cancelled: true }], [], () => undefined, "room", "pip")).toBeUndefined();
    expect(askAgainMessage([operation], [], () => undefined, "elsewhere", "pip")).toBeUndefined();
  });
});
