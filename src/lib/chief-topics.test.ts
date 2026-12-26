import { expect, it } from "vitest";
import type { JobNodeRead, JobRead } from "./bot-exchanges";
import { chiefTopics } from "./chief-topics";

const root = (id: string, patch: Partial<JobNodeRead> = {}): JobNodeRead => ({
  id, rootId: id, botId: "chief", botName: "Chief", threadId: "main", personRoot: true,
  sourceMessageId: "msg-" + id, reply: "required", status: "waiting", createdAt: 1, ...patch,
});
const child = (id: string, parentId: string, patch: Partial<JobNodeRead> = {}): JobNodeRead => ({
  id, rootId: parentId, parentId, botId: "hermes", botName: "Hermes", threadId: "worker",
  reply: "required", status: "running", createdAt: 2, ...patch,
});
const list = (nodes: JobNodeRead[], needsInput: JobRead["needsInput"] = []) =>
  chiefTopics({ since: 0, version: "1", nodes, needsInput }, "chief", "main");

it("groups workers by original request, keeps distinct tasks apart and puts a waiting person first", () => {
  const topics = list([root("tg"), child("one", "tg", { threadTitle: "Fix Telegram" }),
    child("two", "tg", { botId: "cc", botName: "CC", createdAt: 3 }), root("audit"), child("three", "audit", { threadTitle: "Check accounts" })], [{ id: "three" }]);
  expect(topics).toMatchObject([
    { id: "audit", messageId: "msg-audit", title: "Check accounts", state: "needs-you", agents: ["Hermes"] },
    { id: "tg", messageId: "msg-tg", title: "Fix Telegram", state: "working", agents: ["Hermes", "CC"] },
  ]);
});

it("keeps the topic active until the chief finishes reviewing, and keeps old results behind active ones", () => {
  const completed = child("one", "review", { status: "completed", finishedAt: 90 });
  const fixture = [root("review"), completed, root("old", { status: "completed" }), child("old-worker", "old", { status: "completed" })];
  expect(list(fixture).map((topic) => [topic.id, topic.state])).toEqual([["review", "working"], ["old", "answered"]]);
  expect(list([root("review", { status: "completed" }), completed])[0]?.state).toBe("answered");
});

it("does not invent tasks from ordinary chat, notifications, rooms, other chats, or inaccessible roots", () => {
  expect(list([root("chat"), root("n"), child("notice", "n", { reply: "none" }), root("room"), child("room-worker", "room", { groupId: "group" }),
    root("other", { threadId: "another-chat" }), child("other-worker", "other"), child("unscoped", "missing")])).toEqual([]);
});
