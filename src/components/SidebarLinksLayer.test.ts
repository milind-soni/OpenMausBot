import { describe, expect, it } from "vitest";
import { sidebarLinkLines, type RowBox, type SidebarLinkLine } from "./SidebarLinksLayer";
import { resolveSidebarLinks, sidebarLinkPairs, type SidebarLink } from "@/lib/sidebar-links";

const WIDTH = 280;
const row = (id: string, top: number, left = 16, width = 248, height = 54): RowBox => ({ id, left, top, width, height });
const link = (sourceBotId: string, targetBotId: string, summary = "Sent the draft"): SidebarLink => ({ sourceBotId, targetBotId, threadId: `${targetBotId}-work`, summary });
/** A curve's numbers, as its path words them: start x and y, bow x, the two control y's beside it, end x and y. */
const curve = (line: SidebarLinkLine) => line.path.match(/-?\d+(?:\.\d+)?/g)!.map(Number) as [number, number, number, number, number, number, number, number];
/** A head's numbers: tip x and y, then its base's x with its top and bottom y. */
const head = (line: SidebarLinkLine) => line.arrow.match(/-?\d+(?:\.\d+)?/g)!.map(Number) as [number, number, number, number, number, number];

describe("sidebar hand-off lines", () => {
  it("draws one curve in the start gutter from the sender's row to the receiver's, ending in an arrow in the receiver's colour", () => {
    const boxes = new Map([["a", row("a", 100)], ["b", row("b", 200)]]);
    const lines = sidebarLinkLines([link("a", "b")], boxes, false, WIDTH);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line!.path.startsWith("M ")).toBe(true);
    expect(line!.path).toContain(" C ");
    expect(line!.arrow.startsWith("M ")).toBe(true);
    expect(line!.arrow.endsWith(" Z")).toBe(true);
    expect(line!.sourceBotId).toBe("a");
    expect(line!.targetBotId).toBe("b");
    expect(line!.summary).toBe("Sent the draft");
    // The receiver's arrow sits just outside the row's start edge.
    expect(line!.end.x).toBeGreaterThan(0);
    expect(line!.end.x).toBeLessThan(16);
  });

  it("mirrors the gutter to the right side in a right-to-left sidebar", () => {
    const boxes = new Map([["a", row("a", 100)], ["b", row("b", 200)]]);
    const [ltr] = sidebarLinkLines([link("a", "b")], boxes, false, WIDTH);
    const [rtl] = sidebarLinkLines([link("a", "b")], boxes, true, WIDTH);
    expect(ltr!.end.x).toBe(10);
    expect(rtl!.end.x).toBe(270);
    expect(rtl!.arrow).not.toBe(ltr!.arrow);
  });

  it("points each head at the receiver's row: its tip is nearer that row than its base", () => {
    const boxes = new Map([["a", row("a", 100)], ["b", row("b", 200)]]);
    for (const rtl of [false, true]) {
      const [line] = sidebarLinkLines([link("a", "b")], boxes, rtl, WIDTH);
      const [tipX, , baseX] = head(line!);
      const edge = rtl ? 264 : 16;
      expect(Math.abs(tipX! - edge)).toBeLessThan(Math.abs(baseX! - edge));
    }
  });

  it("turns in to the receiver, so the head continues the line into that bot's row, and no lane comes back past an end", () => {
    const boxes = new Map(["a", "b", "c", "d", "e", "f"].map((id, at) => [id, row(id, 100 + at * 70)]));
    const links = [link("a", "b"), link("c", "d"), link("e", "f")];
    for (const rtl of [false, true]) {
      const lines = sidebarLinkLines(links, boxes, rtl, WIDTH);
      expect(lines).toHaveLength(3);
      for (const line of lines) {
        const [sx, , bow, , , secondY, ex, ey] = curve(line!);
        // The line is at the receiver's level before it turns: its last stretch runs straight into the row.
        expect(secondY).toBe(ey);
        if (rtl) {
          expect(bow).toBeGreaterThan(Math.max(sx!, ex!));
          expect(ex).toBeLessThan(bow!);
        } else {
          expect(bow).toBeLessThan(Math.min(sx!, ex!));
          expect(ex).toBeGreaterThan(bow!);
        }
      }
      // Three links take three lanes, each a step further out than the last.
      const bows = lines.map((line) => curve(line)[2]!);
      expect(new Set(bows).size).toBe(3);
      expect(bows.every((bow, at) => at === 0 || (rtl ? bow > bows[at - 1]! : bow < bows[at - 1]!))).toBe(true);
    }
  });

  it("ends each stretch outside its own row's start edge when the two rows are indented differently", () => {
    const boxes = new Map([["a", row("a", 100, 16)], ["b", row("b", 200, 40)]]);
    const [forth] = sidebarLinkLines([link("a", "b")], boxes, false, WIDTH);
    expect(forth!.start.x).toBe(12);
    expect(forth!.end.x).toBe(34);
    const [back] = sidebarLinkLines([link("b", "a")], boxes, false, WIDTH);
    expect(back!.start.x).toBe(36);
    expect(back!.end.x).toBe(10);
  });

  it("leaves out a lane the gutter has no room for, and draws nothing for a row at the sidebar's start edge", () => {
    const links = [link("a", "b"), link("c", "d")];
    const narrow = new Map(["a", "b", "c", "d"].map((id, at) => [id, row(id, 100 + at * 70, 10)]));
    expect(sidebarLinkLines(links, narrow, false, WIDTH).map((line) => curve(line)[2])).toEqual([0, 0]);
    const narrowRtl = new Map(["a", "b", "c", "d"].map((id, at) => [id, row(id, 100 + at * 70, WIDTH - 10 - 248)]));
    expect(sidebarLinkLines(links, narrowRtl, true, WIDTH).map((line) => curve(line)[2])).toEqual([280, 280]);
    const flush = new Map([["a", row("a", 100, 4)], ["b", row("b", 200, 4)]]);
    expect(sidebarLinkLines([link("a", "b")], flush, false, WIDTH)).toEqual([]);
    const flushRtl = new Map([["a", row("a", 100, WIDTH - 4 - 248)], ["b", row("b", 200, WIDTH - 4 - 248)]]);
    expect(sidebarLinkLines([link("a", "b")], flushRtl, true, WIDTH)).toEqual([]);
  });

  it("keeps one line per pair and spreads two lines that share a row", () => {
    const boxes = new Map([["a", row("a", 100)], ["b", row("b", 200)], ["c", row("c", 300)]]);
    const lines = sidebarLinkLines([link("a", "b"), link("a", "b", "Again"), link("a", "c")], boxes, false, WIDTH);
    expect(lines.map((line) => `${line.sourceBotId}:${line.targetBotId}`)).toEqual(["a:b", "a:c"]);
    const [first, second] = lines;
    expect(first!.start.y).not.toBe(second!.start.y);
    expect(first!.key).not.toBe(second!.key);
  });

  it("draws nothing for a link whose bot has no row on screen or for a bot talking to itself", () => {
    const boxes = new Map([["a", row("a", 100)]]);
    expect(sidebarLinkLines([link("a", "b")], boxes, false, WIDTH)).toEqual([]);
    expect(sidebarLinkLines([link("a", "a")], boxes, false, WIDTH)).toEqual([]);
  });

  it("maps linked cross-place bot addresses to their sidebar rows in both directions", () => {
    const addressToRowId = new Map([
      ["link-a1b2c3d4-scout", "cloud:scout"],
      ["link-11223344-atlas", "computer:atlas"],
      ["link-0123abcd-ada", "s0123abcd:ada"],
    ]);
    const resolved = resolveSidebarLinks([
      link("atlas", "link-a1b2c3d4-scout", "Check cloud logs"),
      link("link-a1b2c3d4-scout", "atlas", "Run local build"),
      link("cloud:scout", "link-0123abcd-ada", "Run on server"),
      link("link-11223344-atlas", "scout", "From computer to cloud"),
    ], addressToRowId);
    expect(resolved.map((item) => [item.sourceBotId, item.targetBotId])).toEqual([
      ["atlas", "cloud:scout"],
      ["cloud:scout", "atlas"],
      ["cloud:scout", "s0123abcd:ada"],
      ["computer:atlas", "scout"],
    ]);
    // Pair deduplication treats placed ids with colons unambiguously.
    expect(sidebarLinkPairs(resolved.slice(0, 2))).toHaveLength(1);
    const boxes = new Map([
      ["atlas", row("atlas", 100)],
      ["cloud:scout", row("cloud:scout", 220)],
      ["s0123abcd:ada", row("s0123abcd:ada", 340)],
    ]);
    const lines = sidebarLinkLines(resolved, boxes, false, WIDTH);
    expect(lines.map((line) => [line.sourceBotId, line.targetBotId])).toEqual([
      ["atlas", "cloud:scout"],
      ["cloud:scout", "s0123abcd:ada"],
    ]);
  });
});
