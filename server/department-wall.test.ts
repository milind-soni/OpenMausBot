import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamCoordinationRules } from "../shared/department-reach.ts";
import type { DepartmentCoordination } from "../shared/departments.ts";
import { createDepartmentWall, firstDepartmentReach, startDepartmentWall, teamRosterOf, type WallBot } from "./department-wall.ts";
import { canManage, canReach, reachablePeers, reachRefusal, refusalReason, resolveTeammate, setDepartmentWall, teamRuleRefusal, type RosterMember } from "./peer-roster.ts";
import { setTeamCoordinationRules, teamCoordinationRules } from "./team-coordination-rules.ts";

const atlas = { id: "atlas-0001", name: "Atlas", section: "Engineering", chiefOfStaff: true };
const scout = { id: "scout-0001", name: "Scout", section: "Engineering" };
const sage = { id: "sage-0001", name: "Sage", section: "Research", chiefOfStaff: true };
const finder = { id: "finder-0001", name: "Finder", section: "Research" };
const helper = { id: "helper-0001", name: "Helper" };
const bots: (WallBot & RosterMember)[] = [atlas, scout, sage, finder, helper];

function start(coordination: DepartmentCoordination, teamCloud = true, departments = ["Engineering", "Research"]) {
  let saved = coordination;
  const save = vi.fn((next: DepartmentCoordination) => { saved = next; });
  const host = startDepartmentWall({ bots: () => bots, coordination: () => saved, save, departments: () => departments, teamCloud });
  return { host, save };
}

afterEach(() => { setDepartmentWall(null); setTeamCoordinationRules({ rules: null, fresh: () => false }); });

function ruled(own: DepartmentCoordination, rules: TeamCoordinationRules) {
  const host = createDepartmentWall({ bots: () => bots, coordination: () => own, rules: () => rules });
  setDepartmentWall(host);
  return host;
}

describe("a Team Cloud's first department rule", () => {
  it("keeps a team that already has departments open, and starts a new one through Chiefs", () => {
    expect(firstDepartmentReach({ enabled: false, mode: "all" }, ["Engineering"])).toBe("open");
    expect(firstDepartmentReach({ enabled: false, mode: "all" }, [])).toBe("chiefs");
    expect(firstDepartmentReach({ reach: "closed", enabled: false, mode: "all" }, [])).toBeNull();
  });

  it("isolates projects by default off a Team Cloud unless cross-department collaboration was enabled", () => {
    expect(firstDepartmentReach({ enabled: false, mode: "all" }, ["Engineering"], false)).toBe("closed");
    expect(firstDepartmentReach({ enabled: true, mode: "all" }, [], false)).toBe("open");
    expect(firstDepartmentReach({ enabled: false, mode: "all", links: [["Engineering", "Research"]] }, [], false)).toBe("open");
    expect(firstDepartmentReach({ reach: "open", enabled: false, mode: "all" }, [], false)).toBeNull();
  });

  it("is saved once on a Team Cloud, keeping the different-people bridge as it was, and isolates local workspaces", () => {
    const team = start({ enabled: true, mode: "chiefs", links: [["Engineering", "Research"]] }, true, []);
    expect(team.save).toHaveBeenCalledWith({ reach: "chiefs", enabled: true, mode: "chiefs", links: [["Engineering", "Research"]] });
    const solo = start({ enabled: false, mode: "all" }, false, []);
    expect(solo.save).toHaveBeenCalledWith({ reach: "closed", enabled: false, mode: "all" });
    expect(solo.host.reach()).toBe("closed");
    const bridge = start({ enabled: true, mode: "all" }, false, []);
    expect(bridge.save).toHaveBeenCalledWith({ reach: "open", enabled: true, mode: "all" });
    expect(bridge.host.reach()).toBe("open");
  });
});

describe("reach under the department rule", () => {
  it("shows a specialist only its department and the bots outside any department, and refuses the rest by naming its Chief", () => {
    start({ reach: "chiefs", enabled: false, mode: "all" });
    expect(reachablePeers(bots, scout).map((bot) => bot.name)).toEqual(["Atlas", "Helper"]);
    expect(reachablePeers(bots, atlas).map((bot) => bot.name)).toEqual(["Scout", "Helper", "Sage"]);
    expect(canReach(scout, finder)).toBe(false);
    expect(reachRefusal(scout, finder)).toContain("Hand it to Atlas instead, who is in charge of Engineering");
    expect(resolveTeammate(bots, scout, "Finder")).toEqual({ error: expect.stringContaining("Hand it to Atlas instead") });
  });

  it("gives a Chief no authority over another department's Chief by reaching it", () => {
    start({ reach: "chiefs", enabled: false, mode: "all" });
    expect(canReach(atlas, sage)).toBe(true);
    expect(canManage(atlas, sage)).toBe(false);
  });

  it("is the team as it was while departments are open", () => {
    start({ reach: "open", enabled: false, mode: "all" });
    expect(canReach(scout, finder)).toBe(true);
    expect(reachRefusal(scout, finder)).toBeNull();
  });

  it("keeps departments apart by default on a local workspace while leaving them open once permitted", () => {
    start({ enabled: false, mode: "all" }, false);
    expect(canReach(scout, finder)).toBe(false);
    expect(reachRefusal(scout, finder)).toContain("departments don't hand work to each other");
    expect(canReach(scout, atlas), "same department").toBe(true);
    expect(canReach(scout, helper), "a bot outside any department keeps the existing exemption").toBe(true);
    start({ reach: "open", enabled: false, mode: "all" }, false);
    expect(canReach(scout, finder)).toBe(true);
  });
});

