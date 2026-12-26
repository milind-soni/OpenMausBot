import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  canCoordinateAcrossDepartments,
  departmentsLinked,
  filterDepartmentMeta,
  normalizeDepartmentCoordination,
  normalizeDepartmentPeople,
  type DepartmentMetaSnapshot,
} from "../shared/departments.ts";
import { frameForMember, sameAudience, VisibleSet } from "./bot-visibility.ts";
import {
  createCrossDepartmentGroup,
  ensureDepartmentDefaultGroup,
  ensureTeamDefaultGroup,
  syncEveryoneWith,
  syncExistingDefaultGroups,
  type DefaultGroupsDeps,
} from "./default-groups.ts";
import {
  changeEmptySection,
  departmentDirectoryPrompt,
  readDepartmentCoordination,
  readDepartmentMembers,
  readDepartmentMeta,
  writeDepartmentCoordination,
  writeDepartmentMembers,
  writeEveryoneRemoved,
  SECTION_CONTEXTS_FILE,
} from "./section-context.ts";
import type { BotRecord, GroupRecord, Store } from "./store.ts";

beforeEach(() => {
  rmSync(SECTION_CONTEXTS_FILE, { force: true });
});

afterEach(() => {
  rmSync(SECTION_CONTEXTS_FILE, { force: true });
});

function fakeBot(overrides: Partial<BotRecord> & { id: string; name: string }): BotRecord {
  return {
    threadId: `thread-${overrides.id}`,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    provider: "anthropic",
    model: "claude",
    ...overrides,
  } as BotRecord;
}

function makeFakeStore(initialBots: BotRecord[], initialSections: string[]) {
  const bots = [...initialBots];
  const groups: GroupRecord[] = [];
  const sections = [...initialSections];
  let seq = 1;
  const store = {
    bots,
    groups,
    sections,
    bot: (id: string) => bots.find((b) => b.id === id),
    group: (id: string) => groups.find((g) => g.id === id),
    createGroup: (
      name: string,
      memberIds: string[],
      dm?: boolean,
      section?: string,
      setup?: { bulletin?: string; defaultResponder?: GroupRecord["defaultResponder"]; completed?: boolean; defaultKind?: GroupRecord["defaultKind"]; crossDepartment?: boolean },
    ) => {
      const id = `grp-${seq++}`;
      const record: GroupRecord = {
        id,
        threadId: `thread-${id}`,
        name,
        memberIds: [...memberIds],
        defaultResponder: setup?.defaultResponder ?? { kind: "mentions" },
        bulletin: setup?.bulletin ?? "",
        unread: false,
        createdAt: Date.now(),
        ...(dm ? { dm: true } : {}),
        ...(section ? { section } : {}),
        ...(setup?.defaultKind ? { defaultKind: setup.defaultKind } : {}),
        ...(setup?.crossDepartment ? { crossDepartment: true } : {}),
      };
      groups.push(record);
      return record;
    },
    patchGroup: (id: string, patch: Partial<GroupRecord>) => {
      const idx = groups.findIndex((g) => g.id === id);
      if (idx === -1) return null;
      groups[idx] = { ...groups[idx], ...patch };
      return groups[idx];
    },
  } as unknown as Store;
  return { store, bots, groups, sections };
}

