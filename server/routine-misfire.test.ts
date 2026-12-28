import { describe, expect, it } from "vitest";

import { sanitizeInput } from "./routine-input.ts";
import { loadRoutine } from "./routine-load.ts";
import type { Routine, RoutineInput } from "./routines.ts";

const NOW = Date.parse("2026-12-06T08:00:00Z");
const base: RoutineInput = { name: "Watch", prompt: "Keep an eye on my day.", botId: "chief", schedule: { type: "interval", everyMinutes: 15, anchorAt: NOW } };
const stored = (input: RoutineInput): Routine => ({ id: "r", ...sanitizeInput(input, NOW), nextRunAt: NOW, createdAt: NOW, updatedAt: NOW });

describe("what a routine does about what it missed while offline", () => {
  it("keeps the choice it was saved with, and only a catch-up run may carry a window", () => {
    expect(sanitizeInput(base, NOW)).not.toHaveProperty("misfire");
    expect(sanitizeInput({ ...base, misfire: "skip" }, NOW)).toMatchObject({ misfire: "skip" });
    expect(sanitizeInput({ ...base, misfire: "catch_up", catchUpMaxMinutes: 30 }, NOW)).toMatchObject({ misfire: "catch_up", catchUpMaxMinutes: 30 });
    expect(sanitizeInput({ ...base, misfire: "skip", catchUpMaxMinutes: 30 }, NOW)).not.toHaveProperty("catchUpMaxMinutes");
    expect(sanitizeInput({ ...base, misfire: "catch_up", catchUpMaxMinutes: null }, NOW)).not.toHaveProperty("catchUpMaxMinutes");
    expect(sanitizeInput({ ...base, misfire: null }, NOW)).not.toHaveProperty("misfire");
  });

  it("refuses a choice that is neither, and a window outside five minutes to seven days", () => {
    expect(() => sanitizeInput({ ...base, misfire: "later" } as unknown as RoutineInput, NOW)).toThrow("Choose skip or catch up");
    for (const catchUpMaxMinutes of [4, 10_081, 1.5]) {
      expect(() => sanitizeInput({ ...base, misfire: "catch_up", catchUpMaxMinutes }, NOW)).toThrow("between 5 minutes and 7 days");
    }
  });

  it("loads the choice back, and drops one it cannot read", () => {
    expect(loadRoutine(stored({ ...base, misfire: "skip" }), NOW)).toMatchObject({ misfire: "skip" });
    expect(loadRoutine(stored({ ...base, misfire: "catch_up", catchUpMaxMinutes: 30 }), NOW)).toMatchObject({ misfire: "catch_up", catchUpMaxMinutes: 30 });
    const broken = { ...stored(base), misfire: "later" } as unknown as Routine;
    expect(loadRoutine(broken, NOW)).not.toHaveProperty("misfire");
    const wide = { ...stored({ ...base, misfire: "catch_up" }), catchUpMaxMinutes: 99_999 } as Routine;
    expect(loadRoutine(wide, NOW)).not.toHaveProperty("catchUpMaxMinutes");
  });
});
