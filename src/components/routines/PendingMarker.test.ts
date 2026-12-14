import { describe, expect, it } from "vitest";

import type { PendingOnCalendar } from "../../../shared/bot-pending";
import { pendingTops } from "./PendingMarker";

const item = (id: string, hour: number, minute = 0): PendingOnCalendar =>
  ({ botId: "bot", kind: "checkBack", id, threadId: "thread", text: id, at: new Date(2026, 9, 14, hour, minute).getTime() });

describe("pendingTops", () => {
  it("puts each pill at its time, below the one before when they would touch, and never above the day", () => {
    const items = [item("midnight", 0), item("a", 17), item("b", 17), item("c", 17, 15), item("later", 19)];
    const tops = items.map((one) => pendingTops(items, 64).get(one)!);
    expect(tops[0]).toBe(0);
    expect(tops[1]).toBe(17 * 64 - 9);
    expect(tops[2]).toBe(tops[1]! + 22);
    expect(tops[3]).toBe(tops[2]! + 22);
    expect(tops[4]).toBe(19 * 64 - 9);
  });

  it("keeps the last pills of the day inside the day, still one pill apart", () => {
    const items = [item("late", 23, 59), item("later", 23, 59)];
    const [first, second] = items.map((one) => pendingTops(items, 64).get(one)!);
    expect(second).toBe(24 * 64 - 18);
    expect(first).toBe(second! - 22);
  });
});
