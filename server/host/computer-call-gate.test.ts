import { expect, it, vi } from "vitest";
import { createComputerCallGate } from "./computer-call-gate.ts";
import type { AutoVmClaimSlot } from "../auto-vm-claims.ts";

it.each([5_000, 5_001, 8_000, 45_000, 45_001])("checks concurrent startup at %i ms", async (duration) => {
  vi.useFakeTimers();
  try {
    const owner = { threadId: "t", generation: "g", botId: "b" };
    const start = Date.now();
    const slot: AutoVmClaimSlot = {
      owner, lazy: true,
      claim: async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(duration);
        slot.localVmStartup = { start, end: Date.now() };
      },
    };
    const gate = createComputerCallGate({
      autoVmClaims: new Map([["t", slot]]),
      sharedVm: { snapshot: () => ({ held: false, helpReason: null }), takeSequence: () => 0 },
      computerGateAnswers: {
        waitForClaim: async (claim: Promise<void>) => { await claim; return false; },
        personCame: () => false,
        waited: () => "expired",
      },
      turnComputerResources: new Map(),
      internalCapabilityIsActive: () => true,
      COMPUTER_CALL_WAIT_MS: 45_000, COMPUTER_CALL_ACT_WITHIN_MS: 5_000,
      COMPUTER_CALL_POLL_MS: 250, COMPUTER_WAIT_MAX_MS: 60_000,
    } as unknown as Parameters<typeof createComputerCallGate>[0]);
    const [first, second] = await Promise.all([gate(owner), gate(owner)]);
    expect(first.held).toBe(duration > 45_000);
    expect(first.takeSequence).toBe(duration > 45_000 ? undefined : 0);
    expect(first.startupMs).toBe(duration > 45_000 ? undefined : duration);
    expect(second.held).toBe(duration > 5_000);
    expect(second.startupMs).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
