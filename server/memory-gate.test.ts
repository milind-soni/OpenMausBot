import { describe, expect, it } from "vitest";
import { memoryGateLines, pressureHolds } from "./memory-gate.ts";

const MB = 1024 * 1024;

describe("memory gate lines", () => {
  it("keeps the built-in floor, engine and stall lines, and reads an operator's numbers", () => {
    expect(memoryGateLines({})).toEqual({ floorBytes: 320 * MB, floorShare: 0.1, engineBytes: null, stallPercent: 20, somePercent: 50, thrashPercent: 40 });
    expect(memoryGateLines({
      OMB_MEMORY_FLOOR_MB: "2048", OMB_MEMORY_FLOOR_PERCENT: "5", OMB_MEMORY_ENGINE_MB: "400",
      OMB_MEMORY_STALL_PERCENT: "30", OMB_MEMORY_SOME_PERCENT: "70", OMB_MEMORY_THRASH_PERCENT: "0",
    })).toEqual({ floorBytes: 2048 * MB, floorShare: 0.05, engineBytes: 400 * MB, stallPercent: 30, somePercent: 70, thrashPercent: 0 });
    expect(memoryGateLines({ OMB_MEMORY_ENGINE_MB: "0", OMB_MEMORY_STALL_PERCENT: "many" })).toMatchObject({ engineBytes: null, stallPercent: 20 });
  });

  it("holds until both stalls are under half their lines, and a line of 0 is off", () => {
    const lines = memoryGateLines({});
    expect(pressureHolds(false, { fullStall10: 19, someStall10: 49 }, lines)).toBe(false);
    expect(pressureHolds(false, { fullStall10: 20, someStall10: 0 }, lines)).toBe(true);
    expect(pressureHolds(false, { fullStall10: 0, someStall10: 50 }, lines)).toBe(true);
    expect(pressureHolds(true, { fullStall10: 15, someStall10: 20 }, lines)).toBe(true);
    expect(pressureHolds(true, { fullStall10: 9, someStall10: 24 }, lines)).toBe(false);
    const off = memoryGateLines({ OMB_MEMORY_STALL_PERCENT: "0", OMB_MEMORY_SOME_PERCENT: "0" });
    expect(pressureHolds(false, { fullStall10: 100, someStall10: 100 }, off)).toBe(false);
  });
});
