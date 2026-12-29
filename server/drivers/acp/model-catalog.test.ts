import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import type { ModelCatalog } from "../../contracts.ts";
import { readStartupModelCacheEntry, writeStartupModelCache } from "../../startup-model-catalog.ts";
import { acpDiscoveryProblem, AcpDiscoveryTimeoutError, discoverAcpModels } from "./custom-model-catalog.ts";
import { acpModelCatalog } from "./model-catalog.ts";

const FAKE_ACP_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const MODELS = Array.from({ length: 5 }, (_, index) => `fixture-model-${index}`);
const FIXED: ModelCatalog = { default: "agent-default", options: [{ id: "agent-default", label: "Default" }] };
const efforts = (value: string) => ({ currentValue: value, options: [{ value, name: value }] });

function read(variant: string, extra: Record<string, string> = {}): Promise<ModelCatalog> {
  return discoverAcpModels({
    ...process.env, FAKE_ACP_MODELS: MODELS.join(","),
    FAKE_ACP_VARIANTS: JSON.stringify(Object.fromEntries(MODELS.map((model) => [model, efforts(variant)]))), ...extra,
  }, FAKE_ACP_CLI, [], { passthrough: FIXED.options[0], variantLimit: 128 });
}

const effortsOf = (catalog: ModelCatalog) => Object.fromEntries(catalog.options.map((option) => [option.id, option.variants?.map((variant) => variant.id)]));