describe("per-department people & coordination helpers", () => {
  it("normalizes, persists, renames, and cleans up department people", () => {
    const saved = writeDepartmentMembers("Engineering", [
      { name: "Maya Chen", email: "MAYA@acme.com", role: "Tech Lead", lead: true },
      { name: "Maya Duplicate", email: "maya@acme.com", role: "Ignored" },
      { name: "Dev Patel", role: "Backend Engineer" },
      { name: "   " },
    ]);
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ id: "maya@acme.com", name: "Maya Chen", email: "maya@acme.com", role: "Tech Lead", lead: true });
    expect(saved[1]).toMatchObject({ name: "Dev Patel", role: "Backend Engineer" });
    expect(readDepartmentMembers("Engineering")).toEqual(saved);

    // Rename Engineering -> Platform preserves roster
    changeEmptySection("Engineering", "Platform");
    expect(readDepartmentMembers("Engineering")).toEqual([]);
    expect(readDepartmentMembers("Platform")).toEqual(saved);

    // Delete Platform cleans up roster
    changeEmptySection("Platform", null);
    expect(readDepartmentMembers("Platform")).toEqual([]);
  });

  it("enforces inter-department coordination policy (off by default, all, chiefs, links, personal bots stay private)", () => {
    const engLead = fakeBot({ id: "eng-chief", name: "Eng Chief", section: "Engineering", chiefOfStaff: true });
    const engDev = fakeBot({ id: "eng-dev", name: "Eng Dev", section: "Engineering" });
    const desLead = fakeBot({ id: "des-chief", name: "Design Chief", section: "Design", chiefOfStaff: true });
    const desBot = fakeBot({ id: "des-bot", name: "Designer Bot", section: "Design" });
    const salesBot = fakeBot({ id: "sales-bot", name: "Sales Bot", section: "Sales" });
    const personal = fakeBot({ id: "personal", name: "My MausBot", section: "Engineering", defaultBot: { person: "maya@acme.com", at: Date.now() } as BotRecord["defaultBot"] });

    // Off by default
    expect(canCoordinateAcrossDepartments(engLead, desLead, readDepartmentCoordination())).toBe(false);

    // Enabled for all bots
    const allPolicy = writeDepartmentCoordination({ enabled: true, mode: "all" });
    expect(canCoordinateAcrossDepartments(engDev, desBot, allPolicy)).toBe(true);
    expect(canCoordinateAcrossDepartments(engDev, engLead, allPolicy)).toBe(true);
    expect(canCoordinateAcrossDepartments(engDev, fakeBot({ id: "eng-dev-2", name: "Eng Dev 2", section: "Engineering" }), allPolicy), "two non-Chiefs of one department").toBe(false);
    expect(canCoordinateAcrossDepartments(engDev, engLead, { enabled: false, mode: "all" })).toBe(false);
    expect(canCoordinateAcrossDepartments(fakeBot({ id: "g1", name: "G1" }), fakeBot({ id: "g2", name: "G2" }), allPolicy)).toBe(false);
    expect(canCoordinateAcrossDepartments(personal, desBot, allPolicy)).toBe(false); // personal bot never bridged

    // Chiefs-only mode (either side being a chief bridges across departments; two non-chiefs do not)
    const chiefsPolicy = writeDepartmentCoordination({ enabled: true, mode: "chiefs" });
    expect(canCoordinateAcrossDepartments(engLead, desLead, chiefsPolicy)).toBe(true);
    expect(canCoordinateAcrossDepartments(engDev, desBot, chiefsPolicy)).toBe(false);
    expect(canCoordinateAcrossDepartments(engLead, engDev, chiefsPolicy)).toBe(true);

    // Specific links only (Engineering <-> Design, not Sales)
    const linkedPolicy = writeDepartmentCoordination({
      enabled: true,
      mode: "all",
      links: [["Design", "Engineering"]],
    });
    expect(departmentsLinked(linkedPolicy, "Engineering", "Design")).toBe(true);
    expect(departmentsLinked(linkedPolicy, "Engineering", "Sales")).toBe(false);
    expect(canCoordinateAcrossDepartments(engDev, desBot, linkedPolicy)).toBe(true);
    expect(canCoordinateAcrossDepartments(engDev, salesBot, linkedPolicy)).toBe(false);
  });

  it("generates departmentDirectoryPrompt with own people and reachable departments", () => {
    writeDepartmentMembers("Engineering", [{ name: "Maya", role: "Tech Lead", lead: true }]);
    writeDepartmentMembers("Design", [{ name: "Alex", role: "Product Designer" }]);
    writeDepartmentMembers("Sales", [{ name: "Sam", role: "AE" }]);
    writeDepartmentCoordination({ enabled: true, mode: "all", links: [["Engineering", "Design"]] });

    const engBot = fakeBot({ id: "e1", name: "CodeBot", section: "Engineering" });
    const desBot = fakeBot({ id: "d1", name: "FigmaBot", section: "Design" });
    const salesBot = fakeBot({ id: "s1", name: "CrmBot", section: "Sales" });

    const prompt = departmentDirectoryPrompt(engBot, [engBot, desBot], ["Engineering", "Design", "Sales"]);
    expect(prompt).toContain("People in your department (Engineering): Maya (Lead, Tech Lead).");
    expect(prompt).toContain("- Design: people: Alex (Product Designer); bots: FigmaBot");
    expect(prompt).not.toContain("Sales");
    expect(prompt).not.toContain("CrmBot");
    void salesBot;
  });

  it("filters departmentMeta for restricted members", () => {
    const meta: DepartmentMetaSnapshot = {
      members: {
        Engineering: normalizeDepartmentPeople([{ name: "Maya" }]),
        Finance: normalizeDepartmentPeople([{ name: "Pat" }]),
      },
      coordination: normalizeDepartmentCoordination({
        reach: "chiefs",
        enabled: true,
        mode: "all",
        links: [["Engineering", "Finance"], ["Engineering", "Design"]],
      }),
      ruleFloor: "closed",
    };
    const filtered = filterDepartmentMeta(meta, new Set(["Engineering", "Design"]));
    expect(Object.keys(filtered.members)).toEqual(["Engineering"]);
    expect(filtered.coordination.links).toEqual([["Design", "Engineering"]]);
    expect([filtered.coordination.reach, filtered.ruleFloor], "someone who sees some departments sees the team's rule").toEqual(["chiefs", "closed"]);
  });
});

