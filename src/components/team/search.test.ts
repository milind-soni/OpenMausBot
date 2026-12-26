import { describe, expect, it } from "vitest";

import type { Bot, Group } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import { aroundMatch, conversationOf, findByName, nameFit, searchable, type SearchPage } from "./search";

const bot = (id: string, name: string, more: Partial<Bot> = {}) => ({
  id, name, title: "", description: "", threadId: `${id}-main`, mainThreadId: `${id}-main`, messages: [], busy: false, unread: false, tasks: [], ...more,
}) as unknown as Bot;
const group = (id: string, name: string, more: Partial<Group> = {}) => ({ id, name, threadId: id, memberIds: [], createdAt: 1, messages: [], unread: false, ...more }) as unknown as Group;
const person = (email: string, name: string, more: Partial<TeamPerson> = {}): TeamPerson => ({ email, name, role: "member", ...more });
const pages: SearchPage[] = [{ id: "apps", name: "Apps", words: ["mcp"] }, { id: "appearance", name: "Appearance", words: ["theme", "dark mode"] }];

const names = (typed: string, input: Partial<Parameters<typeof searchable>[0]>) =>
  findByName(searchable({ bots: [], groups: [], people: [], pages: [], viewer: "ada@acme.test", ...input }), typed).map((item) => `${item.kind}:${item.name}`);

describe("finding by name", () => {
  it("puts a name's beginning before the beginning of a later word, and that before the middle of one", () => {
    expect(nameFit("Prod triage", "pro")).toBe(0);
    expect(nameFit("Prod triage", "tri")).toBe(1);
    expect(nameFit("Prod triage", "iag")).toBe(2);
    expect(nameFit("Retro-tracker", "tra")).toBe(1);
    expect(nameFit("Prod triage", "x")).toBeNull();
    expect(names("sa", { bots: [bot("a", "Visa help"), bot("b", "Our sales"), bot("c", "Sales notes")] })).toEqual(["bot:Sales notes", "bot:Our sales", "bot:Visa help"]);
  });

  it("offers people by name or address, never the person who is searching", () => {
    const people = [person("ada@acme.test", "Ada Reyes", { you: true }), person("bob@acme.test", "Bob Chen"), person("rj@acme.test", "Robin Jay")];
    expect(names("b", { people })).toEqual(["person:Bob Chen", "person:Robin Jay"]);
    expect(names("rj@", { people })).toEqual(["person:Robin Jay"]);
    expect(names("ada", { people })).toEqual([]);
  });

  it("finds by title the person's own conversations and the ones others shared, not a colleague's, the shared chat, a routine's or an untitled one", () => {
    const tasks = [
      { threadId: "t-main", title: "Shared chat", createdAt: 1, sharedChat: true },
      { threadId: "own", title: "Rollback plan", createdAt: 3, private: true },
      { threadId: "theirs", title: "Rollback of Bob's", createdAt: 2 },
      { threadId: "given", title: "Rollback for everyone", createdAt: 9, shared: true },
      { threadId: "run", title: "Rollback report", createdAt: 5, private: true, routineRunId: "r" },
      { threadId: "blank", title: "New thread", createdAt: 6, private: true },
    ] as Bot["tasks"];
    const bots = [bot("t", "Triage", { threadId: "t-main", mainThreadId: "t-main", tasks })];
    expect(names("roll", { bots })).toEqual(["conversation:Rollback for everyone", "conversation:Rollback plan"]);
    expect(searchable({ bots, groups: [], people: [], pages: [], viewer: null })[0]).toMatchObject({ kind: "bot", at: 6 });
    expect(names("new", { bots })).toEqual([]);
  });

  it("leaves out archived bots and a chat that belongs to a bot", () => {
    expect(names("old", { bots: [bot("a", "Old one", { hidden: true })], groups: [group("g", "Old pair", { dm: true }), group("h", "Old friends")] })).toEqual(["group:Old friends"]);
  });

  it("finds a page by its name, in the order given, and by its other words once enough is typed", () => {
    expect(names("app", { pages })).toEqual(["page:Apps", "page:Appearance"]);
    expect(names("the", { pages })).toEqual([]);
    expect(names("them", { pages })).toEqual(["page:Appearance"]);
  });

  it("puts who and what before pages and conversations that fit as well, then the newest", () => {
    const bots = [bot("a", "Apps helper"), bot("b", "Apples", { tasks: [{ threadId: "x", title: "App ideas", createdAt: 9, private: true }] as Bot["tasks"] })];
    expect(names("app", { bots, pages })).toEqual(["bot:Apples", "bot:Apps helper", "page:Apps", "page:Appearance", "conversation:App ideas"]);
  });

  it("finds nothing for an empty field", () => {
    expect(names("  ", { pages })).toEqual([]);
  });
});

describe("a found line", () => {
  it("names the conversation it is from as the bot's menu does, unless that has no name or is named after the line", () => {
    const shared = { access: { everyone: "chat", people: {} } } as Partial<Bot>;
    const main = { threadId: "main", title: "Shared chat", createdAt: 1, sharedChat: true }, own = (threadId: string, title: string) => ({ threadId, title, createdAt: 2, private: true });
    const bots = [
      bot("t", "Triage", { ...shared, mainThreadId: "main", tasks: [main, own("plan", "Rollback plan"), own("asked", "Which alerts can we delete, and which…"), own("blank", "New thread")] as Bot["tasks"] }),
      bot("mine", "MausBot", { mainThreadId: "home", tasks: [own("home", "Main")] as Bot["tasks"] }),
    ];
    const groups = [group("g", "Launch week", { tasks: [{ threadId: "badges", title: "Print the badges", createdAt: 1 }] as Group["tasks"] })];
    const from = (owner: string, threadId: string, snippet = "I drafted it", task?: string) =>
      conversationOf({ ...(owner === "g" ? { groupId: owner } : { botId: owner }), threadId, snippet, task } as Parameters<typeof conversationOf>[0], bots, groups);
    expect([from("t", "main"), from("t", "plan"), from("t", "asked"), from("g", "badges")]).toEqual(["Shared chat", "Rollback plan", "Which alerts can we delete, and which…", "Print the badges"]);
    expect([from("t", "blank"), from("mine", "home"), from("t", "gone")]).toEqual([undefined, undefined, undefined]);
    // A finished automation run is not in the bot's list: the server's name for it stands.
    expect([from("t", "run", "I drafted it", "Weekly numbers"), from("t", "run", "I drafted it", "New thread"), from("t", "plan", "I drafted it", "Old name")]).toEqual(["Weekly numbers", undefined, "Rollback plan"]);
    expect([from("t", "asked", "Which alerts can we delete, and which not?"), from("g", "badges", "Print the badges Forty of them.")]).toEqual([undefined, undefined]);
  });

  const cut = (snippet: string, word: string) => aroundMatch({ snippet, matchStart: snippet.indexOf(word), matchLength: word.length });

  it("starts whole when the match is near its start", () => {
    expect(cut("Payroll runs on Tuesday", "runs")).toEqual({ before: "Payroll ", match: "runs", after: " on Tuesday" });
  });

  it("is cut at a word before a match further on", () => {
    expect(cut("The retry loop holds a connection for up to thirty seconds", "seconds")).toEqual({ before: "…for up to thirty ", match: "seconds", after: "" });
  });

  it("keeps the match when there is no space to cut at", () => {
    expect(cut(`${"x".repeat(60)}needle`, "needle")).toEqual({ before: "…", match: "needle", after: "" });
  });
});
