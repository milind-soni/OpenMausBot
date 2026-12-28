import { describe, expect, it } from "vitest";

import { isOwnChat, ownChatIn } from "./own-chat.ts";

const own = (threadId: string, at: number, extra: Record<string, unknown> = {}) => ({ threadId, private: true, createdAt: at, ...extra });

describe("the conversation a team bot opens on for one person", () => {
  it("is their newest open one, by its last activity", () => {
    expect(ownChatIn([own("old", 1, { updatedAt: 9 }), own("new", 5)])?.threadId).toBe("old");
    expect(ownChatIn([own("a", 1), own("b", 5)])?.threadId).toBe("b");
  });

  it("is never the team's chat, a routine's report, a bot's thread, or a closed or archived one", () => {
    const shared = { threadId: "shared", createdAt: 99 };
    const others = [own("report", 90, { routineRunId: "r" }), own("opened", 91, { openedBy: { botId: "x" } }), own("closed", 92, { closedBy: { botId: "x" } }), own("archived", 93, { archivedAt: 94 })];
    expect([shared, ...others].map(isOwnChat)).toEqual([false, false, false, false, false]);
    expect(ownChatIn([shared, ...others, own("mine", 1)])?.threadId).toBe("mine");
    expect(ownChatIn([shared, ...others])).toBeUndefined();
    expect(ownChatIn(undefined)).toBeUndefined();
  });

  it("is their inbox where the bot holds it", () => {
    expect(ownChatIn([own("newer", 9), own("inbox", 1, { inbox: true })])?.threadId).toBe("inbox");
  });

  it("is only one of those they opened when the page has the server's list", () => {
    expect(ownChatIn([own("theirs", 9), own("mine", 1)], new Set(["mine"]))?.threadId).toBe("mine");
    expect(ownChatIn([own("theirs", 9)], new Set())).toBeUndefined();
  });
});
