import { describe, expect, it, vi } from "vitest";

import type { Decider } from "./index.ts";
import { decideTurnModel, turnModelReady } from "./turn-model.ts";

const signals = { text: "arruma o login", attachments: 0, priorTurnUsedTools: false };
const answer = (choice = "deep", pTop = 0.95) => ({ ok: true as const, provider: "jev" as const, latencyMs: 1,
  answers: { type: "choice" as const, choice, pTop, margin: 0.9, probabilities: { [choice]: pTop } } });
const mockDecider = (result: ReturnType<typeof answer> | { ok: false; reason: "timeout" } = answer()) =>
  ({ choose: vi.fn().mockResolvedValue(result) }) as unknown as Pick<Decider, "choose">;

describe("task-tier decision", () => {
  it("is off until the job is switched on", () => {
    expect(turnModelReady({ decider: { enabled: true, key: "tsk_test" } })).toBe(false);
    expect(turnModelReady({ decider: { enabled: true, key: "tsk_test", jobs: { turnModel: true } } })).toBe(true);
  });

  it("returns the chosen tier when the decision is sure enough", async () => {
    const decider = mockDecider();
    expect(await decideTurnModel(decider, signals)).toEqual({ tier: "deep", probability: 0.95 });
  });

  it("falls open when the decision is unsure or the helper fails", async () => {
    expect(await decideTurnModel(mockDecider(answer("light", 0.4)), signals)).toBeUndefined();
    expect(await decideTurnModel(mockDecider({ ok: false, reason: "timeout" }), signals)).toBeUndefined();
  });
});
