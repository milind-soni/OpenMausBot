import { afterEach, describe, expect, it } from "vitest";

import type { TeamCoordinationRules } from "../shared/department-reach.ts";
import { normalizeDepartmentCoordination, type DepartmentCoordination } from "../shared/departments.ts";
import { chiefOfStaffPrompt } from "./chief-of-staff.ts";
import { createDepartmentWall, type WallBot } from "./department-wall.ts";
import { canReach, peerRosterPrompt, reachablePeers, reachRefusal, refusalReason, setDepartmentWall, type RosterMember } from "./peer-roster.ts";

const atlas = { id: "atlas-0001", name: "Atlas", section: "Engineering", chiefOfStaff: true };
const scout = { id: "scout-0001", name: "Scout", section: "Engineering" };
const mira = { id: "mira-0001", name: "Mira", section: "Engineering" };
const sage = { id: "sage-0001", name: "Sage", section: "Research", chiefOfStaff: true };
const finder = { id: "finder-0001", name: "Finder", section: "Research" };
const helper = { id: "helper-0001", name: "Helper" };
const bots: (WallBot & RosterMember)[] = [atlas, scout, mira, sage, finder, helper];

function wall(coordination: DepartmentCoordination, rules: TeamCoordinationRules | null = null, team: (WallBot & RosterMember)[] = bots) {
  const host = createDepartmentWall({ bots: () => team, coordination: () => coordination, rules: () => rules });
  setDepartmentWall(host);
  return host;
}

/** Who each bot reaches, and the words every refused hand-off gets. */
function answers(coordination: DepartmentCoordination): string {
  wall(coordination);
  return bots.flatMap((from) => [
    `${from.name} reaches ${reachablePeers(bots, from).map((bot) => bot.name).join(", ") || "nobody"}`,
    ...bots.filter((target) => target.id !== from.id).flatMap((target) => {
      const refusal = reachRefusal(from, target);
      return refusal ? [`  ${from.name} > ${target.name}: ${refusal}`] : [];
    }),
  ]).join("\n");
}

afterEach(() => setDepartmentWall(null));

describe("the three department rules without a coordinating Chief", () => {
  it("All bots", () => {
    expect(answers({ reach: "open", enabled: false, mode: "all" })).toMatchInlineSnapshot(`
      "Atlas reaches Scout, Mira, Helper, Sage, Finder
      Scout reaches Atlas, Mira, Helper, Sage, Finder
      Mira reaches Atlas, Scout, Helper, Sage, Finder
      Sage reaches Finder, Helper, Atlas, Scout, Mira
      Finder reaches Sage, Helper, Atlas, Scout, Mira
      Helper reaches Atlas, Scout, Mira, Sage, Finder"
    `);
    expect(answers({ enabled: false, mode: "all" })).toBe(answers({ reach: "open", enabled: false, mode: "all" }));
  });

  it("Only through Chiefs", () => {
    expect(answers({ reach: "chiefs", enabled: false, mode: "all" })).toMatchInlineSnapshot(`
      "Atlas reaches Scout, Mira, Helper, Sage
        Atlas > Finder: Finder is in Research, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Sage instead, who is in charge of Research, and say what you need from Research.
      Scout reaches Atlas, Mira, Helper
        Scout > Sage: Sage is in Research, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Atlas instead, who is in charge of Engineering, and say what you need from Research.
        Scout > Finder: Finder is in Research, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Atlas instead, who is in charge of Engineering, and say what you need from Research.
      Mira reaches Atlas, Scout, Helper
        Mira > Sage: Sage is in Research, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Atlas instead, who is in charge of Engineering, and say what you need from Research.
        Mira > Finder: Finder is in Research, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Atlas instead, who is in charge of Engineering, and say what you need from Research.
      Sage reaches Finder, Helper, Atlas
        Sage > Scout: Scout is in Engineering, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Atlas instead, who is in charge of Engineering, and say what you need from Engineering.
        Sage > Mira: Mira is in Engineering, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Atlas instead, who is in charge of Engineering, and say what you need from Engineering.
      Finder reaches Sage, Helper
        Finder > Atlas: Atlas is in Engineering, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Sage instead, who is in charge of Research, and say what you need from Engineering.
        Finder > Scout: Scout is in Engineering, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Sage instead, who is in charge of Research, and say what you need from Engineering.
        Finder > Mira: Mira is in Engineering, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Sage instead, who is in charge of Research, and say what you need from Engineering.
      Helper reaches Atlas, Scout, Mira, Sage, Finder"
    `);
  });

  it("Not at all", () => {
    expect(answers({ reach: "closed", enabled: false, mode: "all" })).toMatchInlineSnapshot(`
      "Atlas reaches Scout, Mira, Helper
        Atlas > Sage: Sage is in Research, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Sage is in Research, which Engineering's bots can't reach; an admin can change that in the Team map."
        Atlas > Finder: Finder is in Research, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Finder is in Research, which Engineering's bots can't reach; an admin can change that in the Team map."
      Scout reaches Atlas, Mira, Helper
        Scout > Sage: Sage is in Research, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Sage is in Research, which Engineering's bots can't reach; an admin can change that in the Team map."
        Scout > Finder: Finder is in Research, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Finder is in Research, which Engineering's bots can't reach; an admin can change that in the Team map."
      Mira reaches Atlas, Scout, Helper
        Mira > Sage: Sage is in Research, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Sage is in Research, which Engineering's bots can't reach; an admin can change that in the Team map."
        Mira > Finder: Finder is in Research, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Finder is in Research, which Engineering's bots can't reach; an admin can change that in the Team map."
      Sage reaches Finder, Helper
        Sage > Atlas: Atlas is in Engineering, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Atlas is in Engineering, which Research's bots can't reach; an admin can change that in the Team map."
        Sage > Scout: Scout is in Engineering, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Scout is in Engineering, which Research's bots can't reach; an admin can change that in the Team map."
        Sage > Mira: Mira is in Engineering, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Mira is in Engineering, which Research's bots can't reach; an admin can change that in the Team map."
      Finder reaches Sage, Helper
        Finder > Atlas: Atlas is in Engineering, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Atlas is in Engineering, which Research's bots can't reach; an admin can change that in the Team map."
        Finder > Scout: Scout is in Engineering, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Scout is in Engineering, which Research's bots can't reach; an admin can change that in the Team map."
        Finder > Mira: Mira is in Engineering, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "Mira is in Engineering, which Research's bots can't reach; an admin can change that in the Team map."
      Helper reaches Atlas, Scout, Mira, Sage, Finder"
    `);
  });
});

