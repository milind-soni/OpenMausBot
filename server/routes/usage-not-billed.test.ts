import { describe, expect, it } from "vitest";

import { summarizeUsage, type UsageRow } from "../usage-ledger.ts";

const row = (instanceId: string, costUsd: number | null): UsageRow => ({
  at: "2026-09-15T08:00:00.000Z", botId: "b", botName: "B", threadId: "t", instanceId, driverKind: "claudeAgent", model: "m", input: 10, output: 5, costUsd, trigger: { kind: "owner" },
});

const notBilledShare = (rows: UsageRow[], onPlan: (instanceId: string) => boolean) => summarizeUsage(rows, "bot", null, null, onPlan).notBilled;

describe("the part of a period's dollars nobody is billed", () => {
  it("adds up only priced turns on engines signed in with a subscription, asking about each engine once", () => {
    const asked: string[] = [];
    const onPlan = (instanceId: string) => { asked.push(instanceId); return instanceId === "claude"; };
    const rows = [row("claude", 0.5), row("claude", 0.25), row("claude", null), row("claude", 0), row("openai", 2), row("openai", 1)];
    expect(notBilledShare(rows, onPlan)).toEqual({ usd: 0.75, turns: 2 });
    expect(asked).toEqual(["claude", "openai"]);
    expect(notBilledShare([], onPlan)).toEqual({ usd: 0, turns: 0 });
  });

  it("prefers recorded row billing over live engine sign-in state", () => {
    const asked: string[] = [];
    const onPlan = (instanceId: string) => { asked.push(instanceId); return instanceId === "openai"; };
    const rows: UsageRow[] = [
      { ...row("claude", 0.75), billing: "subscription" },
      { ...row("openai", 1.25), billing: "metered" },
      { ...row("qwen", 2), billing: "local" },
      row("openai", 0.5),
    ];
    expect(notBilledShare(rows, onPlan)).toEqual({ usd: 3.25, turns: 3, localUsd: 2, localTurns: 1 });
    expect(asked).toEqual(["openai"]);
  });

  it("counts a turn split into a row per model once", () => {
    const rows: UsageRow[] = [
      { ...row("claude", 0.5), turnId: "turn-1", billing: "subscription" },
      { ...row("claude", 0.25), turnId: "turn-1", model: "haiku", billing: "subscription" },
      { ...row("qwen", 1), turnId: "turn-2", billing: "local" },
      { ...row("qwen", 1), turnId: "turn-2", model: "small", billing: "local" },
      { ...row("claude", 0.25), turnId: "turn-1", threadId: "other", billing: "subscription" },
    ];
    expect(notBilledShare(rows, () => false)).toEqual({ usd: 3, turns: 3, localUsd: 2, localTurns: 1 });
  });
});
