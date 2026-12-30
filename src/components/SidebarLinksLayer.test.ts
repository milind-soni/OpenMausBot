import { describe, expect, it } from "vitest";
import { sidebarLinkLines, type RowBox } from "./SidebarLinksLayer";
import type { SidebarLink } from "@/lib/sidebar-links";

const row = (id: string, top: number, left = 16, width = 248, height = 54): RowBox => ({ id, left, top, width, height });
const link = (sourceBotId: string, targetBotId: string, summary = "Sent the draft"): SidebarLink => ({ sourceBotId, targetBotId, threadId: `${targetBotId}-work`, summary });

describe("sidebar hand-off lines", () => {
  it("draws one curve in the start gutter from the sender's row to the receiver's, ending in an arrow in the receiver's colour", () => {
    const boxes = new Map([["a", row("a", 100)], ["b", row("b", 200)]]);
    const lines = sidebarLinkLines([link("a", "b")], boxes, false);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line!.path.startsWith("M ")).toBe(true);
    expect(line!.path).toContain(" C ");
    expect(line!.arrow.startsWith("M ")).toBe(true);
    expect(line!.arrow.endsWith(" Z")).toBe(true);
    expect(line!.sourceBotId).toBe("a");
    expect(line!.targetBotId).toBe("b");
    expect(line!.summary).toBe("Sent the draft");
    // The receiver's arrow sits just inside the row's start edge.
    expect(line!.end.x).toBeGreaterThan(0);
    expect(line!.end.x).toBeLessThan(16);
  });

  it("mirrors the gutter to the right side in a right-to-left sidebar", () => {
    const boxes = new Map([["a", row("a", 100)], ["b", row("b", 200)]]);
    const [ltr] = sidebarLinkLines([link("a", "b")], boxes, false);
    const [rtl] = sidebarLinkLines([link("a", "b")], boxes, true);
    expect(ltr!.end.x).toBe(9);
    expect(rtl!.end.x).toBe(271);
    expect(rtl!.arrow).not.toBe(ltr!.arrow);
  });

  it("keeps one line per pair and spreads two lines that share a row", () => {
    const boxes = new Map([["a", row("a", 100)], ["b", row("b", 200)], ["c", row("c", 300)]]);
    const lines = sidebarLinkLines([link("a", "b"), link("a", "b", "Again"), link("a", "c")], boxes, false);
    expect(lines.map((line) => `${line.sourceBotId}:${line.targetBotId}`)).toEqual(["a:b", "a:c"]);
    const [first, second] = lines;
    expect(first!.start.y).not.toBe(second!.start.y);
    expect(first!.key).not.toBe(second!.key);
  });

  it("draws nothing for a link whose bot has no row on screen or for a bot talking to itself", () => {
    const boxes = new Map([["a", row("a", 100)]]);
    expect(sidebarLinkLines([link("a", "b")], boxes, false)).toEqual([]);
    expect(sidebarLinkLines([link("a", "a")], boxes, false)).toEqual([]);
  });
});
