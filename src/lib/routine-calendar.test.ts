import { describe, expect, it } from "vitest";

import type { Routine, RoutineRun } from "./routines";
import {
  atLocalTime,
  formatGmtOffset,
  intervalAnchorForSave,
  nextIntervalForSave,
  nextIntervalAnchor,
  fromLocalDateAndTime,
  packCalendarCollisions,
  projectedRoutineItems,
  scheduleAt,
  slotAt,
  snapMinutes,
  startOfDay,
  startOfWeek,
  toLocalDateInput,
  toLocalTimeInput,
  calendarRangeLabel,
} from "./routine-calendar";
import { setLocale } from "./i18n";

describe("routine editor timestamp precision", () => {
  it("uses the next cadence point as an edited interval's end-date floor", () => {
    const now = new Date(2026, 8, 9, 23, 59).getTime();
    const anchorAt = new Date(2026, 8, 1, 0, 2).getTime();
    expect(nextIntervalForSave(now, 5, { everyMinutes: 5, anchorAt }))
      .toBe(new Date(2026, 8, 10, 0, 2).getTime());
  });
  it("keeps an agent-created interval anchor intact on a title-only edit", () => {
    const anchorAt = 1_788_912_993_163;
    const schedule = { type: "interval", everyMinutes: 5, anchorAt };
    const edited = { ...schedule, anchorAt: fromLocalDateAndTime(toLocalDateInput(anchorAt), toLocalTimeInput(anchorAt), anchorAt) };
    expect(edited).toEqual(schedule);
    expect(edited.anchorAt % 60_000).toBe(33_163);
  });

  it("preserves a one-time event's seconds and milliseconds through unchanged fields", () => {
    const at = new Date(2026, 8, 9, 9, 15, 42, 275).getTime();
    expect(fromLocalDateAndTime(toLocalDateInput(at), toLocalTimeInput(at), at)).toBe(at);
  });

  it("honors deliberate time and date edits instead of restoring the old timestamp", () => {
    const at = new Date(2026, 8, 9, 9, 15, 42, 275).getTime();
    expect(fromLocalDateAndTime(toLocalDateInput(at), "09:20", at)).toBe(new Date(2026, 8, 9, 9, 20).getTime());
    expect(fromLocalDateAndTime("2026-09-10", toLocalTimeInput(at), at)).toBe(new Date(2026, 8, 10, 9, 15).getTime());
  });

  it("uses the selected minute for a new event with no original timestamp", () => {
    expect(fromLocalDateAndTime("2026-09-09", "09:15")).toBe(new Date(2026, 8, 9, 9, 15).getTime());
  });
});

