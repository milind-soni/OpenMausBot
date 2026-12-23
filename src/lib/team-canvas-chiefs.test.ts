import { describe, expect, it } from "vitest";
import { chainRows, chiefLeads, chiefLines, layoutChain, withLead, type ChiefLead } from "./team-canvas-chiefs";
import { botCardBoxes } from "./team-canvas-handoffs";
import { teamSize } from "./team-canvas";
import { buildTeamMapSections } from "./team-map";

const chief = (id: string, section: string, managedSections: string[] = [], extra = {}) => ({ id, name: id, section, chiefOfStaff: true, managedSections, ...extra });
const lead = (from: string, to: string, botId = `${from}-chief`): ChiefLead => ({ botId, name: botId, from, to });
const drawn = (bots: Array<{ id: string; name: string; section?: string; chiefOfStaff?: boolean; managedSections?: string[] }>) => {
  const sections = buildTeamMapSections(bots);
  const keys = sections.map((section) => section.key), leads = chiefLeads(sections);
  const tiles = layoutChain(keys, sections.map(teamSize), chainRows(keys, leads)!);
  return { tiles, leads, lines: chiefLines(leads, tiles, botCardBoxes(sections, tiles, sections.map(() => null), {})) };
};
const numbers = (path: string) => path.match(/-?\d+(?:\.\d+)?/g)!.map(Number);

describe("chiefLeads", () => {
  it("names each department a Chief leads besides its own, and only the ones on the map", () => {
    const sections = buildTeamMapSections([chief("Gia", "", ["Sales", "Gone", ""]), chief("Sal", "Sales", ["Sales"]), { id: "ben", name: "ben", section: "Sales" }]);
    expect(chiefLeads(sections)).toEqual([{ botId: "Gia", name: "Gia", from: "", to: "Sales" }]);
  });

  it("leaves out a Chief who answers for a person's bots, and a bot that is not a Chief", () => {
    const bots = [chief("Own", "", ["Sales"], { reportsTo: "ada@acme.test" }), { ...chief("Ben", "Ops", ["Sales"]), chiefOfStaff: false }, chief("Sal", "Sales")];
    expect(chiefLeads(buildTeamMapSections(bots))).toEqual([]);
  });
});

describe("withLead", () => {
  it("adds a department once and takes only that one out", () => {
    expect(withLead({ managedSections: ["Ops"] }, "Sales", true)).toEqual(["Ops", "Sales"]);
    expect(withLead({ managedSections: ["Ops", "Sales"] }, "Sales", true)).toEqual(["Ops", "Sales"]);
    expect(withLead({ managedSections: ["Ops", "Sales"] }, "Ops", false)).toEqual(["Sales"]);
    expect(withLead({}, "Ops", false)).toEqual([]);
  });
});

describe("chainRows", () => {
  it("puts every department below all those in charge of it, and the rest last", () => {
    expect(chainRows(["Marketing", "Brand", "Loose", "", "Label"], [lead("", "Brand"), lead("", "Label"), lead("Brand", "Marketing"), lead("", "Marketing")]))
      .toEqual([[""], ["Brand", "Label"], ["Marketing", "Loose"]]);
  });

  it("is null with nobody in charge of another department, and ends for two that lead each other", () => {
    expect(chainRows(["A", "B"], [])).toBeNull();
    expect(chainRows(["A", "B"], [lead("A", "B"), lead("B", "A")])).toEqual([["A"], ["B"]]);
  });

  it("wraps a wide row", () => {
    expect(chainRows(["", "1", "2", "3", "4", "5"], ["1", "2", "3", "4", "5"].map((key) => lead("", key)))).toEqual([[""], ["1", "2", "3", "4"], ["5"]]);
  });
});

describe("chiefLines", () => {
  it("runs down from the Chief's card to the top of each department it leads", () => {
    const { tiles, lines } = drawn([chief("Gia", "", ["Brand", "Label"]), chief("Bo", "Brand"), { id: "ann", name: "ann", section: "Brand" }, chief("Lu", "Label")]);
    const top = tiles.find((tile) => tile.key === "")!;
    expect(lines.map((line) => line.key)).toEqual(["Gia:Brand", "Gia:Label"]);
    for (const line of lines) {
      const target = tiles.find((tile) => tile.key === line.to)!;
      const [startX, startY, ...rest] = numbers(line.path);
      expect(target.y).toBeGreaterThan(top.y + top.height);
      expect(startX).toBeGreaterThan(top.x);
      expect(startY).toBeLessThan(top.y + top.height);
      expect(rest.at(-1)).toBe(target.y);
      expect(line.path).not.toContain("C");
    }
  });

  it("reaches a second row between the departments of the first, through none of them", () => {
    const names = ["1", "2", "3", "4", "5"];
    const { tiles, lines } = drawn([chief("Gia", "", names), ...names.map((section) => ({ id: `bot-${section}`, name: section, section }))]);
    const points = numbers(lines.find((line) => line.to === "5")!.path);
    const inside = tiles.filter((tile) => ["1", "2", "3", "4"].includes(tile.key)).some((tile) => {
      for (let index = 0; index < points.length - 2; index += 2) {
        for (let step = 0; step <= 50; step++) {
          const x = points[index]! + (points[index + 2]! - points[index]!) * step / 50, y = points[index + 1]! + (points[index + 3]! - points[index + 1]!) * step / 50;
          if (x > tile.x && x < tile.x + tile.width && y > tile.y && y < tile.y + tile.height) return true;
        }
      }
      return false;
    });
    expect(inside).toBe(false);
  });

  it("keeps two Chiefs' names on one department apart", () => {
    const { lines } = drawn([chief("Bo", "Brand", ["Marketing"]), chief("Lu", "Label", ["Marketing"]), { id: "mo", name: "mo", section: "Marketing" }]);
    expect(lines).toHaveLength(2);
    expect(Math.abs(lines[0]!.label.x - lines[1]!.label.x)).toBeGreaterThanOrEqual(90);
  });

  it("curves to a department placed beside or above its Chief", () => {
    const tiles = [{ key: "", x: 0, y: 400, width: 276, height: 210 }, { key: "Ops", x: 600, y: 0, width: 276, height: 210 }];
    const lines = chiefLines([lead("", "Ops", "Gia")], tiles, new Map([["Gia", { x: 20, y: 464, width: 236, height: 126 }]]));
    expect(lines[0]!.path).toContain("C");
  });
});
