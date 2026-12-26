import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Bot, Task } from "@/state/store";
import { setLocale } from "@/lib/i18n";
import { setTeamChats } from "@/state/team-chats";
import { botConversations, chatMenuPlaces, conversationKind, conversationName, hasOlderConversations, ownConversationOpen, readersOf } from "./conversations";

const ADA = "ada@acme.test";
const task = (threadId: string, at: number, extra: Partial<Task> = {}): Task => ({ threadId, title: threadId, createdAt: 1, updatedAt: at, private: true, ...extra } as Task);
const given = (threadId: string, at: number, extra: Partial<Task> = {}) => task(threadId, at, { private: undefined, shared: true, ...extra });
const main = (extra: Partial<Task> = {}) => task("main", 50, { private: undefined, sharedChat: true, title: "Shared chat", ...extra });
const many = (count: number, make = task) => Array.from({ length: count }, (_, index) => make(`${make === task ? "c" : "g"}${index + 1}`, (index + 1) * 10));
const bot = (tasks: Task[], extra: Partial<Bot> = {}): Bot => ({
  id: "triage", name: "Prod triage", threadId: tasks[0]!.threadId, mainThreadId: "main", title: "", description: "", color: "green", unread: false, notifications: true, messages: [],
  modelSelection: { instanceId: "test", model: "test" }, access: { everyone: "chat", people: {} }, yourAccess: "edit", tasks, ...extra,
} as Bot);
const ALONE = { access: { everyone: "none", people: {} } } as Partial<Bot>;
const ids = (tasks: Task[]) => tasks.map((each) => each.threadId);

beforeEach(() => {
  setLocale("en");
  setTeamChats({ teamId: "acme", member: false, opened: [], person: ADA, oneList: true });
});
afterEach(() => setTeamChats(null));

describe("whose a conversation is", () => {
  it("is the person's when it is private or they started it, whoever else reads it since", () => {
    setTeamChats({ teamId: "acme", member: false, opened: ["began"], person: ADA, oneList: true });
    const value = bot([task("mine", 9), given("began", 8), given("theirs", 7), task("unknown", 6, { private: undefined }), main()]);
    expect(value.tasks!.map((each) => conversationKind(value, each))).toEqual(["own", "own", "shared", null, "everyone"]);
  });

  it("is the person's for the main chat of a bot nobody shares, which is not called private either", () => {
    const value = bot([main()], ALONE);
    expect(conversationKind(value, value.tasks![0]!)).toBe("own");
  });
});

describe("whether the one on screen is the person's", () => {
  it("is so for one they started, and never for one others share", () => {
    const tasks = [task("mine", 9), given("theirs", 7), main()];
    expect(["mine", "theirs", "main"].map((threadId) => ownConversationOpen(bot(tasks, { threadId })))).toEqual([true, false, false]);
  });
});

describe("who else reads it", () => {
  it("names the one person, or says it is shared", () => {
    expect([given("a", 1, { sharedWith: { name: "Bob Chen" } }), given("a", 1), main(), undefined].map(readersOf)).toEqual(["Shared with Bob Chen", "Shared", "Shared chat", "Shared chat"]);
  });
});

