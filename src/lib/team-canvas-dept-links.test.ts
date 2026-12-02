import { describe, expect, it } from "vitest";
import { departmentLinkLines } from "./team-canvas-dept-links";

const tile = (key: string, x: number, y: number, width = 280, height = 220) => ({ key, x, y, width, height });

describe("departmentLinkLines", () => {
  const sections = [{ key: "" }, { key: "Sales" }, { key: "Support" }, { key: "Legal" }];
  const tiles = [tile("", 0, 0), tile("Sales", 360, 0), tile("Support", 720, 0), tile("Legal", 1080, 0)];

  it("draws nothing when coordination is off", () => {
    expect(departmentLinkLines(sections, tiles, { enabled: false, mode: "chiefs" })).toEqual([]);
    expect(departmentLinkLines(sections, tiles, undefined)).toEqual([]);
  });

  it("connects only explicitly linked named departments when links are set", () => {
    const lines = departmentLinkLines(sections, tiles, {
      enabled: true,
      mode: "chiefs",
      links: [["Sales", "Legal"]],
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ from: "Sales", to: "Legal", mode: "chiefs" });
    // Support sits directly between Sales and Legal, so the line routes around it rather than through it.
    expect(lines[0].label.y).not.toBe(110);
  });

  it("routes around a tall blocking tile spanning above and below the linked tiles", () => {
    const tallSections = [{ key: "Sales" }, { key: "Support" }, { key: "Legal" }];
    const tallTiles = [tile("Sales", 0, 200, 280, 220), tile("Support", 360, 0, 280, 620), tile("Legal", 720, 200, 280, 220)];
    const lines = departmentLinkLines(tallSections, tallTiles, {
      enabled: true,
      mode: "chiefs",
      links: [["Sales", "Legal"]],
    });
    expect(lines).toHaveLength(1);
    // Curve midpoint must clear the tall Support tile (y < 0 or y > 620).
    expect(lines[0].label.y < 0 || lines[0].label.y > 620).toBe(true);
  });

  it("detects a narrow blocking tile between widely spaced departments", () => {
    const wideSections = [{ key: "Sales" }, { key: "Support" }, { key: "Legal" }];
    const wideTiles = [tile("Sales", 0, 0, 280, 220), tile("Support", 630, 0, 120, 220), tile("Legal", 5000, 0, 280, 220)];
    const lines = departmentLinkLines(wideSections, wideTiles, {
      enabled: true,
      mode: "all",
      links: [["Sales", "Legal"]],
    });
    expect(lines).toHaveLength(1);
    expect(lines[0].label.y).not.toBe(110);
  });

  it("connects every named department pair when links are open, skipping the unnamed General section", () => {
    const lines = departmentLinkLines(sections, tiles, { enabled: true, mode: "all" });
    expect(lines.map((line) => `${line.from}:${line.to}`)).toEqual([
      "Sales:Support",
      "Sales:Legal",
      "Support:Legal",
    ]);
  });
});