describe("default groups & cross-department sync groups", () => {
  it("materializes department & team default groups idempotently and syncs members on changes", () => {
    const engChief = fakeBot({ id: "eng-chief", name: "Eng Chief", section: "Engineering", chiefOfStaff: true });
    const engDev = fakeBot({ id: "eng-dev", name: "Eng Dev", section: "Engineering" });
    const desBot = fakeBot({ id: "des-bot", name: "Design Bot", section: "Design" });
    const personal = fakeBot({ id: "my-bot", name: "Personal", defaultBot: { person: "maya@acme.com", at: Date.now() } as BotRecord["defaultBot"] });

    const { store, bots } = makeFakeStore([engChief, engDev, desBot, personal], ["Engineering", "Design"]);
    const deps: DefaultGroupsDeps = { store, roomAudienceConflict: () => null };

    const first = ensureDepartmentDefaultGroup(deps, "Engineering");
    expect("group" in first && first.created).toBe(true);
    if (!("group" in first)) throw new Error("expected group");
    expect(first.group.defaultKind).toBe("department");
    expect(first.group.section).toBe("Engineering");
    expect(first.group.memberIds).toEqual(["eng-chief", "eng-dev"]);
    expect(first.group.defaultResponder).toEqual({ kind: "member", botId: "eng-chief" });

    // Second call returns existing group without recreating
    const second = ensureDepartmentDefaultGroup(deps, "Engineering");
    expect("group" in second && second.created).toBe(false);
    if ("group" in second) expect(second.group.id).toBe(first.group.id);

    // Adding a new bot to Engineering auto-syncs into the default group
    bots.push(fakeBot({ id: "eng-qa", name: "QA Bot", section: "Engineering" }));
    syncExistingDefaultGroups(deps, "Engineering");
    expect(store.group(first.group.id)?.memberIds).toEqual(["eng-chief", "eng-dev", "eng-qa"]);

    // The "Everyone" default group excludes personal bots and includes team bots across departments
    const hub = ensureTeamDefaultGroup(deps);
    expect("group" in hub && hub.created).toBe(true);
    if ("group" in hub) {
      expect(hub.group.defaultKind).toBe("team");
      expect(hub.group.name).toBe("Everyone");
      expect(hub.group.memberIds).toEqual(["eng-chief", "eng-dev", "des-bot", "eng-qa"]);
    }
  });

  it("seats in Everyone only bots everyone can see, whatever a department's bots are shared with", () => {
    writeDepartmentMembers("Marketing", [{ name: "Mira", email: "mira@acme.com", lead: true }]);
    const atlas = fakeBot({ id: "atlas", name: "Atlas", section: "Engineering", chiefOfStaff: true, visibility: "everyone" });
    const forge = fakeBot({ id: "forge", name: "Forge", section: "Engineering", visibility: { people: ["theo@acme.com"] } });
    const echo = fakeBot({ id: "echo", name: "Echo", section: "Marketing", visibility: "admins" });
    const quill = fakeBot({ id: "quill", name: "Quill", section: "Marketing", visibility: "admins" });
    const helper = fakeBot({ id: "helper", name: "Helper", section: "Support" });
    const { store } = makeFakeStore([atlas, forge, echo, quill, helper], ["Engineering", "Marketing", "Support"]);
    const hub = ensureTeamDefaultGroup({ store, roomAudienceConflict: () => "never asked" });
    if (!("group" in hub)) throw new Error(hub.error);
    expect(hub.group.memberIds).toEqual(["atlas", "helper"]);
    expect(hub.group.audienceFloor).toBeUndefined();
    expect(hub.group.crossDepartment).toBeFalsy();
    expect(hub.group.defaultResponder).toEqual({ kind: "member", botId: "atlas" });
    const sam = new VisibleSet([atlas, forge, echo, quill, helper] as never, [hub.group] as never, { kind: "member", email: "sam@acme.com" });
    expect(sam.group(hub.group.id)).toBe(true);
  });

  it("lets the bots of a team's own group speak only when called, and leaves a group that exists as it is", () => {
    const chief = fakeBot({ id: "chief", name: "Chief", chiefOfStaff: true }), atlas = fakeBot({ id: "atlas", name: "Atlas" }), sage = fakeBot({ id: "sage", name: "Sage" });
    const { store, bots } = makeFakeStore([chief, atlas, sage], []);
    const solo: DefaultGroupsDeps = { store, roomAudienceConflict: () => null }, team = { ...solo, answersWhenCalled: () => true };
    const hub = ensureTeamDefaultGroup(solo);
    if (!("group" in hub)) throw new Error(hub.error);
    syncExistingDefaultGroups(team);
    expect(store.group(hub.group.id)?.defaultResponder).toEqual({ kind: "member", botId: "chief" });
    bots.splice(0, 1);
    syncExistingDefaultGroups(team);
    expect(store.group(hub.group.id), "its leader left").toMatchObject({ memberIds: ["atlas", "sage"], defaultResponder: { kind: "mentions" } });

    const fresh = ensureTeamDefaultGroup({ ...team, store: makeFakeStore([chief, atlas], []).store });
    if (!("group" in fresh)) throw new Error(fresh.error);
    expect(fresh.group, "the Chief nobody has written to waits outside").toMatchObject({ memberIds: ["atlas"], defaultResponder: { kind: "mentions" } });
  });

  it("seats every bot open to the team where bots answer only when called, and follows what each is shared with", () => {
    const many = Array.from({ length: 12 }, (_, at) => fakeBot({ id: `bot-${at}`, name: `Bot ${at}` }));
    const { store, bots } = makeFakeStore([...many], []);
    const team: DefaultGroupsDeps = { store, roomAudienceConflict: () => null, answersWhenCalled: () => true };
    const few = ensureTeamDefaultGroup({ ...team, answersWhenCalled: () => false, store: makeFakeStore([...many], []).store });
    expect("group" in few && few.group.memberIds, "elsewhere a big team's group stays small").toHaveLength(2);
    const hub = ensureTeamDefaultGroup(team);
    if (!("group" in hub)) throw new Error(hub.error);
    const seated = () => store.group(hub.group.id)!.memberIds;
    expect(seated()).toEqual(many.map((bot) => bot.id));

    const helpdesk = fakeBot({ id: "helpdesk", name: "Helpdesk", visibility: "admins" });
    bots.push(helpdesk);
    syncEveryoneWith(team, helpdesk);
    expect(seated(), "not shared yet").not.toContain("helpdesk");
    helpdesk.visibility = "everyone";
    syncEveryoneWith({ ...team, answersWhenCalled: () => false }, helpdesk);
    expect(seated(), "the earlier layout picks its own few").not.toContain("helpdesk");
    syncEveryoneWith(team, helpdesk);
    expect(seated()).toContain("helpdesk");
    helpdesk.visibility = "admins";
    syncEveryoneWith(team, helpdesk);
    expect(seated()).not.toContain("helpdesk");
  });

  it("opens no Everyone because a bot changed", () => {
    const atlas = fakeBot({ id: "atlas", name: "Atlas" });
    const { store } = makeFakeStore([atlas], []);
    syncEveryoneWith({ store, roomAudienceConflict: () => null, answersWhenCalled: () => true }, atlas);
    expect(store.groups).toEqual([]);
  });

  it("seats a team's first Chief once somebody has written to it", () => {
    const chief = fakeBot({ id: "chief", name: "Chief", chiefOfStaff: true, tasks: [{ threadId: "t1", title: "New chat", createdAt: 1, updatedAt: 1 }] as never });
    const { store } = makeFakeStore([chief], []);
    const team: DefaultGroupsDeps = { store, roomAudienceConflict: () => null, answersWhenCalled: () => true };
    const hub = ensureTeamDefaultGroup(team);
    if (!("group" in hub)) throw new Error(hub.error);
    expect(hub.group.memberIds).toEqual([]);
    chief.tasks![0]!.askedAt = 2;
    syncEveryoneWith(team, chief);
    expect(store.group(hub.group.id)?.memberIds).toEqual(["chief"]);
  });

  it("remembers a deleted Everyone until someone opens it again on purpose", () => {
    const atlas = fakeBot({ id: "atlas", name: "Atlas", section: "Engineering", chiefOfStaff: true, visibility: "everyone" });
    const helper = fakeBot({ id: "helper", name: "Helper", section: "Support" });
    const { store } = makeFakeStore([atlas, helper], ["Engineering", "Support"]);
    expect(readDepartmentMeta().everyoneRemoved).toBeUndefined();

    expect(writeEveryoneRemoved(true)).toBe(true);
    expect(writeEveryoneRemoved(true)).toBe(false);
    expect(readDepartmentMeta().everyoneRemoved).toBe(true);
    expect(readDepartmentMeta(["Engineering"]).everyoneRemoved).toBe(true);

    // Opening a department's own room, new or existing, leaves the team's choice alone.
    for (let i = 0; i < 2; i++) expect("group" in ensureDepartmentDefaultGroup({ store, roomAudienceConflict: () => null }, "Engineering")).toBe(true);
    expect(readDepartmentMeta().everyoneRemoved).toBe(true);

    syncExistingDefaultGroups({ store, roomAudienceConflict: () => null });
    expect(store.groups.some((group) => group.defaultKind === "team")).toBe(false);
    expect(readDepartmentMeta().everyoneRemoved).toBe(true);

    let restored = 0;
    const hub = ensureTeamDefaultGroup({ store, roomAudienceConflict: () => null, everyoneRestored: () => { restored += 1; } });
    if (!("group" in hub)) throw new Error(hub.error);
    expect(hub.created).toBe(true);
    expect(restored).toBe(1);
    expect(readDepartmentMeta().everyoneRemoved).toBeUndefined();

    ensureTeamDefaultGroup({ store, roomAudienceConflict: () => null, everyoneRestored: () => { restored += 1; } });
    expect(restored).toBe(1);
  });

  it("is a room for people alone when no bot is everyone's, and everyone still sees it", () => {
    const echo = fakeBot({ id: "echo", name: "Echo", section: "Marketing", visibility: { people: ["mira@acme.com"] } });
    const { store } = makeFakeStore([echo], ["Marketing"]);
    const hub = ensureTeamDefaultGroup({ store, roomAudienceConflict: () => null });
    if (!("group" in hub)) throw new Error(hub.error);
    expect(hub.group.memberIds).toEqual([]);
    expect(hub.group.defaultResponder).toEqual({ kind: "mentions" });
    const other = { ...hub.group, id: "other", defaultKind: undefined };
    const sam = new VisibleSet([echo] as never, [hub.group, other] as never, { kind: "member", email: "sam@acme.com" });
    expect(sam.group(hub.group.id)).toBe(true);
    expect(sam.group("other"), "only Everyone").toBe(false);
  });

  it("never widens an Everyone an older server narrowed: it keeps its audience and threads under another name, and a new Everyone opens", () => {
    const echo = fakeBot({ id: "echo", name: "Echo", section: "Marketing", visibility: { people: ["mira@acme.com"] } });
    const atlas = fakeBot({ id: "atlas", name: "Atlas", section: "Engineering", chiefOfStaff: true });
    const { store } = makeFakeStore([echo, atlas], ["Marketing", "Engineering"]);
    const narrowed = store.createGroup("Everyone", ["echo"], false, undefined, { defaultKind: "team", defaultResponder: { kind: "member", botId: "echo" } });
    const tasks = [{ threadId: narrowed.threadId, title: "Pricing launch", createdAt: 1, updatedAt: 1 }];
    store.patchGroup(narrowed.id, { audienceFloor: { people: ["mira@acme.com"] }, tasks } as never);
    syncExistingDefaultGroups({ store, roomAudienceConflict: () => null });
    const kept = store.group(narrowed.id)!;
    expect(kept).toMatchObject({ name: "Everyone (earlier)", memberIds: ["echo"], audienceFloor: { people: ["mira@acme.com"] }, tasks });
    expect(kept.defaultKind).toBeUndefined();
    const fresh = store.groups.filter((group) => group.defaultKind === "team");
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ name: "Everyone", memberIds: ["atlas"], defaultResponder: { kind: "member", botId: "atlas" } });
    expect(fresh[0]!.audienceFloor).toBeUndefined();
  });

  it("keeps a cross-department Everyone of restricted bots to the people it had, and opens a new Everyone", () => {
    const echo = fakeBot({ id: "echo", name: "Echo", section: "Marketing", visibility: { people: ["mira@acme.com"] } });
    const forge = fakeBot({ id: "forge", name: "Forge", section: "Engineering", visibility: { people: ["theo@acme.com"] } });
    const { store } = makeFakeStore([echo, forge], ["Marketing", "Engineering"]);
    const old = store.createGroup("Everyone", ["echo", "forge"], false, undefined, { defaultKind: "team", crossDepartment: true, defaultResponder: { kind: "member", botId: "echo" } });
    syncExistingDefaultGroups({ store, roomAudienceConflict: () => null });
    expect(store.group(old.id)).toMatchObject({ name: "Everyone (earlier)", memberIds: ["echo", "forge"], crossDepartment: true });
    expect(store.groups.filter((group) => group.defaultKind === "team").map((group) => [group.name, group.memberIds])).toEqual([["Everyone", []]]);
  });

  it("creates cross-department sync groups with mixed audiences only when coordination is enabled", () => {
    const engBot = fakeBot({ id: "eng-1", name: "Eng Bot", section: "Engineering", visibility: { people: ["eng@acme.com"] } });
    const desBot = fakeBot({ id: "des-1", name: "Design Bot", section: "Design", visibility: { people: ["des@acme.com"] } });
    const { store } = makeFakeStore([engBot, desBot], ["Engineering", "Design"]);

    const roomAudienceConflict = (memberIds: string[]) => {
      const coordination = readDepartmentCoordination();
      const members = memberIds.map((id) => store.bot(id)).filter((b): b is BotRecord => Boolean(b));
      for (const a of members) {
        const bad = members.find((b) => b.id !== a.id && !sameAudience(a.visibility, b.visibility) && !canCoordinateAcrossDepartments(a, b, coordination));
        if (bad) return "Bots in one room must be visible to the same people.";
      }
      return null;
    };

    const deps: DefaultGroupsDeps = { store, roomAudienceConflict };

    // Blocked while coordination is off
    const blocked = createCrossDepartmentGroup(deps, { sections: ["Engineering", "Design"] });
    expect("error" in blocked).toBe(true);

    // Allowed once inter-department coordination is enabled
    writeDepartmentCoordination({ enabled: true, mode: "all" });
    const created = createCrossDepartmentGroup(deps, { sections: ["Engineering", "Design"] });
    expect("group" in created).toBe(true);
    if ("group" in created) {
      expect(created.group.crossDepartment).toBe(true);
      expect(created.group.name).toBe("Engineering ↔ Design");
      expect(created.group.memberIds).toEqual(["eng-1", "des-1"]);
    }
  });
});

