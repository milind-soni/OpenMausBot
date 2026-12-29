import { afterEach, describe, expect, it } from "vitest";

import type { TeamCoordinationRules } from "../shared/department-reach.ts";
import { normalizeDepartmentCoordination, type DepartmentCoordination, type DepartmentReach } from "../shared/departments.ts";
import { chiefOfStaffPrompt } from "./chief-of-staff.ts";
import { createDepartmentWall, type WallBot } from "./department-wall.ts";
import { canReach, peerRosterPrompt, reachablePeers, reachRefusal, refusalReason, setDepartmentWall, teamRuleRefusal, type RosterMember } from "./peer-roster.ts";

const atlas = { id: "atlas-0001", name: "Atlas", section: "Engineering", chiefOfStaff: true };
const scout = { id: "scout-0001", name: "Scout", section: "Engineering" };
const mira = { id: "mira-0001", name: "Mira", section: "Engineering" };
const sage = { id: "sage-0001", name: "Sage", section: "Research", chiefOfStaff: true };
const finder = { id: "finder-0001", name: "Finder", section: "Research" };
const helper = { id: "helper-0001", name: "Helper" };
const bots: (WallBot & RosterMember)[] = [atlas, scout, mira, sage, finder, helper];

const COORDINATING: DepartmentCoordination = { reach: "chiefs", coordinator: true, enabled: false, mode: "all" };

function wall(coordination: DepartmentCoordination, rules: TeamCoordinationRules | null = null, team: (WallBot & RosterMember)[] = bots) {
  const host = createDepartmentWall({ bots: () => team, coordination: () => coordination, rules: () => rules });
  setDepartmentWall(host);
  return host;
}

const reached = (from: WallBot & RosterMember, team = bots) => reachablePeers(team, from).map((bot) => bot.name);

afterEach(() => setDepartmentWall(null));

describe("the Chief coordinating", () => {
  it("lets a bot reach only Chiefs, and a Chief reach what the department rule gives it", () => {
    wall(COORDINATING);
    expect(Object.fromEntries(bots.map((bot) => [bot.name, reached(bot)]))).toEqual({
      Atlas: ["Scout", "Mira", "Helper", "Sage"],
      Scout: ["Atlas"],
      Mira: ["Atlas"],
      Sage: ["Finder", "Helper", "Atlas"],
      Finder: ["Sage"],
      Helper: ["Atlas", "Sage"],
    });
  });

  it("refuses two bots of one department and names the Chief to hand it to", () => {
    wall(COORDINATING);
    expect(canReach(scout, mira)).toBe(false);
    expect(reachRefusal(scout, mira)).toBe("Mira isn't a Chief, and on this team bots hand work only to a Chief, so nothing was sent. Hand it to Atlas instead and say what you need from Mira; Atlas assigns it.");
    expect(refusalReason(scout, mira)).toBe("department");
    expect(teamRuleRefusal(scout, mira), "a room the person makes is not limited by it").toBeNull();
  });

  it("holds outside any department, counts a person's own MausBot as a Chief, and says when there is no Chief", () => {
    const maus = { id: "maus-0001", name: "MausBot", defaultBot: {} };
    const plain = { id: "plain-0001", name: "Plain" };
    wall({ ...COORDINATING, reach: "open" }, null, [maus, helper, plain]);
    expect([canReach(helper, plain), canReach(helper, maus), canReach(maus, plain)]).toEqual([false, true, true]);
    expect(reachRefusal(helper, plain)).toContain("Hand it to MausBot instead");
    wall({ ...COORDINATING, reach: "open" }, null, [helper, plain]);
    expect(reachRefusal(helper, plain)).toContain("This team has no Chief of Staff to pass work through");
  });

  it("never lets through a hand-off the department rule or the team's rules refuse, and is not opened by \"also works with\"", () => {
    for (const reach of ["open", "chiefs", "closed"] as DepartmentReach[]) {
      wall({ reach, enabled: false, mode: "all" });
      const before = bots.flatMap((from) => bots.filter((target) => target.id !== from.id && !canReach(from, target)).map((target) => [from, target] as const));
      wall({ ...COORDINATING, reach });
      for (const [from, target] of before) expect(canReach(from, target), `${reach}: ${from.name} > ${target.name}`).toBe(false);
    }
    wall(COORDINATING, { bots: { [scout.id]: { never: [atlas.id] } } });
    expect([canReach(scout, atlas), refusalReason(scout, atlas)]).toEqual([false, "rules"]);
    const host = wall(COORDINATING, { bots: { [scout.id]: { also: [mira.id, finder.id] } } });
    expect([canReach(scout, mira), canReach(scout, finder), host.allowsByDepartment(scout, mira)]).toEqual([false, false, false]);
  });

  it("tells a bot to go through its Chief and a Chief to give out work, and changes no prompt while it is off", () => {
    const off = { reach: "chiefs", enabled: false, mode: "all" } as const;
    wall(off);
    const before = { peer: peerRosterPrompt([atlas], scout).rules, chief: chiefOfStaffPrompt(atlas.id, bots, true).rules, line: createDepartmentWall({ bots: () => bots, coordination: () => off }).prompt(scout) };
    expect(before.peer).toContain("You can reach every other bot");
    expect(before.chief).toContain("Do the work yourself");

    const host = wall(COORDINATING);
    expect(host.prompt(scout)).toContain("On this team bots hand work only to a Chief: when you need another bot's work, tell Atlas what you need.");
    expect(host.prompt(scout)).toContain(before.line);
    expect(host.prompt(atlas)).not.toContain("hand work only to a Chief");
    expect(peerRosterPrompt([atlas], scout).rules).toContain("the only bots you can reach are the Chiefs");
    expect(peerRosterPrompt([atlas], scout).rules).not.toContain("You can reach every other bot");
    const chief = chiefOfStaffPrompt(atlas.id, bots, true).rules;
    expect(chief).toContain("Do not do a teammate's work yourself");
    expect(chief).not.toContain("Do the work yourself");
    expect(chief).not.toContain("do the part that is yours");
    expect(chiefOfStaffPrompt(atlas.id, bots, false).rules, "a Chief that cannot reach teammates keeps working").toContain("Do the work yourself");

    wall(off);
    expect([peerRosterPrompt([atlas], scout).rules, chiefOfStaffPrompt(atlas.id, bots, true).rules]).toEqual([before.peer, before.chief]);
  });

  it("is kept only while it is on", () => {
    expect(normalizeDepartmentCoordination(COORDINATING)).toEqual(COORDINATING);
    expect(normalizeDepartmentCoordination({ ...COORDINATING, coordinator: false })).toEqual({ reach: "chiefs", enabled: false, mode: "all" });
    expect(normalizeDepartmentCoordination({ ...COORDINATING, coordinator: "yes" as unknown as boolean })).not.toHaveProperty("coordinator");
  });
});