describe("where the menu leads", () => {
  const places = (value: Bot) => { const { own, shared } = chatMenuPlaces(value); return { own: own.map((each) => each.threadId), shared: shared.map((each) => each.threadId) }; };

  it("lists the person's own conversations, the newest first, then the shared chat of a team bot", () => {
    expect(places(bot([task("old", 10), task("new", 90), main()]))).toEqual({ own: ["new", "old"], shared: ["main"] });
  });

  it("lists the newest three of the ones others shared, and keeps the one on screen", () => {
    expect(places(bot([task("mine", 5), ...many(5, given), main()])).shared).toEqual(["g5", "g4", "g3", "main"]);
    expect(places(bot([...many(5, given), main()], { threadId: "g1" }))).toEqual({ own: [], shared: ["g5", "g4", "g1", "main"] });
  });

  it("stops at five, and keeps the one on screen however old it is", () => {
    const many = [1, 2, 3, 4, 5, 6, 7].map((n) => task(`c${n}`, n * 10));
    expect(places(bot(many, { threadId: "c7" })).own).toEqual(["c7", "c6", "c5", "c4", "c3"]);
    expect(places(bot(many, { threadId: "c1" })).own).toEqual(["c7", "c6", "c5", "c4", "c1"]);
  });

  it("lists nothing when the conversation on screen is the only one", () => {
    expect(places(bot([task("only", 10)], ALONE))).toEqual({ own: [], shared: [] });
    expect(places(bot([main()]))).toEqual({ own: [], shared: [] });
  });

  it("puts the main chat of a bot nobody shares among the person's own, never as shared", () => {
    expect(places(bot([task("mine", 90), main()], ALONE))).toEqual({ own: ["mine", "main"], shared: [] });
    expect(places(bot([task("mine", 90), main({ updatedAt: 1 })], ALONE))).toEqual({ own: [], shared: [] });
  });

  it("leaves out runs, archived ones, blank ones and other people's", () => {
    const out = [task("run", 80, { routineRunId: "r1" }), task("archived", 81, { archivedAt: 5 }), task("blank", 1), task("theirs", 82, { private: undefined }), task("burst", 83, { openedBy: { burstId: "b" } as never })];
    expect(places(bot([task("mine", 90), ...out, task("second", 70)], ALONE)).own).toEqual(["mine", "second"]);
  });

  it("leads back from a new chat that is still blank", () => {
    expect(places(bot([task("mine", 90)], { ...ALONE, threadId: "new-chat-triage" })).own).toEqual(["mine"]);
  });

  it("lists every conversation with the person's own MausBot", () => {
    expect(places(bot([task("first", 1), task("later", 9)], { defaultBot: { person: ADA }, access: undefined }))).toEqual({ own: ["later", "first"], shared: [] });
  });
});

describe("what a conversation is called", () => {
  it("never says thread, shared or private for one without a title of its own", () => {
    expect(["New thread", "", "Shared chat", "Main thread", "Rollback plan"].map((title) => conversationName({ title, createdAt: 1, updatedAt: 5 })))
      .toEqual(["Untitled conversation", "Untitled conversation", "Main conversation", expect.any(String), "Rollback plan"]);
  });

  it("is a new one until something is said", () => {
    expect(conversationName({ title: "New thread", createdAt: 5, updatedAt: 5 })).toBe("New conversation");
  });
});

describe("every conversation with a bot", () => {
  it("starts with the ones the chat's menu lists, then the older ones, and ends with everybody's chat", () => {
    const value = bot([...many(7), main()], { threadId: "c7" });
    expect(ids(botConversations(value))).toEqual(["c7", "c6", "c5", "c4", "c3", "c2", "c1", "main"]);
    expect(hasOlderConversations(value)).toBe(true);
    expect(hasOlderConversations(bot([...many(5), main()], { threadId: "c5" }))).toBe(false);
  });

  it("has the ones others shared among them, by date", () => {
    const value = bot([...many(2), given("theirs", 15), main()]);
    expect(ids(botConversations(value))).toEqual(["c2", "theirs", "c1", "main"]);
    expect(hasOlderConversations(bot([...many(1), ...many(4, given)]))).toBe(true);
  });

  it("has closed ones, and never a run, a blank one or somebody else's", () => {
    const value = bot([task("mine", 90), task("closed", 40, { archivedAt: 5 }), task("run", 80, { routineRunId: "r" }), task("blank", 1), task("theirs", 82, { private: undefined })], ALONE);
    expect(ids(botConversations(value))).toEqual(["mine", "closed"]);
    expect(hasOlderConversations(value)).toBe(true);
  });
});