describe("cross-department visibility & SSE frame filtering", () => {
  it("allows a member to see a crossDepartment room if they can see at least one bot in it, while keeping normal rooms strict", () => {
    const bots = [
      { id: "eng-1", threadId: "tb-eng-1", section: "Engineering", visibility: { people: ["eng@acme.com"] } },
      { id: "des-1", threadId: "tb-des-1", section: "Design", visibility: { people: ["des@acme.com"] } },
    ];
    const groups = [
      { id: "strict-room", threadId: "t-strict", memberIds: ["eng-1", "des-1"], crossDepartment: false },
      { id: "sync-room", threadId: "t-sync", memberIds: ["eng-1", "des-1"], crossDepartment: true },
    ];
    const engVisible = new VisibleSet(bots, groups, { kind: "member", email: "eng@acme.com" });
    expect(engVisible.group("strict-room")).toBe(false);
    expect(engVisible.group("sync-room")).toBe(true);

    const outsiderVisible = new VisibleSet(bots, groups, { kind: "member", email: "outsider@acme.com" });
    expect(outsiderVisible.group("sync-room")).toBe(false);

    // departmentMeta SSE frame only exposes visible sections to restricted member
    const meta = readDepartmentMeta();
    const frame = frameForMember(
      {
        kind: "departmentMeta",
        departmentMeta: {
          ...meta,
          members: {
            Engineering: normalizeDepartmentPeople([{ name: "Maya" }]),
            Design: normalizeDepartmentPeople([{ name: "Alex" }]),
          },
        },
      },
      { visible: engVisible, webhook: () => undefined, freshBot: () => undefined, freshGroup: () => undefined },
      { bots: new Set(), groups: new Set() },
    );
    expect(frame?.kind).toBe("departmentMeta");
    const filteredMeta = frame?.departmentMeta as DepartmentMetaSnapshot | undefined;
    expect(Object.keys(filteredMeta?.members ?? {})).toEqual(["Engineering"]);
  });
});
