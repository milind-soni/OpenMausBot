import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { visibilityFromAccess, type BotAccess } from "../../shared/bot-access.ts";
import { audienceMember, type Audience } from "../audience.ts";
import { memberBot, routineForViewer, type Viewer, type StreamSeen, type VisibilityBot, type VisibilityGroup, type VisibleSet } from "../bot-visibility.ts";
import { configureDepartmentAccess, departmentLevel } from "../department-access.ts";
import { personKey } from "../person-key.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { createSharingChange, endMemberStreams, type MemberStream, type SharingSubject } from "./sharing-change.ts";
import { createVisibilityHost } from "./visibility-host.ts";

const mail = (name: string) => `${name}@acme.test`;
const key = (name: string) => personKey({ id: "", email: mail(name) });
const only = (...names: string[]) => ({ people: names.map(mail) });

const seenBy = (visible: VisibleSet, bots: readonly VisibilityBot[], groups: readonly VisibilityGroup[]): StreamSeen =>
  ({ bots: new Set(bots.map((bot) => bot.id).filter((id) => visible.bot(id))), groups: new Set(groups.map((group) => group.id).filter((id) => visible.group(id))) });

function team() {
  const bots = [
    { id: "pay", threadId: "pay-main", section: "Ops", visibility: only("ada", "bob"), access: { everyone: "none", people: { [mail("ada")]: "chat", [mail("bob")]: "view" } }, tasks: [{ threadId: "pay-main" }, { threadId: "pay-ada" }] },
    { id: "desk", threadId: "desk-main", section: "Ops", visibility: "everyone" },
  ] as unknown as Array<VisibilityBot & BotRecord>;
  const groups: Array<VisibilityGroup & { name?: string }> = [{ id: "room", threadId: "room-main", memberIds: ["pay", "desk"] }];
  const audiences = new Map<string, Audience>([["pay-ada", `member:${key("ada")}`], ["room-main", "room:room"]]);
  const readers = new Map<string, string[]>();
  const store = {
    bots, groups,
    bot: (id: string) => bots.find((bot) => bot.id === id) ?? null,
    group: (id: string) => groups.find((group) => group.id === id) ?? null,
    botByThread: (id: string) => bots.find((bot) => bot.threadId === id || bot.tasks?.some((task) => task.threadId === id)),
    groupByThread: (id: string) => groups.find((group) => group.threadId === id),
  };
  const host = createVisibilityHost({
    store: () => store as never, routines: () => null, team: true, threadsReferencing: () => [],
    audiencesFor: (viewer) => ({ of: (id) => audiences.get(id), person: viewer.email ? personKey({ id: "", email: viewer.email }) : null, readers: (id) => readers.get(id) ?? null }),
  });
  const streams = new Set<MemberStream>();
  const open = (viewer: Viewer): MemberStream => {
    const stream = { viewer, seen: seenBy(host.visibleTo(viewer), bots, groups) };
    streams.add(stream);
    return stream;
  };
  const audienceChanged = vi.fn<(keep?: ReadonlySet<MemberStream>) => void>();
  const visibleTo = vi.fn(host.visibleTo);
  const sharingChange = createSharingChange({ streams, store: () => store as never, visibleTo, forgetVisibility: host.forgetVisibility, audienceChanged });
  /** Who stays connected through a write (to Pay, unless another is named) whose frames reached every window before its
   * streams are settled. */
  const kept = (write: () => void, changed: SharingSubject = "pay"): MemberStream[] => {
    const settle = sharingChange(changed);
    write();
    host.forgetVisibility();
    for (const stream of streams) stream.seen = seenBy(host.visibleTo(stream.viewer), bots, groups);
    settle();
    expect(audienceChanged).toHaveBeenCalledOnce();
    const keep = audienceChanged.mock.calls[0]![0];
    audienceChanged.mockClear();
    return [...keep ?? []];
  };
  const share = (people: Record<string, "view" | "chat" | "edit">) => {
    const named = Object.fromEntries(Object.entries(people).map(([name, level]) => [mail(name), level]));
    Object.assign(bots[0]!, { access: { everyone: "none", people: named }, visibility: { people: Object.keys(named) } });
  };
  const member = (name: string) => open({ kind: "member", email: mail(name) });
  return { bots, groups, audiences, readers, streams, visibleTo, audienceChanged, sharingChange, kept, share, open, member };
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

describe("which members' streams a bot's sharing change ends", () => {
  it("ends the streams of whoever gains or loses the bot, and keeps everyone else's", () => {
    const t = team();
    const ada = t.member("ada"), bob = t.member("bob"), cara = t.member("cara"), dan = t.member("dan");
    expect(t.kept(() => t.share({ ada: "chat", cara: "chat" }))).toEqual([ada, dan]);
    expect([bob, cara].every((stream) => t.streams.has(stream))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it("ends the stream of someone who keeps the bot at another level", () => {
    const t = team();
    const ada = t.member("ada"), bob = t.member("bob");
    t.member("cara");
    const kept = t.kept(() => t.share({ ada: "chat", bob: "chat", cara: "view" }));
    expect(kept).toContain(ada);
    expect(kept).not.toContain(bob);
  });

  it.each<[string, BotAccess, BotAccess, string[]]>([
    ["one person is taken out", { everyone: "none", people: { ada: "chat", bob: "chat" } }, { everyone: "none", people: { ada: "chat" } }, ["bob"]],
    ["the last person is taken out", { everyone: "none", people: { bob: "chat" } }, { everyone: "none", people: {} }, ["bob"]],
    ["an editor is taken out", { everyone: "none", people: { ada: "chat", bob: "edit" } }, { everyone: "none", people: { ada: "chat" } }, ["bob"]],
    ["an editor may only chat", { everyone: "none", people: { ada: "chat", bob: "edit" } }, { everyone: "none", people: { ada: "chat", bob: "chat" } }, ["bob"]],
    ["someone who chatted may only view", { everyone: "none", people: { ada: "chat", bob: "chat" } }, { everyone: "none", people: { ada: "chat", bob: "view" } }, ["bob"]],
    ["everyone may only view", { everyone: "chat", people: {} }, { everyone: "view", people: {} }, ["ada", "bob", "dan"]],
    ["everyone's own level is all that is left of a higher one", { everyone: "view", people: { bob: "chat" } }, { everyone: "view", people: {} }, ["bob"]],
    ["it is closed to everyone but Ada, whose copy now says only the people added see it", { everyone: "chat", people: {} }, { everyone: "none", people: { ada: "chat" } }, ["ada", "bob", "dan"]],
    ["it is closed to everyone", { everyone: "chat", people: {} }, { everyone: "none", people: {} }, ["ada", "bob", "dan"]],
  ])("ends the stream of everyone it takes access from when %s", (_way, from, to, ended) => {
    const t = team();
    const set = ({ everyone, people }: BotAccess) => {
      const access: BotAccess = { everyone, people: Object.fromEntries(Object.entries(people).map(([name, level]) => [mail(name), level])) };
      Object.assign(t.bots[0]!, { access, visibility: visibilityFromAccess(access, null) });
    };
    set(from);
    const names = ["ada", "bob", "dan"], streams = names.map((name) => t.member(name));
    const kept = t.kept(() => set(to));
    expect(names.filter((_name, index) => !kept.includes(streams[index]!))).toEqual(ended);
  });

  it("ends the stream of an editor, whose copy of the bot lists its people", () => {
    const t = team();
    t.share({ ada: "chat", bob: "edit" });
    const ada = t.member("ada");
    t.member("bob");
    expect(t.kept(() => t.share({ ada: "chat", bob: "edit", cara: "chat" }))).toEqual([ada]);
  });

  it("ends the stream of someone whose only change is a room with the bot", () => {
    const t = team();
    const ada = t.member("ada"), dan = t.member("dan");
    t.member("bob");
    expect(t.kept(() => Object.assign(t.groups[0]!, { audienceFloor: only("ada") }))).toEqual([ada, dan]);
  });

  it.each<[string, (t: ReturnType<typeof team>) => void]>([
    ["a conversation of the bot is shared with one person", (t) => t.readers.set("pay-ada", [key("ada"), key("bob")])],
    ["a conversation of the bot becomes the team's", (t) => t.audiences.set("pay-ada", "team")],
    ["a conversation of the bot is there no more", (t) => { t.bots[0]!.tasks = [{ threadId: "pay-main" }] as BotRecord["tasks"]; }],
    ["a conversation of its room becomes one person's", (t) => t.audiences.set("room-main", `member:${key("ada")}`)],
    ["its room gets other bots", (t) => { t.groups[0]!.memberIds = ["pay"]; }],
    ["it leaves its room", (t) => { t.groups[0]!.memberIds = ["desk"]; }],
    ["another bot's sharing moves with it", (t) => { t.bots[1]!.visibility = "admins"; }],
    ["another room appears", (t) => { t.groups.push({ id: "new", threadId: "new-main", memberIds: ["desk"] }); }],
  ])("ends every stream when %s", (_change, write) => {
    const t = team();
    for (const name of ["ada", "bob", "dan"]) t.member(name);
    expect(t.kept(() => {})).toHaveLength(3);
    expect(t.kept(() => write(t))).toEqual([]);
  });

  it("treats a person's windows alike, whatever the case of their address", () => {
    const t = team();
    const dan = t.member("dan"), again = t.open({ kind: "member", email: " Dan@Acme.test " });
    expect(t.kept(() => t.share({ ada: "chat" }))).toEqual([dan, again]);
    again.seen.bots.add("pay");
    expect(t.kept(() => t.share({ ada: "chat", bob: "view" })), "one was shown the bot").toEqual([]);
    expect(t.kept(() => { t.share({ ada: "chat" }); t.member("dan"); }), "one was not there before").toEqual([]);
  });

  it("leaves admins to the caller", () => {
    const t = team();
    t.open({ kind: "all", email: mail("ann") });
    expect(t.kept(() => t.share({ ada: "chat" }))).toEqual([]);
  });

  it("ends every stream when either reading fails", () => {
    for (const failing of ["before", "after"]) {
      const t = team();
      t.member("dan");
      const fail = () => t.visibleTo.mockImplementationOnce(() => { throw new Error("unreadable"); });
      if (failing === "before") fail();
      const settle = t.sharingChange("pay");
      t.share({ ada: "chat" });
      if (failing === "after") fail();
      settle();
      expect(t.audienceChanged.mock.calls, failing).toEqual([[undefined]]);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("ends every stream when the first reading is no longer from the same synchronous call", async () => {
    const t = team();
    t.member("dan");
    const settle = t.sharingChange("pay");
    await Promise.resolve();
    settle();
    const twice = t.sharingChange("pay");
    twice();
    twice();
    expect(t.audienceChanged.mock.calls.map(([keep]) => keep?.size)).toEqual([undefined, 1, undefined]);
  });
});

describe("a write that throws before the streams are settled", () => {
  it("ends the streams of whoever a change that took effect in memory reached, and nobody else's", async () => {
    const t = team();
    const ada = t.member("ada"), bob = t.member("bob"), dan = t.member("dan");
    expect(() => { t.sharingChange("pay"); t.share({ ada: "chat" }); throw new Error("disk full"); }).toThrow("disk full");
    expect(t.audienceChanged).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(t.audienceChanged.mock.calls.map(([keep]) => [...keep ?? []])).toEqual([[ada, dan]]);
    expect(t.streams.has(bob)).toBe(true);
  });

  it("ends no stream when the bot's visibility is as it was", async () => {
    const t = team();
    t.member("ada");
    t.sharingChange("pay");
    Object.assign(t.bots[0]!, { section: "Sales" });
    await Promise.resolve();
    expect(t.audienceChanged).not.toHaveBeenCalled();
  });

  it("does not bring the server down when ending the streams fails too", async () => {
    const t = team();
    t.member("bob");
    t.audienceChanged.mockImplementationOnce(() => { throw new Error("disk full"); });
    t.sharingChange("pay");
    t.share({ ada: "chat" });
    await Promise.resolve();
    expect(t.audienceChanged).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("which members' streams a department's people change ends", () => {
  afterEach(() => { configureDepartmentAccess(null); });

  function office() {
    const t = team();
    Object.assign(t.bots[1]!, { visibility: "admins", access: undefined });
    t.bots.push({ id: "helper", threadId: "helper-main", section: "Support", visibility: "admins" } as unknown as VisibilityBot & BotRecord);
    t.groups.push({ id: "ops-group", threadId: "ops-group-main", memberIds: [], peopleOnly: true, defaultKind: "department", section: "Ops", audienceFloor: "admins" });
    const lists: { now: Record<string, Array<{ name: string; email: string; role?: string; lead?: boolean }>> } = { now: {} };
    configureDepartmentAccess({ member: () => true, people: () => lists.now as never });
    const list = (section: string, ...people: Array<[string, { role?: string; lead?: boolean }?]>) =>
      () => { lists.now = { ...lists.now, [section]: people.map(([name, more]) => ({ name, email: mail(name), ...more })) }; };
    return { t, list, kept: (write: () => void, section = "Ops") => t.kept(write, { department: section }) };
  }

  it("ends the streams of whoever comes on or off the list, and keeps everyone else's", () => {
    const { t, list, kept } = office();
    list("Ops", ["cara"], ["eve"])();
    const [bob, cara, dan, eve] = ["bob", "cara", "dan", "eve"].map((name) => t.member(name));
    expect(kept(list("Ops", ["eve"], ["dan"]))).toEqual([bob, eve]);
    expect([cara, dan].every((stream) => t.streams.has(stream!))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it("ends the stream of someone made a Lead, and none when only a role changes", () => {
    const { t, list, kept } = office();
    list("Ops", ["cara"], ["eve"])();
    const [cara, eve] = ["cara", "eve"].map((name) => t.member(name));
    expect(kept(list("Ops", ["cara", { role: "Payroll" }], ["eve"]))).toEqual([cara, eve]);
    expect(kept(list("Ops", ["cara", { lead: true }], ["eve"]))).toEqual([eve]);
    expect(kept(list("Ops", ["cara", { lead: true }], ["eve"]))).toEqual([cara, eve]);
  });

  it("ends the streams of those whose copy of a bot now says that its department has people", () => {
    const { t, list, kept } = office();
    const [ada, bob, dan] = ["ada", "bob", "dan"].map((name) => t.member(name));
    expect(kept(list("Ops", ["eve"]))).toEqual([dan]);
    expect(kept(list("Ops", ["eve"], ["cara"]))).toEqual([ada, bob, dan]);
  });

  it("counts a department with no bot and no group too, and leaves the people of another one alone", () => {
    const { t, list, kept } = office();
    list("Support", ["dan"])();
    t.member("cara");
    const dan = t.member("dan");
    expect(kept(list("Empty", ["cara"]), "Empty")).toEqual([dan]);
    expect(kept(list("Ops", ["cara"]))).toEqual([dan]);
  });

  it("ends the streams a list that took effect reached although the request failed after it", async () => {
    const { t, list } = office();
    const cara = t.member("cara"), dan = t.member("dan");
    expect(() => { t.sharingChange({ department: "Ops" }); list("Ops", ["cara"])(); throw new Error("disk full"); }).toThrow("disk full");
    await Promise.resolve();
    expect(t.audienceChanged.mock.calls.map(([keep]) => [...keep ?? []])).toEqual([[dan]]);
    cara.seen.bots.add("pay").add("desk");
    t.audienceChanged.mockClear();
    t.sharingChange({ department: "Ops" });
    list("Ops", ["cara", { lead: true }])();
    await Promise.resolve();
    expect(t.audienceChanged.mock.calls.map(([keep]) => [...keep ?? []]), "a Lead mark too").toEqual([[dan]]);
    t.audienceChanged.mockClear();
    t.sharingChange({ department: "Ops" });
    await Promise.resolve();
    expect(t.audienceChanged, "the list is as it was").not.toHaveBeenCalled();
  });
});

it("ends every member's stream but the ones to keep, and no admin's", () => {
  const stream = (viewer: Viewer) => ({ viewer, close: vi.fn() });
  const ada = stream({ kind: "member", email: mail("ada") }), bob = stream({ kind: "member", email: mail("bob") }), ann = stream({ kind: "all", email: mail("ann") });
  const closed = () => [ada, bob, ann].map(({ close }) => close.mock.calls.length);
  endMemberStreams([ada, bob, ann], new Set([ada]));
  expect(closed()).toEqual([0, 1, 0]);
  endMemberStreams([ada, bob, ann]);
  expect(closed()).toEqual([1, 2, 0]);
});

describe("what a kept stream rests on", () => {
  afterEach(() => { configureDepartmentAccess(null); });

  /** The same numbers in every run: a failure names its team and can be run again. */
  const random = (seed: number) => () => { seed = (seed * 48_271) % 2_147_483_647; return seed / 2_147_483_647; };

  it.each(["a bot's sharing changes", "a department's people change"])("keeps exactly the people for whom nothing at all changed when %s, on 400 made-up teams", (what) => {
    let kept = 0, ended = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const next = random(seed * 7_919);
      const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
      const some = <T>(from: readonly T[], share = 0.4): T[] => from.filter(() => next() < share);
      const names = ["ada", "bob", "cara", "dan"];
      const sharing = () => {
        const people = Object.fromEntries(some(names).map((name) => [mail(name), pick(["view", "chat", "edit"] as const)]));
        const access: BotAccess = { everyone: next() < 0.25 ? pick(["view", "chat"] as const) : "none", people };
        return { access, visibility: visibilityFromAccess(access, null) };
      };
      const botIds = ["b0", "b1", "b2", "b3"], sections = ["Ops", "Sales"];
      const bots = botIds.map((id) => ({
        id, threadId: `${id}-main`, section: pick([...sections, ""]), tasks: [{ threadId: `${id}-main` }, { threadId: `${id}-one` }],
        ...sharing(), ...(next() < 0.2 ? { createdBy: mail(pick(names)) } : {}), ...(next() < 0.1 ? { hidden: true } : {}),
      })) as unknown as BotRecord[];
      const groups = ["r0", "r1", "r2"].map((id) => ({
        id, threadId: `${id}-main`, memberIds: some(botIds, 0.5), section: pick(sections), tasks: [{ threadId: `${id}-main` }, { threadId: `${id}-one` }],
        ...(next() < 0.3 ? { crossDepartment: true } : {}), ...(next() < 0.3 ? { defaultKind: "department" } : {}),
      })) as unknown as GroupRecord[];
      const threadIds = [...bots, ...groups].flatMap((record) => record.tasks!.map((task) => task.threadId));
      const audiences = new Map<string, Audience>(threadIds.map((id) => [id, id.startsWith("r") ? `room:${id.slice(0, 2)}` : id.endsWith("-one") && next() < 0.7 ? `member:${key(pick(names))}` : "team"]));
      const readers = new Map(threadIds.filter((id) => id.startsWith("b") && next() < 0.2).map((id) => [id, some(names, 0.5).map(key)]));
      const routines = Array.from({ length: 5 }, (_, index) => ({ id: `t${index}`, name: "Job", ...(next() < 0.4 ? { groupId: pick(groups).id, botId: "" } : { botId: pick(botIds), botIds: some(botIds) }), sourceThreadId: pick(threadIds), resultsThreadId: pick(threadIds) })) as unknown as Routine[];
      const runs = routines.map((routine) => ({ ...routine, id: `run-${routine.id}`, routineId: routine.id, threadId: pick(threadIds) })) as unknown as RoutineRun[];
      const listed = () => some(names, 0.3).map((name) => ({ name, email: mail(name), lead: next() < 0.3 }));
      let departments = Object.fromEntries(sections.map((section) => [section, listed()]));
      configureDepartmentAccess({ member: () => true, people: () => departments as never });
      const store = {
        bots, groups, bot: (id: string) => bots.find((bot) => bot.id === id) ?? null, group: (id: string) => groups.find((group) => group.id === id) ?? null,
        botByThread: (id: string) => bots.find((bot) => bot.tasks!.some((task) => task.threadId === id)), groupByThread: (id: string) => groups.find((group) => group.tasks!.some((task) => task.threadId === id)),
        patchGroup: (id: string, patch: Partial<GroupRecord>) => { Object.assign(groups.find((group) => group.id === id)!, patch); host.forgetVisibility(); return null; },
      };
      const host = createVisibilityHost({
        store: () => store as never, routines: () => ({ listRoutines: () => routines, listRuns: () => runs }), team: true, threadsReferencing: () => [],
        audiencesFor: (viewer) => ({
          of: (id) => audiences.get(id), readers: (id) => readers.get(id) ?? null, person: viewer.email ? personKey({ id: "", email: viewer.email }) : null,
          routineHome: (routine) => audienceMember(audiences.get(String(routine.sourceThreadId)) ?? "team"), routineWriter: (id) => key(names[Number(id.slice(1)) % names.length]!),
        }),
      });
      for (const group of groups) host.settleRoomFloor(group);

      const everythingFor = (viewer: Viewer) => {
        const visible = host.visibleTo(viewer);
        return JSON.stringify([
          bots.map((bot) => [visible.level(bot.id), host.subjectVisible({ kind: "bot", id: bot.id }, visible), visible.bot(bot.id) && memberBot(bot, visible)]),
          groups.map((group) => host.subjectVisible({ kind: "group", id: group.id }, visible)),
          threadIds.map((id) => [visible.thread(id), visible.hides(id), host.subjectVisible({ kind: "thread", id }, visible)]),
          routines.map((routine) => host.subjectVisible({ kind: "routine", id: routine.id }, visible) && routineForViewer(routine, visible)),
          runs.map((run) => host.subjectVisible({ kind: "routine-run", id: run.id }, visible)),
          visible.sections(sections),
          sections.map((section) => departmentLevel({ section }, viewer.email)),
        ]);
      };
      const streams = [...names.map((name): Viewer => ({ kind: "member", email: mail(name) })), { kind: "member" } as const].map((viewer): MemberStream => ({ viewer, seen: seenBy(host.visibleTo(viewer), bots, groups) }));
      let keep: ReadonlySet<MemberStream> | undefined;
      const sharingChange = createSharingChange({ streams, store: () => store as never, visibleTo: host.visibleTo, forgetVisibility: host.forgetVisibility, audienceChanged: (given) => { keep = given; } });

      const department = pick(sections), one = pick(bots), changed = what.startsWith("a bot") ? [one] : bots.filter((bot) => bot.section === department);
      const before = streams.map((stream) => everythingFor(stream.viewer));
      const settle = sharingChange(what.startsWith("a bot") ? one.id : { department });
      if (what.startsWith("a bot")) Object.assign(one, sharing());
      else departments = { ...departments, [department]: listed() };
      host.forgetVisibility();
      for (const group of groups) if (changed.some((bot) => group.memberIds.includes(bot.id))) host.settleRoomFloor(group);
      for (const stream of streams) stream.seen = seenBy(host.visibleTo(stream.viewer), bots, groups);
      settle();
      const same = streams.filter((stream, index) => everythingFor(stream.viewer) === before[index]);
      expect(streams.filter((stream) => keep?.has(stream)).map((stream) => stream.viewer.email), `team ${seed}`).toEqual(same.map((stream) => stream.viewer.email));
      kept += same.length;
      ended += streams.length - same.length;
    }
    expect(Math.min(kept, ended), "teams of both kinds were made").toBeGreaterThan(200);
  });
});
