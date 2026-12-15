import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PendingOnCalendar } from "../../../shared/bot-pending";
import { packCalendarCollisions } from "../../lib/routine-calendar";
import { pendingSpans, pendingTops } from "./PendingMarker";

const item = (id: string, hour: number, minute = 0): PendingOnCalendar =>
  ({ botId: "bot", kind: "checkBack", id, threadId: "thread", text: id, at: new Date(2026, 9, 14, hour, minute).getTime() });

describe("pendingTops", () => {
  it("puts each pill at its time, below the one before when they would touch, and never above the day", () => {
    const items = [item("midnight", 0), item("a", 17), item("b", 17), item("c", 17, 15), item("later", 19)];
    const tops = items.map((one) => pendingTops(items).get(one)!);
    expect(tops[0]).toBe(0);
    expect(tops[1]).toBe(17 * 64 - 9);
    expect(tops[2]).toBe(tops[1]! + 22);
    expect(tops[3]).toBe(tops[2]! + 22);
    expect(tops[4]).toBe(19 * 64 - 9);
  });

  it("keeps the last pills of the day inside the day, still one pill apart", () => {
    const items = [item("late", 23, 59), item("later", 23, 59)];
    const [first, second] = items.map((one) => pendingTops(items).get(one)!);
    expect(second).toBe(24 * 64 - 18);
    expect(first).toBe(second! - 22);
  });
});

describe("pendingSpans on the days the clocks change", () => {
  const previousZone = process.env.TZ;
  beforeAll(() => { process.env.TZ = "America/New_York"; });
  afterAll(() => { if (previousZone === undefined) delete process.env.TZ; else process.env.TZ = previousZone; });

  it.each([
    "2026-03-08T17:00:00-04:00",
    "2026-11-01T17:00:00-05:00",
    "2026-03-08T03:00:00-04:00",
    "2026-11-01T01:30:00-05:00",
  ])("halves a call drawn beside a pill at %s", (timestamp) => {
    const at = Date.parse(timestamp);
    expect(new Date(at).getHours()).toBe(Number(timestamp.slice(11, 13)));
    const pending: PendingOnCalendar = { botId: "bot", kind: "checkBack", id: "pill", threadId: "thread", text: "pill", at };
    const spans = pendingSpans(pendingTops([pending]).values());
    expect(packCalendarCollisions([{ id: "call", at, durationMinutes: 15 }], spans).get("call")).toEqual({ column: 0, columns: 1, share: 0.5 });
  });

  it("shares the row between both occurrences of 01:30 and keeps the following row clear", () => {
    const first = Date.parse("2026-11-01T01:30:00-04:00");
    const second = Date.parse("2026-11-01T01:30:00-05:00");
    const pill = { ...item("pill", 0), at: second };
    const layouts = packCalendarCollisions([
      { id: "first", at: first, durationMinutes: 15 },
      { id: "second", at: second, durationMinutes: 15 },
      { id: "later", at: second + 15 * 60_000, durationMinutes: 15 },
    ], pendingSpans(pendingTops([pill]).values()));
    expect(layouts.get("first")).toEqual({ column: 0, columns: 2, share: 0.5 });
    expect(layouts.get("second")).toEqual({ column: 1, columns: 2, share: 0.5 });
    expect(layouts.get("later")).toEqual({ column: 0, columns: 1 });
  });
});
