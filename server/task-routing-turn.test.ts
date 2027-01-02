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
  it("does not retry an attempted model, even if its hold expired", async () => {
    const result = await resolveTaskRoutedTurn({ ...base, text: "thanks!", attempted: [tiers.free, tiers.advanced] });
    expect(result.selection?.model).toBe(tiers.daily.model);
    expect(result.stepEscalate).toBeUndefined();
    await expect(resolveTaskRoutedTurn({ ...base, text: "thanks!", attempted: Object.values(tiers) })).rejects.toMatchObject({ status: 409 });
  });

  it("respects holds that arrive during classification, including for a later tool step", async () => {
    let held = false;
    const result = await resolveTaskRoutedTurn({
      ...base, text: "thanks!", limited: selection => held && selection.model !== tiers.daily.model,
      config: { decider: { enabled: true, key: "tsk_test", jobs: { turnModel: true } } },
      decider: { choose: vi.fn(async () => { held = true; return { ok: false }; }) } as unknown as Pick<Decider, "choose">,
    });
    expect(result.selection?.model).toBe(tiers.daily.model);
    expect(result.stepEscalate).toBeUndefined();
    await expect(resolveTaskRoutedTurn({ ...base, text: "debug", limited: () => true })).rejects.toMatchObject({ status: 409 });
  });

  it("skips a chat-only replacement for a workspace engine and respects model policy", async () => {
    const result = await resolveTaskRoutedTurn({
      ...base, text: "thanks!", tiers: { ...tiers, free: { ...tiers.free, instanceId: "chat" } },
      engines: id => id === "chat" ? { ...engine, driverKind: "openai-compat" } as ProviderInstance : engine,
      eligible: selection => selection.model !== tiers.advanced.model,
    });
    expect(result.selection?.model).toBe(tiers.daily.model);
    expect(result.stepEscalate).toBeUndefined();
  });

  it("sees failures before any assistant text and recognises short deep requests", async () => {
    const failed = await resolveTaskRoutedTurn({
      ...base, text: "retry", path: [{ id: "a", role: "bot", kind: "activity", turnSucceeded: false }],
    });
    expect(failed.taskRoute?.reason).toBe("failure");
    expect((await resolveTaskRoutedTurn({ ...base, text: "prove this theorem" })).taskRoute?.tier).toBe("advanced");
  });

  it("counts documents and does not copy an unrelated model's effort", async () => {
    const result = await resolveTaskRoutedTurn({ ...base, text: 'hi <attached-file path="doc.pdf" />', fallback: { ...base.fallback, effort: "high" } });
    expect(result.route.tier).toBe("complex");
    expect(result.route.effort).not.toBe("high");
  });

  it("honors local tool and image restrictions even for a known model", async () => {
    const local = { ...engine, models: { ...catalog, options: catalog.options.map(option =>
      option.id === tiers.daily.model ? option : { ...option, local: { vision: false, tools: false } }) } };
    for (const images of [0, 1]) {
      const result = await resolveTaskRoutedTurn({ ...base, engines: () => local, text: "debug this", images });
      expect(result.taskRoute?.tier).toBe("daily");
      expect(result.stepEscalate).toBeUndefined();
    }
  });

  it("does not send images to a native text-only DeepSeek model", async () => {
    const result = await resolveTaskRoutedTurn({
      ...base, images: 1, text: "look", tiers: { ...tiers, free: { ...tiers.free, model: "deepseek-official/deepseek-v4-flash" } },
    });
    expect(result.taskRoute?.tier).toBe("daily");
  });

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

  it("still skips a limited free tier when the classifier is unsure", async () => {
    const config = { decider: { enabled: true, key: "tsk_test", jobs: { turnModel: true } } };
    const decided = await resolveTaskRoutedTurn({
      ...base, text: "thanks!", config, limited: (selection) => selection.model === "claude-haiku-4-5",
      decider: { choose: vi.fn(async () => ({ ok: false })) } as unknown as Pick<Decider, "choose">,
    });
    expect(decided.taskRoute).toMatchObject({ tier: "daily", reason: "free-limit" });
  });

  it("still skips a free model that cannot see images when the classifier times out", async () => {
    const blind = {
      ...engine,
      models: { ...catalog, options: catalog.options.map((option) => option.id === "claude-haiku-4-5" ? { ...option, imageInput: false as const } : option) },
    } as unknown as ProviderInstance;
    const config = { decider: { enabled: true, key: "tsk_test", jobs: { turnModel: true } } };
    const decided = await resolveTaskRoutedTurn({
      ...base, text: "what is in this picture?", images: 1, engines: () => blind, config,
      decider: { choose: vi.fn(async () => { throw new Error("timeout"); }) } as unknown as Pick<Decider, "choose">,
    });
    expect(decided.selection?.model).not.toBe("claude-haiku-4-5");
    expect(decided.taskRoute?.reason).toBe("capability");
  });

  it("does not offer an in-session escalate onto another instance's advanced model", async () => {
    const other = { ...tiers, advanced: { instanceId: "anthropic", model: "claude-opus-5" } };
    const result = await resolveTaskRoutedTurn({ ...base, tiers: other, text: "thanks!" });
    expect(result.stepEscalate).toBeUndefined();
  });
});

describe("retry on the advanced tier", () => {
  it("runs a light request on the advanced tier, without asking the classifier", async () => {
    const decider = { choose: vi.fn() };
    const routed = await resolveTaskRoutedTurn({ ...base, text: "thanks", decider, manual: true });
    expect(routed.taskRoute).toMatchObject({ tier: "advanced", reason: "manual" });
    expect(routed.selection?.model).toBe(tiers.advanced.model);
    expect(decider.choose).not.toHaveBeenCalled();
  });

  it("refuses rather than silently running another model", async () => {
    const noAdvanced = { free: tiers.free, daily: tiers.daily };
    for (const change of [{ tiers: noAdvanced }, { enabled: false }, { pinned: true }, { limited: (selection: { model: string }) => selection.model === tiers.advanced.model }]) {
      await expect(resolveTaskRoutedTurn({ ...base, text: "thanks", ...change, manual: true })).rejects.toMatchObject({ status: 409 });
    }
  });

  it("lets a recovery attempt use another tier", async () => {
    const advanced = tiers.advanced;
    const routed = await resolveTaskRoutedTurn({ ...base, text: "thanks", manual: true, attempted: [advanced] });
    expect(routed.taskRoute?.tier).not.toBe("advanced");
    expect(routed.taskRoute?.reason).not.toBe("manual");
  });
});
