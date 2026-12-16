import { describe, expect, it } from "vitest";
import { handoffLimits } from "./handoff-limits.ts";

describe("handoffLimits", () => {
  it("defaults to 300 turns per request, 5 failures in a row and half an hour for a delegating bot's answer", () => {
    expect(handoffLimits({})).toEqual({ totalExecutions: 300, failedInARow: 5, decideWaitMs: 30 * 60_000 });
  });

  it("takes whole numbers from 1 and leaves the default for anything else", () => {
    expect(handoffLimits({ OMB_HANDOFF_MAX_TURNS: "40", OMB_HANDOFF_MAX_FAILURES: " 2 ", OMB_HANDOFF_DECIDE_WAIT_MS: "5000" }))
      .toEqual({ totalExecutions: 40, failedInARow: 2, decideWaitMs: 5000 });
    for (const bad of ["0", "-3", "1.5", "many", "", "Infinity"]) {
      expect(handoffLimits({ OMB_HANDOFF_MAX_TURNS: bad, OMB_HANDOFF_MAX_FAILURES: bad, OMB_HANDOFF_DECIDE_WAIT_MS: bad }))
        .toEqual({ totalExecutions: 300, failedInARow: 5, decideWaitMs: 30 * 60_000 });
    }
  });
});
