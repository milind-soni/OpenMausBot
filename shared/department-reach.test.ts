import { describe, expect, it } from "vitest";

import { departmentChiefs, departmentWall, speaksForDepartment, type ReachBot } from "./department-reach.ts";

const atlas: ReachBot = { id: "atlas", section: "Engineering", chiefOfStaff: true };
const scout: ReachBot = { id: "scout", section: "Engineering" };
const sage: ReachBot = { id: "sage", section: "Research", chiefOfStaff: true };
const finder: ReachBot = { id: "finder", section: "Research" };
const ledger: ReachBot = { id: "ledger", section: "Business" };
const chief: ReachBot = { id: "chief", chiefOfStaff: true, managedSections: ["Engineering", "Research", "Business"] };
const helper: ReachBot = { id: "helper" };
const team = [atlas, scout, sage, finder, ledger, chief, helper];

describe("the department rule", () => {
  it("walls nothing while departments are open, or when the rule was never set", () => {
    expect(departmentWall(scout, finder, "open", team)).toBeNull();
    expect(departmentWall(scout, finder, undefined, team)).toBeNull();
  });

  it("through Chiefs: a specialist works inside its department, and Chiefs talk to each other", () => {
    expect(departmentWall(scout, atlas, "chiefs", team)).toBeNull();
    expect(departmentWall(atlas, sage, "chiefs", team)).toBeNull();
    expect(departmentWall(scout, finder, "chiefs", team)).toBe("through-own-chief");
    expect(departmentWall(scout, sage, "chiefs", team)).toBe("through-own-chief");
    expect(departmentWall(atlas, finder, "chiefs", team)).toBe("through-their-chief");
  });

  it("lets every bot of a department nobody is in charge of speak for it, but only to Chiefs", () => {
    const loose = [atlas, scout, ledger, { id: "till", section: "Business" }];
    expect(speaksForDepartment(ledger, loose)).toBe(true);
    expect(departmentWall(ledger, atlas, "chiefs", loose)).toBeNull();
    expect(departmentWall(atlas, ledger, "chiefs", loose)).toBeNull();
    expect(departmentWall(ledger, scout, "chiefs", loose)).toBe("through-their-chief");
    expect(departmentWall(scout, ledger, "chiefs", loose)).toBe("through-own-chief");
  });

  it("keeps two departments with no Chief apart: they meet only through one", () => {
    const chiefless = [ledger, { id: "till", section: "Business" }, { id: "pen", section: "Design" }];
    expect(departmentWall(ledger, chiefless[2]!, "chiefs", chiefless)).toBe("no-chief");
    expect(departmentWall(chiefless[2]!, ledger, "chiefs", chiefless)).toBe("no-chief");
  });

  it("never walls the Chief of Staff, bots outside any department, or a person's own MausBot", () => {
    for (const reach of ["chiefs", "closed"] as const) {
      expect(departmentWall(chief, finder, reach, team)).toBeNull();
      expect(departmentWall(finder, chief, reach, team)).toBeNull();
      expect(departmentWall(helper, scout, reach, team)).toBeNull();
      expect(departmentWall({ id: "mine", section: "Research", defaultBot: { person: "mira@acme.test" } }, scout, reach, team)).toBeNull();
    }
  });

  it("lets a Chief in charge of another department reach into it even when departments are closed", () => {
    const both: ReachBot = { id: "both", section: "Engineering", chiefOfStaff: true, managedSections: ["Research"] };
    expect(departmentWall(both, finder, "closed", [...team, both])).toBeNull();
    expect(departmentWall(finder, both, "closed", [...team, both])).toBeNull();
    expect(departmentWall(atlas, sage, "closed", team)).toBe("closed");
  });

  it("treats a Chief someone owns as that person's, not a department's", () => {
    const own: ReachBot = { id: "own", section: "Engineering", chiefOfStaff: true, createdBy: "mira@acme.test" };
    const hers: ReachBot = { id: "hers", section: "Research", createdBy: "Mira@acme.test" };
    expect(departmentWall(own, hers, "chiefs", [...team, own, hers])).toBeNull();
    expect(departmentWall(own, finder, "chiefs", [...team, own])).toBe("through-own-chief");
    expect(departmentChiefs([...team, own], "Engineering").map((bot) => bot.id)).toEqual(["atlas", "chief"]);
  });

  it("does not count an archived Chief as in charge", () => {
    const archived = [{ ...atlas, hidden: true }, scout, sage];
    expect(speaksForDepartment(scout, archived)).toBe(true);
    expect(departmentWall(scout, sage, "chiefs", archived)).toBeNull();
  });

  it("on a team its owner built by hand, routes specialists through the team's Chief of Staff, and the owner's own Chief through every department", () => {
    const olive = "olive@acme.test";
    const seedling: ReachBot = { id: "seedling", chiefOfStaff: true, managedSections: ["Engineering", "Research"] };
    const own: ReachBot = { id: "own", section: "Engineering", chiefOfStaff: true, createdBy: olive };
    const coder: ReachBot = { id: "coder", section: "Engineering", createdBy: olive };
    const reader: ReachBot = { id: "reader", section: "Research", createdBy: olive };
    const built = [seedling, own, coder, reader];
    expect(departmentChiefs(built, "Engineering").map((bot) => bot.id)).toEqual(["seedling"]);
    expect(departmentWall(coder, reader, "chiefs", built)).toBe("through-own-chief");
    expect(departmentWall(coder, seedling, "chiefs", built)).toBeNull();
    expect(departmentWall(own, reader, "chiefs", built)).toBeNull();
    expect(departmentWall(reader, own, "chiefs", built)).toBeNull();
  });
});
