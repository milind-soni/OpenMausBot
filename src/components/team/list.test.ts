import { describe, expect, it, onTestFinished } from "vitest";

import type { Bot, Group, Task } from "@/state/store";
import { setTeamChats } from "@/state/team-chats";
import { rowChat, teamList, type TeamListInput } from "./list";

const ADA = "ada@acme.test", BOB = "bob@acme.test";
const TEAM = { teamId: "acme", member: true, opened: [], person: ADA };
const task = (threadId: string, at: number, extra: Partial<Task> = {}): Task => ({ threadId, title: threadId, createdAt: 1, updatedAt: at, ...extra });
const own = (id: string, at: number, extra: Partial<Task> = {}) => task(id, at, { private: true, ...extra });
const main = (id: string, at: number, extra: Partial<Task> = {}) => task(`${id}-main`, at, { sharedChat: true, ...extra });
const bot = (id: string, tasks: Task[] = [main(id, 1)], extra: Partial<Bot> = {}): Bot => ({
  id, name: id, threadId: tasks[0]!.threadId, title: "", description: "", tasks, messages: [], access: { everyone: "chat", people: {} }, ...extra,
} as unknown as Bot);
const maus = (person: string, made = 1) => bot(`maus-${person}`, [task(`maus-${person}-chat`, made, { createdAt: made })], { defaultBot: { person }, access: undefined } as Partial<Bot>);
const group = (id: string, at: number, extra: Partial<Group> = {}): Group => ({ id, name: id, threadId: `${id}-t`, memberIds: [], createdAt: at, messages: [], unread: false, ...extra } as unknown as Group);
const input = (over: Partial<TeamListInput> = {}): TeamListInput => ({
  bots: [], groups: [], directs: [], team: TEAM, viewer: ADA, admin: false, members: {}, selectedId: null, everyone: false, ...over,
});
const keys = (over: Partial<TeamListInput>, everything = false) => teamList(input(over), everything).rows.map((row) => row.key);

describe("the order of a team's list", () => {
  it("is the person's MausBot, then everything they talk to with the newest first, then bots not opened yet by name", () => {
    expect(keys({
      bots: [bot("payroll"), bot("travel", [main("travel", 1), own("t1", 50)]), maus(ADA), bot("helpdesk"), bot("triage", [main("triage", 1), own("p1", 90)])],
      groups: [group("launch", 70)], directs: [{ email: BOB, at: 80, unread: false }],
    })).toEqual([`maus-${ADA}`, "triage", `person:${BOB}`, "launch", "travel", "helpdesk", "payroll"]);
  });

  it("ends a long tail of unopened bots with how many more there are, until asked for all", () => {
    const bots = ["g", "f", "e", "d", "c", "b", "a"].map((id) => bot(id));
    expect(teamList(input({ bots }))).toMatchObject({ more: 3, rows: [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }] });
    expect(teamList(input({ bots }), true)).toMatchObject({ more: 0, rows: { length: 7 } });
    expect(teamList(input({ bots: bots.slice(1) }))).toMatchObject({ more: 0, rows: { length: 6 } });
    expect(teamList(input({ bots, selectedId: "g" }))).toMatchObject({ more: 2, rows: [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }, { key: "g" }] });
  });

  it("puts the groups that went quiet before the person came after the bots that are ready for them, whatever is open", () => {
    const later = bot("travel", [main("travel", 1), own("t1", 60)]), said = [{ threadId: "back-t", title: "back", createdAt: 5, updatedAt: 70 }] as Group["tasks"];
    const list = { bots: [maus(ADA, 50), later, bot("payroll"), bot("helpdesk")], groups: [group("older", 10), group("old", 20), group("new", 55), group("back", 5, { tasks: said })] };
    for (const selectedId of [null, "old", "back", "payroll", "travel"])
      expect(keys({ ...list, selectedId }), String(selectedId)).toEqual([`maus-${ADA}`, "back", "travel", "new", "helpdesk", "payroll", "old", "older"]);
  });

  it("leaves a bot where it was when someone only opens it, with or without earlier talk", () => {
    const blank = (id: string, at: number) => own(id, at, { createdAt: at });
    const bots = [bot("a", [main("a", 1), own("a1", 50)]), bot("b", [main("b", 1), own("b1", 40), blank("b2", 99)]), bot("c", [main("c", 1), blank("c1", 98)]), bot("d")];
    expect(keys({ bots, selectedId: "b" })).toEqual(["a", "b", "c", "d"]);
    expect(keys({ bots, selectedId: "d" })).toEqual(["a", "b", "c", "d"]);
  });

  it("leaves Everyone where it was as its first look makes the room, until something is said there", () => {
    const said = bot("a", [main("a", 1), own("a1", 50)]), hub = (made: number, last = made) => group("hub", made, { defaultKind: "team", tasks: [{ threadId: "hub-t", title: "Everyone", createdAt: made, updatedAt: last }] });
    expect(keys({ bots: [said, bot("b")], everyone: true })).toEqual(["a", "everyone", "b"]);
    expect(keys({ bots: [said, bot("b")], everyone: true, groups: [hub(99)] })).toEqual(["a", "hub", "b"]);
    expect(keys({ bots: [said, bot("b")], everyone: true, groups: [hub(60, 99)] })).toEqual(["hub", "a", "b"]);
  });

  it("offers Everyone once there is a team bot, until the room is there", () => {
    expect(keys({ bots: [maus(ADA)], everyone: true })).toEqual([`maus-${ADA}`]);
    expect(keys({ bots: [bot("helpdesk")], everyone: true })).toEqual(["everyone", "helpdesk"]);
    expect(keys({ bots: [bot("helpdesk")], everyone: true, groups: [group("hub", 5, { defaultKind: "team" })] })).toEqual(["hub", "helpdesk"]);
  });

  it("keeps bots' own chats with each other out, unless one has news or is open", () => {
    const dm = group("bots", 5, { dm: true });
    expect(keys({ groups: [dm] })).toEqual([]);
    expect(keys({ groups: [{ ...dm, unread: true }] })).toEqual(["bots"]);
    expect(keys({ groups: [dm], selectedId: "bots" })).toEqual(["bots"]);
  });
});