describe("routine calendar geometry", () => {
  it("anchors a new interval one cadence after save on a clean minute", () => {
    const saveClick = new Date(2026, 7, 31, 9, 12, 34, 567).getTime();
    const anchor = nextIntervalAnchor(saveClick, 5);

    expect(anchor).toBe(new Date(2026, 7, 31, 9, 18).getTime());
    expect(anchor - saveClick).toBeGreaterThanOrEqual(5 * 60_000);
    expect(new Date(anchor).getSeconds()).toBe(0);
    expect(new Date(anchor).getMilliseconds()).toBe(0);
  });

  it("preserves an interval anchor only while its cadence is unchanged", () => {
    const saveClick = new Date(2026, 7, 31, 9, 12, 34, 567).getTime();
    const current = { everyMinutes: 5, anchorAt: new Date(2026, 7, 1, 9).getTime() };

    expect(intervalAnchorForSave(saveClick, 5, current)).toBe(current.anchorAt);
    expect(intervalAnchorForSave(saveClick, 10, current)).toBe(new Date(2026, 7, 31, 9, 23).getTime());
  });

  it("snaps pointer positions to 5 minute slots", () => {
    expect(snapMinutes(2)).toBe(0);
    expect(snapMinutes(3)).toBe(5);
    expect(snapMinutes(24 * 60)).toBe(23 * 60 + 55);
    const day = new Date(2026, 7, 31).getTime();
    expect(new Date(slotAt(day, 100 + 9.1 * 64, 100, 64)).getHours()).toBe(9);
    expect(new Date(slotAt(day, 100 + 9.1 * 64, 100, 64)).getMinutes()).toBe(5);
  });

  it("starts weeks on Monday", () => {
    const sunday = new Date(2026, 7, 30, 13).getTime();
    expect(new Date(startOfWeek(sunday)).getDay()).toBe(1);
    expect(new Date(startOfWeek(sunday)).getDate()).toBe(24);
  });

  it("moves a whole recurring series by weekday and wall-clock time", () => {
    const schedule = { type: "daily" as const, time: "09:00", weekdays: [1, 3] };
    const monday = new Date(2026, 7, 31, 9).getTime();
    const tuesdayAfternoon = new Date(2026, 8, 1, 14, 30).getTime();
    expect(scheduleAt(schedule, monday, tuesdayAfternoon)).toEqual({
      type: "daily",
      time: "14:30",
      weekdays: [2, 4],
    });
  });

  it("shifts an interval series without changing its cadence", () => {
    const anchor = new Date(2026, 7, 31, 9).getTime();
    const occurrence = anchor + 15 * 60_000;
    const moved = new Date(2026, 7, 31, 10, 5).getTime();
    expect(scheduleAt({ type: "interval", everyMinutes: 15, anchorAt: anchor }, occurrence, moved)).toEqual({
      type: "interval",
      everyMinutes: 15,
      anchorAt: new Date(2026, 7, 31, 9, 50).getTime(),
    });
  });

  it("keeps interval day, time-window, and end restrictions when moving a series", () => {
    const anchor = new Date(2026, 7, 31, 9).getTime();
    const occurrence = anchor + 30 * 60_000;
    const moved = new Date(2026, 7, 31, 11).getTime();
    expect(scheduleAt({
      type: "interval",
      everyMinutes: 30,
      anchorAt: anchor,
      weekdays: [1, 3, 5],
      window: { start: "09:00", end: "17:00" },
      endsAt: new Date(2026, 8, 30, 23, 59, 59, 999).getTime(),
    }, occurrence, moved)).toEqual({
      type: "interval",
      everyMinutes: 30,
      anchorAt: new Date(2026, 7, 31, 10, 30).getTime(),
      weekdays: [1, 3, 5],
      window: { start: "09:00", end: "17:00" },
      endsAt: new Date(2026, 8, 30, 23, 59, 59, 999).getTime(),
    });
  });

  it("packs overlapping events into deterministic side-by-side columns", () => {
    const at = new Date(2026, 7, 31, 9).getTime();
    const layouts = packCalendarCollisions([
      { id: "later", at: at + 15 * 60_000, durationMinutes: 30 },
      { id: "first", at, durationMinutes: 60 },
      { id: "same-time", at, durationMinutes: 30 },
    ]);

    expect(layouts.get("same-time")).toEqual({ column: 0, columns: 3 });
    expect(layouts.get("first")).toEqual({ column: 1, columns: 3 });
    expect(layouts.get("later")).toEqual({ column: 2, columns: 3 });
  });

  it("gives the left half to events that meet a reserved span, and only to their cluster", () => {
    const at = new Date(2026, 7, 31, 9).getTime();
    const layouts = packCalendarCollisions([
      { id: "one", at, durationMinutes: 15 },
      { id: "two", at, durationMinutes: 15 },
      { id: "later", at: at + 60 * 60_000, durationMinutes: 30 },
    ], [{ top: 9 * 64 - 12, bottom: 9 * 64 + 8 }]);

    expect(layouts.get("one")).toEqual({ column: 0, columns: 2, share: 0.5 });
    expect(layouts.get("two")).toEqual({ column: 1, columns: 2, share: 0.5 });
    expect(layouts.get("later")).toEqual({ column: 0, columns: 1 });
  });

  it.each([[9, 0], [0, 25]])("reuses a column for adjacent 15 minute events starting at %i:%i", (hour, minute) => {
    const at = new Date(2026, 7, 31, hour, minute).getTime();
    const layouts = packCalendarCollisions([
      { id: "one", at, durationMinutes: 15 },
      { id: "two", at: at + 15 * 60_000, durationMinutes: 15 },
    ]);

    expect(layouts.get("one")).toEqual({ column: 0, columns: 1 });
    expect(layouts.get("two")).toEqual({ column: 0, columns: 1 });
  });

  it("packs adjacent five minute events around their minimum visual height", () => {
    const at = new Date(2026, 7, 31, 9).getTime();
    const layouts = packCalendarCollisions([
      { id: "one", at, durationMinutes: 5 },
      { id: "two", at: at + 5 * 60_000, durationMinutes: 5 },
    ]);

    expect(layouts.get("one")).toEqual({ column: 0, columns: 2 });
    expect(layouts.get("two")).toEqual({ column: 1, columns: 2 });
  });

  it("formats whole-hour and fractional GMT offsets", () => {
    expect(formatGmtOffset(0)).toBe("GMT+0");
    expect(formatGmtOffset(330)).toBe("GMT+5:30");
    expect(formatGmtOffset(-480)).toBe("GMT-8");
  });
});