const COORDINATING: DepartmentCoordination = { reach: "chiefs", coordinator: true, enabled: false, mode: "all" };

describe("the Chief coordinating", () => {
  it("refuses a hand-off between two bots of one department and names the Chief to report to", () => {
    wall(COORDINATING);
    expect(canReach(scout, mira)).toBe(false);
    expect(reachRefusal(scout, mira)).toBe("Mira isn't a Chief, and on this team bots hand work only to a Chief and report only to a Chief, so nothing was sent. Report to Atlas instead: say what you need from Mira, and Atlas assigns it.");
    expect(refusalReason(scout, mira)).toBe("department");
  });

  it("lets a bot report to its Chief and a Chief assign to its bot, and shows a bot only Chiefs", () => {
    wall(COORDINATING);
    expect([canReach(scout, atlas), canReach(atlas, scout), canReach(atlas, sage)]).toEqual([true, true, true]);
    expect(reachablePeers(bots, scout).map((bot) => bot.name)).toEqual(["Atlas"]);
    expect(reachablePeers(bots, atlas).map((bot) => bot.name)).toEqual(["Scout", "Mira", "Helper", "Sage"]);
  });

  it("holds outside any department, and counts a person's own MausBot as a Chief", () => {
    const maus = { id: "maus-0001", name: "MausBot", defaultBot: {} };
    const plain = { id: "plain-0001", name: "Plain" };
    const team = [maus, helper, plain];
    wall({ ...COORDINATING, reach: "open" }, null, team);
    expect([canReach(helper, plain), canReach(helper, maus), canReach(maus, plain)]).toEqual([false, true, true]);
    expect(reachRefusal(helper, plain)).toContain("Report to MausBot instead");
    wall({ ...COORDINATING, reach: "open" }, null, [helper, plain]);
    expect(reachRefusal(helper, plain)).toContain("This team has no Chief of Staff to pass work through");
  });

  it("never passes a hand-off the department rule or a team rule already refuses", () => {
    for (const reach of ["open", "chiefs", "closed"] as const) {
      const before = answers({ reach, enabled: false, mode: "all" });
      wall({ ...COORDINATING, reach });
      for (const from of bots) for (const target of bots) {
        if (from.id !== target.id && before.includes(`  ${from.name} > ${target.name}:`)) expect(canReach(from, target), `${reach}: ${from.name} > ${target.name}`).toBe(false);
      }
    }
    wall(COORDINATING, { bots: { [scout.id]: { never: [atlas.id] } } });
    expect(canReach(scout, atlas)).toBe(false);
    expect(refusalReason(scout, atlas)).toBe("rules");
    const host = wall(COORDINATING, { reach: "closed" });
    expect(host.reach()).toBe("closed");
    expect(canReach(atlas, sage)).toBe(false);
  });

  it("is not opened by a team's \"also works with\"", () => {
    const host = wall(COORDINATING, { bots: { [scout.id]: { also: [mira.id, finder.id] } } });
    expect([canReach(scout, mira), canReach(scout, finder), host.allowsByDepartment(scout, mira)]).toEqual([false, false, false]);
    expect(reachRefusal(scout, finder)).toContain("Report to Atlas instead");
  });

  it("tells a bot to report to its Chief, and a Chief to assign work instead of doing it", () => {
    const host = wall(COORDINATING);
    expect(host.prompt(scout)).toContain("tell Atlas what you need");
    expect(host.prompt(atlas)).not.toContain("hand work only to a Chief");
    expect(peerRosterPrompt([atlas], scout).rules).toContain("the only bots you can reach are the Chiefs");
    expect(peerRosterPrompt([atlas], scout).rules).not.toContain("You can reach every other bot");
    const coordinating = chiefOfStaffPrompt(atlas.id, bots, true).rules;
    expect(coordinating).toContain("Do not do a teammate's work yourself");
    expect(coordinating).not.toContain("Do the work yourself");
    expect(coordinating).not.toContain("do the part that is yours");
    expect(chiefOfStaffPrompt(atlas.id, bots, false).rules, "a Chief that cannot reach teammates keeps working").toContain("Do the work yourself");
    wall({ reach: "chiefs", enabled: false, mode: "all" });
    expect(peerRosterPrompt([atlas], scout).rules).toContain("You can reach every other bot");
    const before = chiefOfStaffPrompt(atlas.id, bots, true).rules;
    expect(before).toContain("Do the work yourself");
    expect(before).toContain("do the part that is yours");
  });

  it("is kept only when it is on", () => {
    expect(normalizeDepartmentCoordination({ ...COORDINATING })).toEqual(COORDINATING);
    expect(normalizeDepartmentCoordination({ ...COORDINATING, coordinator: false })).toEqual({ reach: "chiefs", enabled: false, mode: "all" });
    expect(normalizeDepartmentCoordination({ ...COORDINATING, coordinator: "yes" as unknown as boolean })).not.toHaveProperty("coordinator");
  });
});