describe("ACP model catalog reads", () => {
  it("keeps an earlier read's efforts for the models a cut-short read did not reach, and reads again at the next start", async () => {
    const instanceId = `catalog-cut-${Math.random().toString(36).slice(2)}`;
    let next = () => read("high");
    const catalog = acpModelCatalog({ instanceId, fixed: FIXED, startFromSaved: true, resolve: () => next() });
    await catalog.refresh(true);
    expect(readStartupModelCacheEntry(instanceId)?.checkedAt).toBeGreaterThan(0);

    next = () => read("low", { FAKE_ACP_EXIT_ON_MODEL: MODELS[2] });
    await catalog.refresh(true);
    expect(catalog.models.options.map((option) => option.id)).toEqual(["agent-default", ...MODELS]);
    expect(effortsOf(catalog.models)).toEqual({
      "agent-default": undefined,
      [MODELS[0]]: ["low"], [MODELS[1]]: ["low"], [MODELS[2]]: ["high"], [MODELS[3]]: ["high"], [MODELS[4]]: ["high"],
    });
    expect(catalog.unconfirmed).toBe(false);
    expect(catalog.unreadable).toBeUndefined();
    expect(readStartupModelCacheEntry(instanceId)?.checkedAt).toBe(0);

    expect(catalog.mergeVariants(MODELS[0], [])).toBe(true);
    expect(readStartupModelCacheEntry(instanceId)?.checkedAt).toBe(0);
  });

  it("marks the efforts it kept from an earlier read as unconfirmed until the model is read again", async () => {
    const unconfirmed = () => catalog.models.options.filter((option) => option.variantsUnconfirmed).map((option) => option.id);
    let next = () => read("high");
    const catalog = acpModelCatalog({ instanceId: `catalog-kept-${Math.random().toString(36).slice(2)}`, fixed: FIXED, startFromSaved: true, resolve: () => next() });
    await catalog.refresh(true);
    expect(unconfirmed()).toEqual([]);

    next = () => read("low", { FAKE_ACP_EXIT_ON_MODEL: MODELS[2] });
    await catalog.refresh(true);
    expect(unconfirmed()).toEqual([MODELS[2], MODELS[3], MODELS[4]]);

    expect(catalog.mergeVariants(MODELS[2]!, [{ id: "high", label: "high" }])).toBe(true);
    expect(unconfirmed()).toEqual([MODELS[3], MODELS[4]]);

    next = () => read("low");
    await catalog.refresh(true);
    expect(unconfirmed()).toEqual([]);
  });

  it("keeps a confirmed empty ladder instead of resurrecting the one an earlier read found", async () => {
    const instanceId = `catalog-empty-${Math.random().toString(36).slice(2)}`;
    const withLadder = (variants: Array<{ id: string; label: string }>): ModelCatalog => ({
      default: MODELS[0], options: MODELS.map((id) => ({ id, label: id, variants })),
    });
    let next = () => Promise.resolve(withLadder([{ id: "high", label: "High" }]));
    const catalog = acpModelCatalog({ instanceId, fixed: FIXED, startFromSaved: true, resolve: () => next() });
    await catalog.refresh(true);
    expect(effortsOf(catalog.models)[MODELS[0]]).toEqual(["high"]);

    next = () => Promise.resolve(withLadder([]));
    await catalog.refresh(true);
    expect(catalog.models.options[0]?.variants).toEqual([]);
    expect(readStartupModelCacheEntry(instanceId)?.catalog.options[0]?.variants).toEqual([]);
  });

  it("keeps a fully confirmed read confirmed across a targeted variant merge", async () => {
    const instanceId = `catalog-confirmed-${Math.random().toString(36).slice(2)}`;
    const catalog = acpModelCatalog({ instanceId, fixed: FIXED, startFromSaved: true, resolve: () => read("high") });
    await catalog.refresh(true);
    expect(readStartupModelCacheEntry(instanceId)?.checkedAt).toBeGreaterThan(0);

    expect(catalog.mergeVariants(MODELS[0], [])).toBe(true);
    expect(readStartupModelCacheEntry(instanceId)?.checkedAt).toBeGreaterThan(0);
  });

  it("keeps the confirmed account read timestamp when a later merge rewrites the cache", async () => {
    const instanceId = `catalog-read-at-${Math.random().toString(36).slice(2)}`;
    const catalog = acpModelCatalog({ instanceId, fixed: FIXED, startFromSaved: true, resolve: () => read("high") });
    await catalog.refresh(true);
    const readAt = readStartupModelCacheEntry(instanceId)?.checkedAt;
    expect(readAt).toBeGreaterThan(0);

    const now = vi.spyOn(Date, "now").mockReturnValue(readAt! + 6 * 60 * 60_000);
    try {
      expect(catalog.mergeVariants(MODELS[0], [])).toBe(true);
      expect(readStartupModelCacheEntry(instanceId)?.checkedAt).toBe(readAt);
    } finally {
      now.mockRestore();
    }
  });

  it("keeps the cache unconfirmed when variants merge before this process read the account models", () => {
    const instanceId = `catalog-before-read-${Math.random().toString(36).slice(2)}`;
    const catalog = acpModelCatalog({ instanceId, fixed: FIXED, startFromSaved: false, resolve: () => read("high") });
    expect(catalog.mergeVariants("agent-default", [])).toBe(true);
    expect(readStartupModelCacheEntry(instanceId)?.checkedAt).toBe(0);
  });


  it("records a confirmed empty ladder as confirmed, persistently, instead of as no answer", () => {
    const instanceId = `catalog-empty-${Math.random().toString(36).slice(2)}`;
    const catalog = acpModelCatalog({ instanceId, fixed: {
      default: "model", options: [{ id: "model", label: "Model", variants: [{ id: "high", label: "High" }] }],
    }, startFromSaved: false });
    expect(catalog.mergeVariants("model", [])).toBe(true);
    expect(catalog.models.options[0]?.variants).toEqual([]);
    expect(catalog.mergeVariants("model", [])).toBe(false);
    expect(readStartupModelCacheEntry(instanceId)?.catalog.options[0]?.variants).toEqual([]);
  });

  it("says why a read failed while the list is unconfirmed, and forgets it once a read succeeds", async () => {
    let next: () => Promise<ModelCatalog> = () => Promise.reject(new AcpDiscoveryTimeoutError("ACP model discovery timed out."));
    const catalog = acpModelCatalog({
      instanceId: `catalog-why-${Math.random().toString(36).slice(2)}`, fixed: FIXED, startFromSaved: false,
      resolve: () => next(), explain: (error) => acpDiscoveryProblem(error),
    });
    await catalog.refresh(true);
    expect(catalog.models).toEqual(FIXED);
    expect(catalog.unconfirmed).toBe(true);
    expect(catalog.unreadable).toBe("timedOut");

    next = () => Promise.reject(new Error("ACP agent closed during model discovery."));
    await catalog.refresh(true);
    expect(catalog.unreadable).toBe("failed");

    next = () => read("high");
    await catalog.refresh(true);
    expect(catalog.unconfirmed).toBe(false);
    expect(catalog.unreadable).toBeUndefined();

    // A failure after a good read leaves that read's list standing, with nothing to explain.
    next = () => Promise.reject(new AcpDiscoveryTimeoutError("ACP model discovery timed out."));
    await catalog.refresh(true);
    expect(catalog.models.options).toHaveLength(MODELS.length + 1);
    expect(catalog.unreadable).toBeUndefined();
  });

  it("replaces a saved list an older build left on a withdrawn default, and keeps every other saved list", () => {
    const list = (id: string): ModelCatalog => ({ default: id, options: [{ id, label: id }] });
    const start = (saved: ModelCatalog, build: string | undefined) => {
      const instanceId = `catalog-withdrawn-${Math.random().toString(36).slice(2)}`;
      writeStartupModelCache(instanceId, saved, { build });
      return acpModelCatalog({ instanceId, fixed: FIXED, startFromSaved: true, withdrawn: ["fixture-withdrawn"], resolve: () => read("high") }).models;
    };
    expect(start(list("fixture-withdrawn"), "an-older-build")).toEqual(FIXED);
    expect(start(list("fixture-account"), "an-older-build")).toEqual(list("fixture-account"));
    expect(start(list("fixture-withdrawn"), undefined), "read again by this build").toEqual(list("fixture-withdrawn"));
  });
});
