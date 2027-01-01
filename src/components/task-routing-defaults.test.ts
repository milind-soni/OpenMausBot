import { describe, expect, it, vi } from "vitest";

import { applyTaskRoutingDefaultAfterSave, applyTaskRoutingDefaultToBots, createTaskRoutingDefaultsSaver, followPatchForDefaultChange } from "./task-routing-defaults";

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

  it("resets bots only after the queued default save lands, and skips the reset on failure", async () => {
    const writes: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const save = createTaskRoutingDefaultsSaver(() => new Promise<void>((resolve, reject) => writes.push({ resolve, reject })));
    const patch = vi.fn();
    const first = save({ enabled: true });
    const second = applyTaskRoutingDefaultAfterSave(save({ enabled: false }), bots, { auto: true }, true, patch);
    expect(patch).not.toHaveBeenCalled();
    writes[0]!.resolve();
    await Promise.resolve();
    expect(patch).not.toHaveBeenCalled();
    writes[1]!.resolve();
    await first;
    await second;
    expect(patch).toHaveBeenCalledTimes(2);

    const failed = createTaskRoutingDefaultsSaver(async () => { throw new Error("no"); });
    const skipped = vi.fn();
    await applyTaskRoutingDefaultAfterSave(failed({ enabled: true }), bots, { auto: true }, true, skipped);
    expect(skipped).not.toHaveBeenCalled();
  });
});
