import { describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "./contracts.ts";
import type { Decider } from "./decider/index.ts";
import { resetTaskModelHolds } from "./task-routing-limits.ts";
import { resolveTaskRoutedTurn } from "./task-routing-turn.ts";
import type { RouteResult } from "./turn-route.ts";

const catalog = {
  default: "claude-sonnet-5",
  options: [
    { id: "claude-opus-5", label: "Claude Opus 5", contextWindow: 1_000_000 },
    { id: "claude-sonnet-5", label: "Claude Sonnet 5", contextWindow: 200_000 },
    { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", contextWindow: 200_000 },
  ],
};
const engine = {
  models: catalog, driverKind: "claudeAgent", enabled: true,
  adapter: { capabilities: { sessionModelSwitch: "in-session" as const, effortLevels: ["low", "medium", "high"] as const } },
} as unknown as ProviderInstance;
const route: RouteResult = { tier: null, model: "claude-sonnet-5" };
const tiers = {
  free: { instanceId: "claude", model: "claude-haiku-4-5" },
  daily: { instanceId: "claude", model: "claude-sonnet-5" },
  advanced: { instanceId: "claude", model: "claude-opus-5" },
};
const base = {
  enabled: true, pinned: false, imageRoute: false,
  fallback: { instanceId: "claude", model: "claude-sonnet-5" },
  route, tiers, engines: () => engine, images: 0, path: [], messageId: "m1",
  config: {}, decider: { choose: vi.fn() } as unknown as Pick<Decider, "choose">,
};

describe("resolveTaskRoutedTurn", () => {
  it("leaves a bot that has not opted in on today's route", async () => {
    expect(await resolveTaskRoutedTurn({ ...base, enabled: false, text: "thanks!" })).toEqual({ route });
  });

  it("leaves a pinned conversation model alone", async () => {
    expect(await resolveTaskRoutedTurn({ ...base, pinned: true, text: "thanks!" })).toEqual({ route });
  });

  it("uses the free tier for a short chat line", async () => {
    resetTaskModelHolds();
    const result = await resolveTaskRoutedTurn({ ...base, text: "thanks!" });
    expect(result.selection?.model).toBe("claude-haiku-4-5");
    expect(result.taskRoute).toMatchObject({ model: "Claude Haiku 4.5", tier: "free", reason: "free" });
    expect(result.stepEscalate).toBe("claude-opus-5");
  });

  it("uses daily when the free tier is held, and free again after the hold", async () => {
    const held = await resolveTaskRoutedTurn({ ...base, text: "thanks!", limited: (selection) => selection.model === "claude-haiku-4-5" });
    expect(held.taskRoute).toMatchObject({ tier: "daily", reason: "free-limit" });
    const open = await resolveTaskRoutedTurn({ ...base, text: "thanks!", limited: () => false });
    expect(open.taskRoute).toMatchObject({ tier: "free", reason: "free" });
  });

  it("uses advanced for hard debugging", async () => {
    const result = await resolveTaskRoutedTurn({ ...base, text: "debug the failing migration in server/index.ts" });
    expect(result.selection?.model).toBe("claude-opus-5");
    expect(result.taskRoute?.reason).toBe("task-advanced");
  });
});
