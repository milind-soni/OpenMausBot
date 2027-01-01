import { describe, expect, it, vi } from "vitest";

import { applyTaskRoutingDefaultToBots, followPatchForDefaultChange } from "./task-routing-defaults";

const haiku = { instanceId: "claude", model: "claude-haiku-4-5" };
const bots = [
  { id: "a", taskRouting: true, taskRoutingTiers: { free: haiku, daily: false as const } },
  { id: "b", taskRouting: false },
];

describe("apply app routing defaults to existing bots", () => {
  it("clears the changed field back to follow on every bot", () => {
    const patch = vi.fn();
    applyTaskRoutingDefaultToBots(bots, { auto: true }, true, patch);
    expect(patch.mock.calls).toEqual([
      ["a", { taskRouting: null }],
      ["b", { taskRouting: null }],
    ]);
    expect(followPatchForDefaultChange(bots[0]!, { tier: "free" })).toEqual({
      taskRoutingTiers: { free: null, daily: false },
    });
  });

  it("leaves every bot unchanged when the default is kept for new bots only", () => {
    const patch = vi.fn();
    applyTaskRoutingDefaultToBots(bots, { tier: "daily" }, false, patch);
    expect(patch).not.toHaveBeenCalled();
  });
});
