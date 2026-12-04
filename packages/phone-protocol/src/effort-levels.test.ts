import { describe, expect, it } from "vitest";
import { offeredEffortLevels } from "./effort-levels.ts";

describe("offeredEffortLevels", () => {
  it("derives effort levels from effort-named variants before falling back to capability levels", () => {
    const instance = {
      models: { options: [{ id: "swe-2-1-medium", variants: [{ id: "swe-2-1-medium" }, { id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }] }] },
      adapter: { capabilities: { effortLevels: ["low", "high"] } },
    };
    expect(offeredEffortLevels(instance, "swe-2-1-medium")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("prefers declared model effort levels over derived variants, then instance and adapter capability levels", () => {
    const base = { models: { options: [{ id: "m1", effortLevels: ["low", "medium"], variants: [{ id: "high" }] }, { id: "m2", variants: [{ id: "not-an-effort" }] }] } };
    expect(offeredEffortLevels(base, "m1")).toEqual(["low", "medium"]);
    expect(offeredEffortLevels({ ...base, adapter: { capabilities: { effortLevels: ["low", "max"] } } }, "m2")).toEqual(["low", "max"]);
    expect(offeredEffortLevels({ ...base, capabilities: { effortLevels: ["low"] } }, "m2")).toEqual(["low"]);
  });

  it("ignores non-effort variant IDs and unknown models", () => {
    expect(offeredEffortLevels({ models: { options: [{ id: "m1", variants: [{ id: "swe-2-1" }, { label: "low" }, null as never] }] } }, "m1")).toEqual([]);
    expect(offeredEffortLevels({ models: { options: [{ id: "m1", variants: [{ id: "low" }] }] } }, "other")).toEqual([]);
    expect(offeredEffortLevels(undefined, "m1")).toEqual([]);
  });
});