describe("routine calendar projection", () => {
  const monthly: Routine = {
    id: "monthly", name: "Monthly report", prompt: "Report", target: "bot", botId: "b1",
    runOn: "maus", enabled: true, durationMinutes: 30, createdAt: Date.UTC(2026, 8, 1), updatedAt: 1,
    schedule: { type: "cron", expression: "0 9 1 * *", timeZone: "Asia/Kolkata" },
    nextRunAt: Date.UTC(2026, 9, 1, 3, 30),
  };

  it("projects true monthly dates in the chosen timezone, not weekly approximations", () => {
    const items = projectedRoutineItems([monthly], [], Date.UTC(2026, 8, 1), Date.UTC(2027, 0, 1));
    expect(items.map(item => new Date(item.at).toISOString())).toEqual([
      "2026-10-01T03:30:00.000Z", "2026-11-01T03:30:00.000Z", "2026-12-01T03:30:00.000Z",
    ]);
  });

  it("keeps cron receipts without duplicating them and never projects paused work", () => {
    const at = monthly.nextRunAt!;
    const run: RoutineRun = { id: "cron-run", routineId: monthly.id, routineName: monthly.name,
      target: "bot", botId: "b1", runOn: "maus", scheduledFor: at, status: "completed", manual: false, createdAt: at };
    const items = projectedRoutineItems([monthly], [run], at, Date.UTC(2026, 10, 2));
    expect(items).toHaveLength(2);
    expect(items[0]?.run?.id).toBe(run.id);
    expect(projectedRoutineItems([{ ...monthly, enabled: false }], [], at, Date.UTC(2026, 10, 2))).toEqual([]);
  });

  it("matches only the same routine's receipts less than a minute away, even outside the view", () => {
    const at = monthly.nextRunAt!;
    const once: Routine = { ...monthly, schedule: { type: "once", at } };
    const run: RoutineRun = { id: "run", routineId: once.id, routineName: once.name,
      target: "bot", botId: "b1", runOn: "maus", scheduledFor: at - 59_999, status: "completed", manual: false, createdAt: at };
    const other = { ...once, id: "other" };
    expect(projectedRoutineItems([once, other], [run], at, at + 1).map(item => item.routine?.id)).toEqual(["other"]);
    expect(projectedRoutineItems([once], [{ ...run, scheduledFor: at - 60_000 }], at, at + 1)).toHaveLength(1);
  });

  it("bounds dense cron projections and refuses to silently drag-convert an expression", () => {
    const from = monthly.nextRunAt!;
    const dense: Routine = { ...monthly, schedule: { type: "cron", expression: "* * * * *", timeZone: "UTC" } };
    expect(projectedRoutineItems([dense], [], startOfDay(from), startOfDay(from) + 86_400_000)).toHaveLength(12);
    expect(() => scheduleAt(monthly.schedule, from, from + 86_400_000)).toThrow("Edit this routine");
  });

  it("keeps daily cron projections visible throughout a full month", () => {
    const first = new Date(2026, 9, 1).getTime();
    const nextMonth = new Date(2026, 10, 1).getTime();
    const daily: Routine = { ...monthly, nextRunAt: first, schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" } };
    expect(projectedRoutineItems([daily], [], first, nextMonth)).toHaveLength(31);
  });

  it("projects future recurring entries but does not duplicate run receipts", () => {
    const monday = startOfDay(new Date(2026, 7, 31, 12).getTime());
    const routine: Routine = {
      id: "r1",
      name: "Brief",
      prompt: "Summarize",
      target: "bot",
      botId: "b1",
      runOn: "maus",
      enabled: true,
      schedule: { type: "daily", time: "09:00", weekdays: [1, 2] },
      durationMinutes: 30,
      nextRunAt: atLocalTime(monday, "09:00"),
      createdAt: monday - 100,
      updatedAt: monday - 100,
    };
    const receiptAt = atLocalTime(monday, "09:00");
    const items = projectedRoutineItems(
      [routine],
      [{
        id: "run1",
        routineId: routine.id,
        routineName: routine.name,
        target: "bot",
        botId: routine.botId,
        runOn: "maus",
        scheduledFor: receiptAt,
        status: "completed",
        manual: false,
        createdAt: receiptAt,
      }],
      monday,
      monday + 3 * 86_400_000,
    );
    expect(items).toHaveLength(2);
    expect(items.map((item) => new Date(item.at).getDay())).toEqual([1, 2]);
    expect(items[0]?.run?.id).toBe("run1");
  });

  it("shows one next interval occurrence instead of filling the calendar", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const receiptAt = from;
    const routine: Routine = {
      id: "interval-routine",
      name: "Pulse",
      prompt: "Check status",
      target: "bot",
      botId: "b1",
      runOn: "maus",
      enabled: true,
      schedule: { type: "interval", everyMinutes: 5, anchorAt: from },
      durationMinutes: 30,
      nextRunAt: from + 5 * 60_000,
      createdAt: from,
      updatedAt: from,
    };
    const items = projectedRoutineItems(
      [routine],
      [{
        id: "interval-run",
        routineId: routine.id,
        routineName: routine.name,
        target: "bot",
        botId: routine.botId,
        runOn: "maus",
        scheduledFor: receiptAt,
        status: "completed",
        manual: false,
        createdAt: receiptAt,
      }],
      from,
      from + 60 * 60_000,
    );

    expect(items).toHaveLength(2);
    expect(items[0]?.run?.id).toBe("interval-run");
    expect(items[1]?.at).toBe(from + 5 * 60_000);
    expect(items[1]?.run).toBeNull();
  });

  it("does not resurrect an interval occurrence the scheduler skipped", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const routine: Routine = {
      id: "interval-routine",
      name: "Pulse",
      prompt: "Check status",
      target: "bot",
      botId: "b1",
      runOn: "maus",
      enabled: true,
      schedule: { type: "interval", everyMinutes: 5, anchorAt: from },
      durationMinutes: 30,
      nextRunAt: from + 15 * 60_000,
      createdAt: from,
      updatedAt: from,
    };

    const items = projectedRoutineItems([routine], [], from, from + 60 * 60_000);

    expect(items.map((item) => item.at)).toEqual([from + 15 * 60_000]);
  });

  it("caps dense interval receipts so a week view stays responsive", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const routine: Routine = {
      id: "interval-routine",
      name: "Pulse",
      prompt: "Check status",
      target: "bot",
      botId: "b1",
      runOn: "maus",
      enabled: false,
      schedule: { type: "interval", everyMinutes: 5, anchorAt: from },
      durationMinutes: 30,
      nextRunAt: null,
      createdAt: from,
      updatedAt: from,
    };
    const runs: RoutineRun[] = Array.from({ length: 100 }, (_, index) => ({
      id: `run-${index}`,
      routineId: routine.id,
      routineName: routine.name,
      target: "bot",
      botId: routine.botId,
      runOn: "maus",
      scheduledFor: from + index * 5 * 60_000,
      status: "completed",
      manual: false,
      createdAt: from + index * 5 * 60_000,
    }));

    const items = projectedRoutineItems([routine], runs, from, from + 24 * 60 * 60_000);

    expect(items).toHaveLength(12);
    expect(items.at(-1)?.at).toBe(from + 99 * 5 * 60_000);
  });

  it("keeps queued, running, and waiting receipts outside the terminal history cap", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const terminalRuns: RoutineRun[] = Array.from({ length: 20 }, (_, index) => ({
      id: `completed-run-${index}`,
      routineId: "interval-routine",
      routineName: "Pulse",
      target: "bot",
      botId: "b1",
      runOn: "maus",
      scheduledFor: from + (index + 3) * 5 * 60_000,
      status: "completed",
      manual: false,
      createdAt: from + (index + 3) * 5 * 60_000,
    }));
    const activeRuns: RoutineRun[] = (["queued", "running", "waiting"] as const).map((status, index) => ({
      id: `${status}-run`,
      routineId: "interval-routine",
      routineName: "Pulse",
      target: "bot",
      botId: "b1",
      runOn: "maus",
      scheduledFor: from + index * 5 * 60_000,
      status,
      manual: false,
      createdAt: from + index * 5 * 60_000,
    }));

    const items = projectedRoutineItems(
      [],
      [...activeRuns, ...terminalRuns],
      from,
      from + 24 * 60 * 60_000,
    );

    expect(items.filter((item) => item.run?.status === "completed")).toHaveLength(12);
    expect(items.filter((item) => item.run?.status === "queued")).toHaveLength(1);
    expect(items.filter((item) => item.run?.status === "running")).toHaveLength(1);
    expect(items.filter((item) => item.run?.status === "waiting")).toHaveLength(1);
  });

  it("keeps dense history bounded after its routine is deleted", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const runs: RoutineRun[] = Array.from({ length: 100 }, (_, index) => ({
      id: `orphaned-run-${index}`,
      routineId: "deleted-interval-routine",
      routineName: "Deleted pulse",
      target: "bot",
      botId: "b1",
      runOn: "maus",
      scheduledFor: from + index * 5 * 60_000,
      status: "completed",
      manual: false,
      createdAt: from + index * 5 * 60_000,
    }));

    const items = projectedRoutineItems([], runs, from, from + 24 * 60 * 60_000);

    expect(items).toHaveLength(12);
    expect(items.at(-1)?.at).toBe(from + 99 * 5 * 60_000);
  });
});

describe("calendarRangeLabel", () => {
  const label = (from: Date, days: number) => calendarRangeLabel(from.getTime(), days).replace(/\s+/g, " ");

  it("names one day, a week inside a month and a week across a year in the app language", () => {
    expect(label(new Date(2026, 4, 3), 1)).toBe("May 3, 2026");
    expect(label(new Date(2026, 4, 3), 7)).toBe("May 3 – 9, 2026");
    expect(label(new Date(2026, 11, 29), 7)).toBe("Dec 29, 2026 – Jan 4, 2027");
    try {
      setLocale("pt-br");
      expect(label(new Date(2026, 4, 3), 1)).toBe("3 de maio de 2026");
      expect(label(new Date(2026, 4, 3), 7)).toBe("3 – 9 de maio de 2026");
      expect(label(new Date(2026, 11, 29), 7)).toBe("29 de dez. de 2026 – 4 de jan. de 2027");
    } finally {
      setLocale("en");
    }
  });
});