describe("the team's own rules from its admin portal", () => {
  it("runs the stricter of the app's choice and the portal's floor", () => {
    const host = ruled({ reach: "open", enabled: false, mode: "all" }, { reach: "chiefs" });
    expect([host.reach(), host.floor()]).toEqual(["chiefs", "chiefs"]);
    expect(canReach(scout, finder)).toBe(false);
    expect(ruled({ reach: "closed", enabled: false, mode: "all" }, { reach: "chiefs" }).reach()).toBe("closed");
  });

  it("lets a bot past the department rule to the bots it also works with, one way, and never across the bridge", () => {
    const host = ruled({ reach: "closed", enabled: false, mode: "all" }, { bots: { [scout.id]: { also: [finder.id] } } });
    expect(canReach(scout, finder)).toBe(true);
    expect(reachRefusal(scout, finder)).toBeNull();
    expect(canReach(finder, scout)).toBe(false);
    expect(host.allowsByDepartment(scout, finder)).toBe(false);
  });

  it("blocks one way between departments, Chiefs included, and the block beats an exception", () => {
    ruled({ reach: "open", enabled: false, mode: "all" }, { blocked: [["Research", "Engineering"]], bots: { [finder.id]: { also: [scout.id] } } });
    expect(canReach(sage, atlas)).toBe(false);
    expect(canReach(finder, scout)).toBe(false);
    expect(canReach(scout, finder)).toBe(true);
    expect(reachRefusal(sage, atlas)).toContain("your team's rules keep Research from handing work to Engineering");
    expect(refusalReason(sage, atlas)).toBe("rules");
  });

  it("holds a bot's only and never lists everywhere, in its own department and in a room, where the department rule doesn't", () => {
    ruled({ reach: "open", enabled: false, mode: "all" }, { bots: { [scout.id]: { never: [atlas.id] }, [finder.id]: { only: [sage.id] } } });
    expect(canReach(scout, atlas)).toBe(false);
    expect(teamRuleRefusal(scout, atlas)).toContain("keep Scout from handing work to Atlas");
    expect(canReach(finder, sage)).toBe(true);
    expect(canReach(finder, helper)).toBe(false);
    expect(teamRuleRefusal(finder, helper)).toContain("only to the bots they name");
    expect(teamRuleRefusal(scout, sage)).toBeNull();
  });

  it("tells the people watching which rule refused a hand-off", () => {
    ruled({ reach: "chiefs", enabled: false, mode: "all" }, {});
    expect(refusalReason(scout, finder)).toBe("department");
    expect(refusalReason({ ...scout, visibility: { people: ["a@acme.test"] } } as never, { ...finder, visibility: { people: ["b@acme.test"] } } as never)).toBe("apart");
  });

  it("drops every exception while the portal hasn't confirmed the rules lately, keeping what restricts", () => {
    let fresh = true;
    const rules: TeamCoordinationRules = { reach: "chiefs", bots: { [scout.id]: { also: [finder.id], never: [atlas.id] } } };
    setTeamCoordinationRules({ rules, fresh: () => fresh });
    expect(teamCoordinationRules()).toEqual(rules);
    fresh = false;
    expect(teamCoordinationRules()).toEqual({ reach: "chiefs", bots: { [scout.id]: { never: [atlas.id] } } });
  });

  it("reports names only: no hidden bot, no person's own MausBot, nobody who made one", () => {
    const roster = teamRosterOf([...bots, { id: "own-1", name: "MausBot", defaultBot: true, createdBy: "a@acme.test" } as never, { id: "gone-1", name: "Gone", hidden: true }], ["Engineering", " Research "]);
    expect(roster.departments).toEqual(["Engineering", "Research"]);
    expect(roster.bots.map((bot) => bot.id)).toEqual(bots.map((bot) => bot.id));
    expect(roster.bots.find((bot) => bot.id === atlas.id)).toEqual({ id: atlas.id, name: "Atlas", department: "Engineering", chief: true });
  });
});
