import { describe, expect, it } from "vitest";
import { compareTargets } from "../compare-browser-targets.ts";
import { matchesRefusal } from "./agent-target-cases.ts";

function sample(name: string, passed: boolean, actionMs = 10, wrong = false, expected = "target") {
  return { name, round: 0, expected, passed, wrong, actionMs, openMs: 7 };
}
function report(...samples: ReturnType<typeof sample>[]) {
  return {
    suite: "all", rounds: 1, total: samples.length, passed: samples.filter(s => s.passed).length,
    wrong: samples.filter(s => s.wrong).length, os: "linux", node: "v24", arch: "x64", samples,
  };
}

describe("matched browser trials", () => {
  it("requires the expected refusal even when no press was recorded", () => {
    expect(matchesRefusal("stale-ref", "The action changed. Take a fresh snapshot.")).toBe(true);
    expect(matchesRefusal("stale-ref", "The element is gone.")).toBe(true);
    expect(matchesRefusal("stale-ref", "Element not found: #stale")).toBe(false);
    expect(matchesRefusal("stale-ref", "The element is covered by another control.")).toBe(false);
    expect(matchesRefusal("covered", "The element is disabled.")).toBe(false);
    expect(matchesRefusal("ambiguous", "The script stopped at line 1: Step 1 (click) failed: Multiple elements match.")).toBe(true);
    expect(matchesRefusal("ambiguous", "Timed out waiting for multiple elements match")).toBe(false);
  });

  it("counts a loss even when a gain offsets it, and excludes those cases and refusals from the action clock", () => {
    const before = report(sample("gain", false, 999), sample("loss", true), sample("blocked", true, 750, false, "covered"), sample("slow", true, 20));
    const after = report(sample("gain", true), sample("loss", false, 1, true), sample("blocked", true, 250, false, "covered"), sample("slow", true, 30));
    const result = compareTargets([before, after]);
    expect(result).toMatchObject({
      trials: 4, passedBefore: 3, passedAfter: 3, gained: 1, lost: 1, newWrong: 1,
      lostCases: ["loss"], wrongAfter: 1,
      actionMs: { pairs: 1, p50: { before: 20, after: 30, delta: 10, percent: 50 } },
      totalMs: { p95: { before: 27, after: 37 } },
      refusalMs: { pairs: 1, p50: { delta: -500 } },
    });
  });

  it("keeps the same case mix across sessions and reports percentiles without rounding first", () => {
    const first = report(sample("a", true, 4), sample("b", true, 100));
    const next = report(sample("a", true, 2), sample("b", false, 500));
    const result = compareTargets([first, first, first, next]);
    expect(result.lostCases).toEqual(["b"]);
    expect(result.actionMs).toMatchObject({ pairs: 2, p50: { before: 4, after: 3, percent: -25 }, p95: { after: 4 } });
  });

  it("separates paired changes from the change in pooled medians", () => {
    const a = report(sample("one", true, 1), sample("two", true, 50), sample("three", true, 100));
    const b = report(sample("one", true, 51), sample("two", true, 49), sample("three", true, 99));
    const result = compareTargets([a, b]);
    expect(result.actionMs).toMatchObject({
      p50: { before: 50, after: 51, delta: 1 },
      paired: { faster: 2, slower: 1, tied: 0, medianDelta: -1 },
    });
    expect(result.observationMs?.paired).toEqual({ faster: 0, slower: 0, tied: 3, medianDelta: 0 });
    expect(result.totalMs?.paired).toEqual(result.actionMs?.paired);
  });

  it("rejects negative durations and mixed observation clocks", () => {
    for (const bad of [{ actionMs: -1 }, { openMs: -1 }, { snapshotMs: 5 }, { actionMs: NaN }]) {
      const input = report({ ...sample("invalid", true), ...bad });
      expect(() => compareTargets([input, input])).toThrow(/Invalid trial/u);
    }
    const input = report(sample("one", true), sample("two", true));
    const { openMs, ...other } = input.samples[1]!;
    const mixed = { ...input, samples: [input.samples[0]!, { ...other, snapshotMs: openMs }] };
    expect(() => compareTargets([mixed, mixed])).toThrow(/Invalid trial/u);
  });

  it("reports no timing when there were no matched successes", () => {
    const result = compareTargets([report(sample("a", false)), report(sample("a", true))]);
    expect(result.actionMs).toBeNull();
    expect(result.gained).toBe(1);
  });

  it("rejects incomplete pairs, mixed timeouts, duplicate trials and mismatched expectations", () => {
    const source = report(sample("a", true));
    const repeated = report(sample("a", true), sample("a", true));
    expect(() => compareTargets([source])).toThrow();
    expect(() => compareTargets([source, { ...source, timeoutMs: 500 }])).toThrow();
    expect(() => compareTargets([repeated, repeated])).toThrow();
    expect(() => compareTargets([source, report(sample("a", true, 10, false, "covered"))])).toThrow();
    expect(() => compareTargets([source, { ...source, total: 3 }])).toThrow();
  });
});
