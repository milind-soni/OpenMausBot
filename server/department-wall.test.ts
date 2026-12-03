import { afterEach, describe, expect, it, vi } from "vitest";

import type { DepartmentCoordination } from "../shared/departments.ts";
import { firstDepartmentReach, startDepartmentWall, type WallBot } from "./department-wall.ts";
import { canManage, canReach, reachablePeers, reachRefusal, resolveTeammate, setDepartmentWall, type RosterMember } from "./peer-roster.ts";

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

afterEach(() => setDepartmentWall(null));

describe("a Team Cloud's first department rule", () => {
  it("keeps a team that already has departments open, and starts a new one through Chiefs", () => {
    expect(firstDepartmentReach({ enabled: false, mode: "all" }, ["Engineering"])).toBe("open");
    expect(firstDepartmentReach({ enabled: false, mode: "all" }, [])).toBe("chiefs");
    expect(firstDepartmentReach({ reach: "closed", enabled: false, mode: "all" }, [])).toBeNull();
  });

  it("is saved once on a Team Cloud, keeping the different-people bridge as it was, and never off one", () => {
    const team = start({ enabled: true, mode: "chiefs", links: [["Engineering", "Research"]] }, true, []);
    expect(team.save).toHaveBeenCalledWith({ reach: "chiefs", enabled: true, mode: "chiefs", links: [["Engineering", "Research"]] });
    const solo = start({ enabled: false, mode: "all" }, false, []);
    expect(solo.save).not.toHaveBeenCalled();
    expect(solo.host.reach()).toBe("open");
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
});
