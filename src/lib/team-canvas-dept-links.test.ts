import { describe, expect, it } from "vitest";
import { departmentLinkLines, linkLabelSpot } from "./team-canvas-dept-links";

const tile = (key: string, x: number, y: number, width = 280, height = 220) => ({ key, x, y, width, height });

describe("departmentLinkLines", () => {
  const sections = [{ key: "" }, { key: "Sales" }, { key: "Support" }, { key: "Legal" }];
  const tiles = [tile("", 0, 0), tile("Sales", 360, 0), tile("Support", 720, 0), tile("Legal", 1080, 0)];

  it("draws nothing when coordination is off", () => {
    expect(departmentLinkLines(sections, tiles, { enabled: false, mode: "chiefs" })).toEqual([]);
    expect(departmentLinkLines(sections, tiles, undefined)).toEqual([]);
  });

  it("links every pair of departments through their Chiefs under that rule, and none while departments are closed", () => {
    const bots = [{ id: "a", section: "Sales", chiefOfStaff: true }, { id: "b", section: "Support" }, { id: "c", section: "Legal" }];
    const chiefs = departmentLinkLines(sections, tiles, { reach: "chiefs", enabled: false, mode: "all" }, bots);
    expect(chiefs.map((line) => [line.from, line.to, line.mode])).toEqual([["Sales", "Support", "chiefs"], ["Sales", "Legal", "chiefs"]]);
    expect(departmentLinkLines(sections, tiles, { reach: "closed", enabled: true, mode: "all" })).toEqual([]);
    expect(departmentLinkLines(sections, tiles, { reach: "open", enabled: false, mode: "all" })).toEqual([]);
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

describe("linkLabelSpot", () => {
  const link = { label: { x: 100, y: 200 }, along: [{ x: 100, y: 200 }, { x: 100, y: 180 }, { x: 100, y: 220 }] };
  const size = { width: 120, height: 20 };

  it("keeps the label on the middle of its link when nothing else is there", () => {
    expect(linkLabelSpot(link, size, ["M 400 0 C 400 100, 400 300, 400 400"], [])).toEqual({ x: 100, y: 200 });
  });

  it("steps beside the link, clear of frames, when another line runs through its middle", () => {
    const handoff = "M 104 0 C 104 100, 104 300, 104 400";
    const frames = [{ x: 140, y: 150, width: 200, height: 100 }];
    const spot = linkLabelSpot(link, size, [handoff], frames);
    expect(spot).toEqual({ x: 100 - 74, y: 200 });
    expect(spot.x + size.width / 2).toBeLessThan(104);
  });

  it("falls back to the middle when nowhere is clear", () => {
    const wall = [{ x: -1000, y: -1000, width: 3000, height: 3000 }];
    expect(linkLabelSpot(link, size, [], wall)).toEqual({ x: 100, y: 200 });
  });
});
