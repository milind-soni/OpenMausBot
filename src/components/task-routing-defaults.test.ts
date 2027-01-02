import { describe, expect, it, vi } from "vitest";

import { applyTaskRoutingDefaultAfterSave, applyTaskRoutingDefaultToBots, createTaskRoutingDefaultsSaver, saveRoutingField, followPatchForDefaultChange } from "./task-routing-defaults";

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
    const second = applyTaskRoutingDefaultAfterSave(save({ enabled: false }), () => bots, { auto: true }, true, patch);
    expect(patch).not.toHaveBeenCalled();
    await Promise.resolve();
    writes[0]!.resolve();
    await first;
    expect(patch).not.toHaveBeenCalled();
    await Promise.resolve();
    writes[1]!.resolve();
    await second;
    expect(patch).toHaveBeenCalledTimes(2);

    const writesAgain: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const saveAgain = createTaskRoutingDefaultsSaver(() => new Promise<void>((resolve, reject) => writesAgain.push({ resolve, reject })));
    const kept = vi.fn();
    const earlier = applyTaskRoutingDefaultAfterSave(saveAgain({ enabled: true }), () => bots, { auto: true }, true, kept);
    const later = applyTaskRoutingDefaultAfterSave(saveAgain({ enabled: false }), () => bots, { auto: true }, true, kept);
    await Promise.resolve();
    writesAgain[0]!.resolve();
    await earlier;
    expect(kept).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    writesAgain[1]!.reject(new Error("no"));
    await later;
    expect(kept).toHaveBeenCalledTimes(2);

    const failed = createTaskRoutingDefaultsSaver(async () => { throw new Error("no"); });
    const skipped = vi.fn();
    await applyTaskRoutingDefaultAfterSave(failed({ enabled: true }), () => bots, { auto: true }, true, skipped);
    expect(skipped).not.toHaveBeenCalled();
  });
});

it("rebases concurrent changes to different defaults across page remounts", async () => {
  const store = {};
  const write = vi.fn(async () => {});
  const first = saveRoutingField(store, {}, { enabled: true }, { auto: true }, write);
  const second = saveRoutingField(store, {}, { free: haiku }, { tier: "free" }, write);
  await Promise.all([first, second]);
  expect(write).toHaveBeenLastCalledWith({ enabled: true, free: haiku });
  const failed = saveRoutingField(store, {}, { enabled: true }, { auto: true }, async () => { throw new Error("offline"); });
  const fresh = saveRoutingField(store, {}, { daily: haiku }, { tier: "daily" }, write);
  await expect(failed).rejects.toThrow("offline");
  await fresh;
  expect(write).toHaveBeenLastCalledWith({ daily: haiku });
});
