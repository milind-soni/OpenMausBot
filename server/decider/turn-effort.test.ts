import { describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "../contracts.ts";
import { createDecider, deciderAccount } from "./index.ts";
import type { Decider } from "./index.ts";
import {
  autoEffortEligible, decideTurnEffort, effortAsVariant, previousAutoEffort, priorTurnUsedTools, resolveTurnEffort, turnEffortLevels, turnEffortMessage, turnEffortRequest,
} from "./turn-effort.ts";

const levels = ["low", "medium", "high"] as const;
const signals = { text: "arruma o login", attachments: 0, priorTurnUsedTools: false };
const config = { decider: { enabled: true, key: "tsk_test", jobs: { turnEffort: true } } };
const answer = (choice = "high", pTop = 0.95) => ({ ok: true as const, provider: "jev" as const, latencyMs: 1,
  answers: { type: "choice" as const, choice, pTop, margin: 0.9, probabilities: { [choice]: pTop } } });
const mockDecider = (result: ReturnType<typeof answer> = answer()) => ({ choose: vi.fn().mockResolvedValue(result) }) as unknown as Pick<Decider, "choose">;
const instance = (effortLevels = ["low", "medium", "high", "max"]) => ({
  models: { default: "m", options: [{ id: "m", label: "M" }] },
  adapter: { capabilities: { effortLevels } },
}) as unknown as ProviderInstance;

describe("automatic turn effort", () => {
  it("is eligible only while the bot or thread names no effort or variant, and the model offers a choice", () => {
    expect(autoEffortEligible({}, levels)).toBe(true);
    expect(autoEffortEligible({ effort: "high" }, levels)).toBe(false);
    expect(autoEffortEligible({ variant: "thinking" }, levels)).toBe(false);
    expect(autoEffortEligible({}, [])).toBe(false);
    expect(autoEffortEligible({}, undefined)).toBe(false);
  });

  it("sends the message, attachments and previous tool use, bounded, and honors the chosen level", async () => {
    const decider = mockDecider();
    const text = "x".repeat(9_000);
    expect(await decideTurnEffort(decider, { text, attachments: 2, priorTurnUsedTools: true }, levels)).toBe("high");
    expect(decider.choose).toHaveBeenCalledWith("turnEffort", {
      message: "x".repeat(8_000), attachments: 2, priorTurnUsedTools: true, effortLevels: levels,
    }, expect.any(Object), { signal: undefined });
  });

  it.each(["arruma o login", "исправь вход", "fix the login"])("passes the message through without an English classifier: %s", async (text) => {
    const decider = mockDecider();
    expect(await decideTurnEffort(decider, { ...signals, text }, levels)).toBe("high");
    expect(decider.choose).toHaveBeenCalledWith("turnEffort", expect.objectContaining({ message: text }), expect.any(Object), expect.any(Object));
  });

  it.each([answer("high", 0.79), answer("high", Number.NaN), answer("bogus")])("falls back to no effort on an uncertain or invalid choice", async (result) => {
    expect(await decideTurnEffort(mockDecider(result), signals, levels)).toBeUndefined();
  });

  it("answers a single offered level without calling the helper", async () => {
    const decider = mockDecider();
    expect(await decideTurnEffort(decider, signals, ["high"])).toBe("high");
    expect(await decideTurnEffort(decider, signals, [])).toBeUndefined();
    expect(decider.choose).not.toHaveBeenCalled();
  });

  it("falls back on an error, and never applies an answer that arrives after a stop", async () => {
    expect(await decideTurnEffort({ choose: vi.fn().mockRejectedValue(new Error("offline")) } as unknown as Decider, signals, levels)).toBeUndefined();
    const controller = new AbortController();
    controller.abort();
    const choose = mockDecider();
    expect(await decideTurnEffort(choose, signals, levels, controller.signal)).toBeUndefined();
    expect(choose.choose).not.toHaveBeenCalled();
    const late = new AbortController();
    const chosen = { choose: vi.fn(async () => { late.abort(); return answer(); }) };
    expect(await decideTurnEffort(chosen as unknown as Decider, signals, levels, late.signal)).toBeUndefined();
  });

  it("never sends an attachment's local path to the decision model", () => {
    const raw = 'Plan this <attached-file path="/Users/me/secret/client.pdf" name="client.pdf" /> and look at <attached-image path="/tmp/a b.png" name="a b.png" />';
    expect(turnEffortMessage(raw)).toEqual({ text: "Plan this and look at", attachments: 2 });
    expect(JSON.stringify(turnEffortMessage(raw))).not.toContain("/Users/");
    expect(turnEffortMessage("nothing attached")).toEqual({ text: "nothing attached", attachments: 0 });
  });

  it("reads only the previous turn's tools, ignoring the ask being answered", () => {
    const path = [
      { id: "one", role: "user" as const, kind: "text" as const },
      { id: "tool", role: "bot" as const, kind: "activity" as const },
      { id: "two", role: "user" as const, kind: "text" as const },
    ];
    expect(priorTurnUsedTools(path, "two")).toBe(true);
    expect(priorTurnUsedTools(path)).toBe(false);
    expect(priorTurnUsedTools(path.slice(0, 2), "tool")).toBe(false);
  });

  const route = { instanceId: "main", model: "m" };
  const previous = { messageId: "one", turnId: "turn", autoEffort: { ...route, effort: "high" as const } };
  const ask = { id: "one", role: "user", kind: "text" } as const;
  const reply = { id: "answer", role: "bot", kind: "text", turnTerminal: true, turnSucceeded: true, turnId: "turn", requestMessageId: "one" } as const;
  const current = { id: "two", role: "user", kind: "text" } as const;

  it("carries the last Auto level only from a finished reply to the request just before, on the same model", () => {
    const read = (path: Parameters<typeof previousAutoEffort>[0], request: Parameters<typeof previousAutoEffort>[2] = previous) =>
      previousAutoEffort(path, "two", request, route);
    expect(read([ask, reply, current])).toBe("high");
    expect(previousAutoEffort([ask, reply, current], "two", undefined, route)).toBeUndefined();
    for (const request of [
      { ...previous, stopped: true }, { ...previous, messageId: "other" }, { ...previous, turnId: "other" }, { ...previous, autoEffort: undefined },
      { ...previous, autoEffort: { ...previous.autoEffort, model: "other" } }, { ...previous, autoEffort: { ...previous.autoEffort, instanceId: "other" } },
    ]) expect(read([ask, reply, current], request)).toBeUndefined();
    for (const change of [{ turnSucceeded: false }, { turnTerminal: false }, { requestMessageId: undefined }]) {
      expect(read([ask, { ...reply, ...change }, current])).toBeUndefined();
    }
    const fresh = { id: "fresh", role: "bot", kind: "compaction", compaction: {
      by: "person", summary: "", firstKeptId: "", foldedThroughId: "one", tokensBefore: 0, fresh: true,
    } } as const;
    expect(read([ask, reply, fresh, current])).toBeUndefined();
    expect(read([ask, reply, { ...ask, id: "between" }, current])).toBeUndefined();
    expect(read([ask, reply])).toBeUndefined();
  });

  it("adds the previous level to the request only when it is still offered, and leaves the choice to the model", async () => {
    const input = { ...turnEffortMessage("Go ahead"), priorTurnUsedTools: false, previousEffort: "high" as const };
    expect(turnEffortRequest(input, levels).state).toEqual({
      message: "Go ahead", attachments: 0, priorTurnUsedTools: false, previousEffort: "high", effortLevels: levels,
    });
    expect(turnEffortRequest(input, ["low", "medium"])).toEqual(turnEffortRequest({ ...input, previousEffort: undefined }, ["low", "medium"]));
    expect(await decideTurnEffort(mockDecider(answer("low")), input, levels)).toBe("low");
    expect(await decideTurnEffort(mockDecider(answer("low", 0.79)), input, levels)).toBeUndefined();
  });

  it("offers only the model's own levels and stays off for a fixed effort or no own key", () => {
    const bot = { model: "limited" };
    const limited = { models: { default: "limited", options: [{ id: "limited", label: "Limited", effortLevels: ["low", "high"] }] }, adapter: { capabilities: { effortLevels: ["low", "medium", "high", "max"] } } } as unknown as ProviderInstance;
    expect(turnEffortLevels(config, bot, limited)).toEqual(["low", "high"]);
    expect(turnEffortLevels(config, { ...bot, effort: "high" as const }, limited)).toBeUndefined();
    expect(turnEffortLevels({ decider: { enabled: true } }, bot, limited)).toBeUndefined();
    expect(turnEffortLevels({ decider: { enabled: true, key: "tsk_test" } }, bot, limited), "off until switched on in Helpers").toBeUndefined();
    expect(turnEffortLevels({ decider: { ...config.decider, jobs: { turnEffort: false } } }, bot, limited)).toBeUndefined();
    expect(turnEffortLevels(config, bot, instance())).toEqual(["low", "medium", "high", "max"]);
  });

  it("stays off for Cloud's included decisions, which the relay does not accept", () => {
    vi.stubEnv("OMB_CLOUD_DECIDER_URL", "https://cloud.example.test/api/cloud/services/decider");
    vi.stubEnv("OMB_CLOUD_DECIDER_TOKEN", "included-token");
    try {
      expect(deciderAccount({}, "turnEffort")).toBeNull();
      expect(turnEffortLevels({}, { model: "m" }, instance())).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses the real provider parser and fails safely on timeout", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ answers: { answer: { type: "choice", choice: "high", probabilities: { low: 0.02, medium: 0.03, high: 0.95 } } } })));
    const decider = createDecider({ config: () => config, fetch });
    expect(await decideTurnEffort(decider, signals, levels)).toBe("high");
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.stringify(fetch.mock.calls)).toContain("arruma o login");
    const slow = createDecider({ config: () => config, fetch: (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout")))) });
    expect(await decideTurnEffort(slow, signals, levels)).toBeUndefined();
  });

  it("resolves an eligible turn and leaves a fixed effort alone", async () => {
    const decider = mockDecider();
    expect(await resolveTurnEffort(config, decider, { model: "m" }, instance(), { text: "plan the migration", attachments: 1, priorTurnUsedTools: false })).toBe("high");
    expect(await resolveTurnEffort(config, decider, { model: "m", effort: "low" }, instance(), { text: "hi", attachments: 0, priorTurnUsedTools: false })).toBeUndefined();
  });
});

describe("Devin's thought_level variants as the effort ladder", () => {
  const models = { default: "swe-2-1-medium", options: [{ id: "swe-2-1-medium", label: "SWE 2.1", variants: [{ id: "swe-2-1-medium", label: "Default" }, { id: "low", label: "Low" }, { id: "high", label: "High" }] }] };
  const devin = { driverKind: "devinAgent", models, adapter: { capabilities: { modelVariants: true } } } as unknown as ProviderInstance;
  const otherVariantEngine = { driverKind: "copilotAgent", models, adapter: { capabilities: { modelVariants: true } } } as unknown as ProviderInstance;

  it("offers Devin's effort-named variants to the decider, and only while no variant is chosen", () => {
    expect(turnEffortLevels(config, { model: "swe-2-1-medium" }, devin)).toEqual(["low", "high"]);
    expect(turnEffortLevels(config, { model: "swe-2-1-medium", variant: "high" }, devin)).toBeUndefined();
    expect(turnEffortLevels(config, { model: "unknown-model" }, devin)).toBeUndefined();
  });

  it("leaves every other engine's levels alone, even with effort-named variants", () => {
    expect(turnEffortLevels(config, { model: "swe-2-1-medium" }, otherVariantEngine)).toBeUndefined();
    expect(effortAsVariant("swe-2-1-medium", "high", otherVariantEngine)).toBeUndefined();
  });

  it("bridges a decided effort into a variant the model advertises", () => {
    expect(effortAsVariant("swe-2-1-medium", "high", devin)).toBe("high");
  });

  it("refuses Devin without model variants, models without the effort variant, and no effort", () => {
    expect(effortAsVariant("swe-2-1-medium", "high", { driverKind: "devinAgent", models, adapter: { capabilities: {} } } as unknown as ProviderInstance)).toBeUndefined();
    expect(effortAsVariant("swe-2-1-medium", "medium", devin)).toBeUndefined();
    expect(effortAsVariant("unknown-model", "high", devin)).toBeUndefined();
    expect(effortAsVariant("swe-2-1-medium", undefined, devin)).toBeUndefined();
  });
});
