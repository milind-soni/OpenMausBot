import { describe, expect, it } from "vitest";

import { stopRoomTurns } from "./room-turn-stop.ts";

const turn = (threadId: string) => ({ group: { id: "room" }, threadId });

describe("stopRoomTurns", () => {
  it("revokes every turn before the first interrupt, and closes a thread's approvals once its own interrupt settles", async () => {
    const calls: string[] = [];
    let answerSlow!: () => void;
    const stopped = stopRoomTurns([turn("slow"), turn("quick"), turn("failing")], {
      cancelGroupTurnOperations: (_group, threadId) => calls.push(`cancel ${threadId}`),
      revokeInternalCapabilitiesForThread: (threadId) => calls.push(`revoke ${threadId}`),
      interruptTurn: (threadId) => {
        calls.push(`interrupt ${threadId}`);
        if (threadId === "slow") return new Promise<void>((resolve) => { answerSlow = resolve; });
        if (threadId === "failing") return Promise.reject(new Error("engine gone"));
        return Promise.resolve();
      },
      closeOpenApprovals: (threadId) => calls.push(`close ${threadId}`),
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(calls.slice(0, 6)).toEqual(["cancel slow", "revoke slow", "cancel quick", "revoke quick", "cancel failing", "revoke failing"]);
    expect(calls).toContain("close quick");
    expect(calls).toContain("close failing");
    expect(calls).not.toContain("close slow");

    answerSlow();
    const results = await stopped;
    expect(calls).toContain("close slow");
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
  });

  it("closes approvals for a thread whose engine is gone", async () => {
    const closed: string[] = [];
    await stopRoomTurns([turn("gone")], {
      cancelGroupTurnOperations: () => {},
      revokeInternalCapabilitiesForThread: () => {},
      interruptTurn: () => undefined,
      closeOpenApprovals: (threadId) => closed.push(threadId),
    });
    expect(closed).toEqual(["gone"]);
  });
  it("still stops the other room threads when one thread's cancel throws, and reports that failure", async () => {
    const calls: string[] = [];
    const results = await stopRoomTurns([turn("broken"), turn("next")], {
      cancelGroupTurnOperations: (_group, threadId) => {
        if (threadId === "broken") throw new Error("card write failed");
        calls.push(`cancel ${threadId}`);
      },
      revokeInternalCapabilitiesForThread: (threadId) => calls.push(`revoke ${threadId}`),
      interruptTurn: (threadId) => { calls.push(`interrupt ${threadId}`); return Promise.resolve(); },
      closeOpenApprovals: (threadId) => calls.push(`close ${threadId}`),
    });

    expect(calls).toEqual(expect.arrayContaining([
      "revoke broken", "interrupt broken", "close broken", "cancel next", "revoke next", "interrupt next", "close next",
    ]));
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
    expect((results[0] as PromiseRejectedResult).reason).toEqual(new Error("card write failed"));
  });
});