describe("whose bots a list holds", () => {
  const theirs = bot("inbox", [main("inbox", 1)], { access: { everyone: "none", people: {} }, createdBy: BOB });

  it("leaves an admin's list without other people's own bots, unless the admin talks to one or it is shared with them", () => {
    const admin = (over: Partial<Bot> = {}, more: Partial<TeamListInput> = {}) => keys({ bots: [{ ...theirs, ...over }], admin: true, team: { ...TEAM, member: false, opened: ["a1"] }, ...more });
    expect(admin()).toEqual([]);
    expect(admin({ createdBy: ADA })).toEqual(["inbox"]);
    expect(admin({ access: { everyone: "none", people: { [ADA]: "chat" } } })).toEqual(["inbox"]);
    expect(admin({ tasks: [main("inbox", 1), own("a1", 5)] })).toEqual(["inbox"]);
    expect(admin({ section: "Support" }, { members: { Support: [{ email: ADA }] as never } })).toEqual(["inbox"]);
    expect(admin({}, { selectedId: "inbox" })).toEqual(["inbox"]);
  });

  it("never lists a teammate's MausBot or an archived bot", () => {
    expect(keys({ bots: [maus(BOB), bot("old", undefined, { hidden: true })], admin: true })).toEqual([]);
  });

  it("leaves out the Chief a new place starts with until someone uses it", () => {
    const chief = (tasks: Task[], extra: Partial<Bot> = {}) => keys({ bots: [bot("seedling", tasks, { chiefOfStaff: true, ...extra })] });
    expect(chief([main("seedling", 1)])).toEqual([]);
    expect(chief([main("seedling", 9)])).toEqual(["seedling"]);
    expect(chief([main("seedling", 1)], { createdBy: ADA })).toEqual(["seedling"]);
  });
});

describe("the conversation a row stands for", () => {
  it("is the person's own newest, and none until they have one", () => {
    expect(rowChat(bot("b"), TEAM)).toMatchObject({ threadId: null, shared: false, unread: false });
    expect(rowChat(bot("b", [main("b", 99), own("old", 5), own("new", 8)]), TEAM)).toMatchObject({ threadId: "new", shared: false, at: 8 });
  });

  it("is the one of their own with something new, never the shared chat", () => {
    const read = own("mine", 8), news = main("b", 20, { unread: true });
    expect(rowChat(bot("b", [news, read]), TEAM)).toMatchObject({ threadId: "mine", shared: false, unread: false, at: 8 });
    expect(rowChat(bot("b", [news]), TEAM)).toMatchObject({ threadId: null, shared: false, unread: false });
    expect(rowChat(bot("b", [news, read, own("asks", 3, { activity: "waiting-on-you" })]), TEAM)).toMatchObject({ threadId: "asks", shared: false, waiting: true });
  });

  it("is a conversation others read too while it has news, when it was shared with this person by name or began as theirs", () => {
    setTeamChats({ ...TEAM, opened: ["began"] });
    onTestFinished(() => setTeamChats(null));
    const read = own("mine", 8), given = (id: string, extra: Partial<Task> = {}) => task(id, 30, { shared: true, unread: true, ...extra });
    expect(rowChat(bot("b", [read, given("bobs", { sharedWith: { name: "Bob" } })]), TEAM)).toMatchObject({ threadId: "bobs", shared: false, unread: true, at: 30 });
    expect(rowChat(bot("b", [read, given("began")]), TEAM)).toMatchObject({ threadId: "began", unread: true });
    expect(rowChat(bot("b", [read, given("slack")]), TEAM)).toMatchObject({ threadId: "mine", unread: false, at: 8 });
    expect(rowChat(bot("b", [read, given("bobs", { sharedWith: { name: "Bob" }, unread: false })]), TEAM)).toMatchObject({ threadId: "mine", unread: false, at: 30 });
    expect(rowChat(bot("b", [{ ...read, unread: true }, given("began")]), TEAM)).toMatchObject({ threadId: "mine" });
  });

  it("is the shared chat's news for someone who may only read the bot", () => {
    const reader = (tasks: Task[]) => rowChat(bot("b", tasks, { yourAccess: "view" }), TEAM);
    expect(reader([main("b", 20, { unread: true })])).toMatchObject({ threadId: "b-main", shared: true, unread: true, at: 20 });
    expect(reader([main("b", 20)])).toMatchObject({ threadId: null, shared: false });
  });

  it("never stands for a routine's report or an archived conversation, and works only for the person's own", () => {
    expect(rowChat(bot("b", [main("b", 1, { busy: true }), own("r", 9, { unread: true, routineRunId: "run" }), own("a", 9, { unread: true, archivedAt: 3 })]), TEAM))
      .toMatchObject({ threadId: null, unread: false, working: false });
    expect(rowChat(bot("b", [main("b", 1), own("mine", 2, { busy: true })]), TEAM).working).toBe(true);
  });
});
