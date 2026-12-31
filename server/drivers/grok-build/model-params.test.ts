import { describe, expect, it } from "vitest";
import {
  configureVariant, defaultConfig, matchGrokBuildSelection, parseGrokBuildModelList, resolveGrokBuildSelection,
} from "./model-params.ts";

const parameter = (id: string, ...values: string[]) => ({ id, values: values.map((value) => ({ value })) });
const params = (values: Record<string, string>) => Object.entries(values).map(([id, value]) => ({ id, value }));
const router = (values: string[], preferred?: string) => ({
  id: "auto-smart",
  parameters: [parameter("optimize_for", ...values)],
  variants: preferred ? [{ params: params({ optimize_for: preferred }), isDefault: true }] : [],
});

describe("Grok Build model parameters", () => {
  it("splits speeds from parameter definitions without offering Fast as a variant or shadowing a real model", () => {
    const composer = { id: "composer", displayName: "Composer", parameters: [parameter("fast", "true", "false")] };
    const catalog = parseGrokBuildModelList([composer]);
    expect(catalog.map((entry) => [entry.id, entry.label, entry.variants])).toEqual([
      ["composer", "Composer", undefined], ["composer-fast", "Composer Fast", undefined],
    ]);
    for (const [id, fast] of [["composer", "false"], ["composer-fast", "true"]]) {
      const selection = { id: "composer", params: params({ fast }) };
      expect(resolveGrokBuildSelection(catalog, defaultConfig(catalog, id))).toEqual(selection);
      expect(matchGrokBuildSelection(catalog, selection).model).toBe(id);
    }
    const own = parseGrokBuildModelList([composer, { id: "composer-fast", displayName: "Independent" }]);
    expect(own[1]).toEqual({ id: "composer-fast", wireId: "composer-fast", label: "Independent" });
  });

  it("keeps only the advertised choices at each speed and locks the speed in each selection", () => {
    const catalog = parseGrokBuildModelList([{ id: "both", variants: [
      { params: params({ fast: "true", reasoning_effort: "low" }) },
      { params: params({ fast: "false", reasoning_effort: "high" }), isDefault: true },
      { params: params({ fast: "false", reasoning_effort: "medium" }) },
    ] }]);
    expect(catalog[0].variants?.map((v) => v.id)).toEqual(["high", "medium"]);
    expect(catalog[1].variants).toBeUndefined();
    expect(defaultConfig(catalog, "both-fast").params).toEqual({ fast: "true", reasoning_effort: "low" });
    expect(configureVariant(catalog[0], defaultConfig(catalog, "both"), "fast", "true")).toBeUndefined();
  });

  it("keeps a fixed Plus selection, including Max mode, without a picker", () => {
    const fixed = { params: params({ context: "1m", reasoning_effort: "high", fast: "false" }), isMaxMode: true };
    const [model] = parseGrokBuildModelList([{ id: "plus", variants: [fixed, fixed] }]);
    expect(model.variants).toBeUndefined();
    expect(model.defaultSelection).toEqual({ id: "plus", params: fixed.params, maxMode: true });
    expect(model.contextWindow).toBe(1_000_000);
    expect(configureVariant(model, defaultConfig([model], "plus"), "reasoning_effort", "high")).toBeUndefined();
  });

  it("uses the Router's explicit product labels and prefers balanced even over a different marked default", () => {
    const [model] = parseGrokBuildModelList([router(["default", "cost", "balanced", "intelligence", "balanced"], "cost")]);
    expect(model.variantConfigId).toBe("optimize_for");
    expect(model.variants?.map(({ id, label }) => [id, label])).toEqual([["cost", "Cost"], ["balanced", "Balance"], ["intelligence", "Intelligence"]]);
    expect(model.defaultSelection).toEqual({ id: model.id, params: params({ optimize_for: "balanced" }) });
  });

  it.each([
    [router(["cost", "intelligence"], "intelligence"), "intelligence"],
    [router(["cost", "intelligence"], "balanced"), "cost"],
    [router(["cost"]), "cost"],
    [{ id: "auto-smart", variants: [{ params: params({ optimize_for: "speed" }), isDefault: true }, { params: params({ optimize_for: "cost" }) }] }, "speed"],
    [{ id: "auto-smart" }, "balanced"],
  ] as const)("sends an explicit Router preference when the catalog is %j", (item, value) => {
    const catalog = parseGrokBuildModelList([item]);
    const config = defaultConfig(catalog, "auto-smart");
    expect(resolveGrokBuildSelection(catalog, config)).toEqual({ id: "auto-smart", params: params({ optimize_for: value }) });
    expect(configureVariant(catalog[0], config, "optimize_for", "default")).toBeUndefined();
  });

  it("synthesizes a single varying parameter and omits an unadvertised default", () => {
    const catalog = parseGrokBuildModelList([{ id: "effort", parameters: [
      parameter("context", "256k"), parameter("reasoning_effort", "low", "medium", "high", "xhigh"),
    ] }]);
    expect(catalog[0].variantConfigId).toBe("reasoning_effort");
    expect(catalog[0].variants?.map((v) => v.id)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(catalog[0].defaultSelection).toBeUndefined();
    expect(catalog[0].variants?.[2].params).toEqual(params({ context: "256k", reasoning_effort: "high" }));
    expect(configureVariant(catalog[0], defaultConfig(catalog, "effort"), "context", "256k")).toBeUndefined();
  });

  it("derives canonical ids independent of parameter order, trims redundant names and disambiguates Max", () => {
    const [model] = parseGrokBuildModelList([{ id: "multi", displayName: "Model", variants: [
      { displayName: "Model Low", params: params({ reasoning_effort: "low", context: "256k" }), isDefault: true },
      { displayName: "Model High", params: params({ context: "500k", reasoning_effort: "high" }) },
      { displayName: "Model High", params: params({ reasoning_effort: "high", context: "500k" }) },
      { displayName: "Model High", params: params({ reasoning_effort: "high", context: "1m" }), isMaxMode: true },
    ] }]);
    expect(model.variantConfigId).toBe("thought_level");
    expect(model.variants?.map(({ id, label }) => [id, label])).toEqual([
      ["context=256k,reasoning_effort=low", "Low"],
      ["context=500k,reasoning_effort=high", "High"],
      ["context=1m,reasoning_effort=high", "High (Max)"],
    ]);
    expect(model.contextWindow).toBe(256_000);
    const [asymmetric] = parseGrokBuildModelList([{ id: "asym", displayName: "Grok 4.7\u200b\u200b", variants: [
      { displayName: "Grok 4.7 Low\u200b\u200b", params: params({ reasoning_effort: "low" }) },
      { displayName: "Grok 4.7 High\u200b\u200b", params: params({ reasoning_effort: "high" }) },
      { displayName: "Grok 4.7 High\u200b\u200b", params: params({ reasoning_effort: "high", context: "1m" }), isMaxMode: true },
    ] }]);
    expect(asymmetric.label).toBe("Grok 4.7");
    expect(asymmetric.variants?.map(({ id, label }) => [id, label])).toEqual([
      ["reasoning_effort=low", "Low"],
      ["reasoning_effort=high", "High"],
      ["context=1m,reasoning_effort=high", "High (Max)"],
    ]);
    const [orderedMaxFirst] = parseGrokBuildModelList([{ id: "asym2", variants: [
      { params: params({ reasoning_effort: "high", context: "1m" }), isDefault: true, isMaxMode: true },
      { params: params({ reasoning_effort: "low" }) },
      { params: params({ reasoning_effort: "high" }) },
    ] }]);
    expect(matchGrokBuildSelection([orderedMaxFirst], { id: "asym2", params: params({ reasoning_effort: "high" }) }))
      .toEqual({ model: "asym2", variant: "reasoning_effort=high", params: { reasoning_effort: "high" }, maxMode: false });
    const lowAsym = matchGrokBuildSelection([orderedMaxFirst], { id: "asym2", params: params({ reasoning_effort: "low" }) });
    expect(configureVariant(orderedMaxFirst, lowAsym, "reasoning_effort", "high"))
      .toEqual({ model: "asym2", variant: "reasoning_effort=high", params: { reasoning_effort: "high" }, maxMode: false });
    const [optBase] = parseGrokBuildModelList([{ id: "opt", displayName: "Opt", variants: [
      { displayName: "Opt Standard", params: [] },
      { displayName: "Opt Max", params: params({ context: "1m" }), isMaxMode: true },
    ] }]);
    expect(optBase.variantConfigId).toBe("thought_level");
    expect(optBase.variants?.map(({ id, label }) => [id, label])).toEqual([
      ["standard", "Standard"],
      ["context=1m", "Max"],
    ]);
  });

  it("uses raw context ids, the highest non-Max window and no invented choice for malformed input", () => {
    const [model] = parseGrokBuildModelList([null, { id: "bad id" }, { id: "context", variants: [
      { params: params({ context: "1M" }), isMaxMode: true },
      { params: params({ context: "512K" }) },
      { params: params({ context: "0.75m" }) },
      { params: [{ id: "context", value: "x".repeat(257) }] },
      { params: [{ id: "context", value: 1 }] },
      { params: [null] },
    ] }]);
    expect(model.variants?.map(({ id }) => id)).toEqual(["1M", "512K", "0.75m"]);
    expect(model.variantConfigId).toBe("thought_level");
    expect(model.contextWindow).toBe(750_000);
  });
});

it("preserves explicit Max mode when resuming a compatible catalog without Max metadata", () => {
  const catalog = parseGrokBuildModelList([{ id: "context", parameters: [parameter("context", "256k", "1m")] }]);
  const saved = { id: "context", params: params({ context: "1m" }), maxMode: true };
  const config = matchGrokBuildSelection(catalog, saved);
  expect(resolveGrokBuildSelection(catalog, config)).toEqual(saved);
  expect(configureVariant(catalog[0], config, "context", "256k")).toMatchObject({ variant: "256k", maxMode: false });
  const [noDefaultMulti] = parseGrokBuildModelList([{ id: "pair", variants: [
    { params: params({ context: "256k", reasoning_effort: "low" }) },
    { params: params({ context: "1m", reasoning_effort: "high" }), isMaxMode: true },
  ] }]);
  expect(configureVariant(noDefaultMulti, defaultConfig([noDefaultMulti], "pair"), "context", "1m")).toBeUndefined();
});

it("keeps both regular and Max variants that share identical parameters and prefers the current Max mode", () => {
  const catalog = parseGrokBuildModelList([
    {
      id: "two",
      displayName: "Two",
      variants: [
        { displayName: "High", params: params({ reasoning_effort: "high" }) },
        { displayName: "High", params: params({ reasoning_effort: "high" }), isMaxMode: true },
      ],
    },
    {
      id: "grid",
      displayName: "Grid",
      variants: [
        { displayName: "Low 256k", params: params({ context: "256k", reasoning_effort: "low" }) },
        { displayName: "Low 1m", params: params({ context: "1m", reasoning_effort: "low" }) },
        { displayName: "Low 1m", params: params({ context: "1m", reasoning_effort: "low" }), isMaxMode: true },
        { displayName: "High 1m", params: params({ context: "1m", reasoning_effort: "high" }) },
        { displayName: "High 1m", params: params({ context: "1m", reasoning_effort: "high" }), isMaxMode: true },
      ],
    },
  ]);
  const [two, grid] = catalog;
  expect(two.variantConfigId).toBe("thought_level");
  expect(two.variants?.map(({ id, label }) => [id, label])).toEqual([
    ["reasoning_effort=high", "High"],
    ["reasoning_effort=high,max", "High (Max)"],
  ]);
  expect(matchGrokBuildSelection(catalog, { id: "two", params: params({ reasoning_effort: "high" }) })).toMatchObject({ variant: "reasoning_effort=high", maxMode: false });
  expect(matchGrokBuildSelection(catalog, { id: "two", params: params({ reasoning_effort: "high" }), maxMode: true })).toMatchObject({ variant: "reasoning_effort=high,max", maxMode: true });
  const lowRegular = matchGrokBuildSelection(catalog, { id: "grid", params: params({ context: "1m", reasoning_effort: "low" }) });
  const lowMax = matchGrokBuildSelection(catalog, { id: "grid", params: params({ context: "1m", reasoning_effort: "low" }), maxMode: true });
  expect(lowRegular).toMatchObject({ variant: "context=1m,reasoning_effort=low", maxMode: false });
  expect(lowMax).toMatchObject({ variant: "context=1m,reasoning_effort=low,max", maxMode: true });
  expect(configureVariant(grid, lowRegular, "reasoning_effort", "high")).toMatchObject({ variant: "context=1m,reasoning_effort=high", maxMode: false });
  expect(configureVariant(grid, lowMax, "reasoning_effort", "high")).toMatchObject({ variant: "context=1m,reasoning_effort=high,max", maxMode: true });

  const colliding = parseGrokBuildModelList([{
    id: "collide",
    displayName: "Collide",
    variants: [
      { displayName: "High Max Literal", params: params({ reasoning_effort: "high-max" }) },
      { displayName: "High", params: params({ reasoning_effort: "high" }) },
      { displayName: "High", params: params({ reasoning_effort: "high" }), isMaxMode: true },
    ],
  }]);
  expect(colliding[0].variants?.map(({ id, isMaxMode }) => [id, isMaxMode === true])).toEqual([
    ["high-max", false],
    ["high", false],
    ["high-max-2", true],
  ]);
  expect(matchGrokBuildSelection(colliding, { id: "collide", params: params({ reasoning_effort: "high-max" }) })).toMatchObject({ variant: "high-max", maxMode: false });
  expect(matchGrokBuildSelection(colliding, { id: "collide", params: params({ reasoning_effort: "high" }) })).toMatchObject({ variant: "high", maxMode: false });
  expect(matchGrokBuildSelection(colliding, { id: "collide", params: params({ reasoning_effort: "high" }), maxMode: true })).toMatchObject({ variant: "high-max-2", maxMode: true });

  const longValue = "r".repeat(253);
  const longSecond = "r".repeat(252) + "2";
  const longCatalog = parseGrokBuildModelList([{
    id: "long",
    displayName: "Long",
    variants: [
      { displayName: "Long A", params: params({ reasoning_effort: longValue }) },
      { displayName: "Long A", params: params({ reasoning_effort: longValue }), isMaxMode: true },
      { displayName: "Long B", params: params({ reasoning_effort: longSecond }) },
      { displayName: "Long B", params: params({ reasoning_effort: longSecond }), isMaxMode: true },
    ],
  }]);
  const longIds = longCatalog[0].variants?.map(({ id, isMaxMode }) => [id, isMaxMode === true]);
  expect(longIds).toEqual([
    [longValue, false],
    ["r".repeat(252) + "-max", true],
    [longSecond, false],
    ["r".repeat(250) + "-max-2", true],
  ]);
  expect(longCatalog[0].variants?.every(({ id }) => id.length <= 256)).toBe(true);
  expect(matchGrokBuildSelection(longCatalog, { id: "long", params: params({ reasoning_effort: longValue }), maxMode: true })).toMatchObject({
    variant: "r".repeat(252) + "-max",
    params: { reasoning_effort: longValue },
    maxMode: true,
  });
  expect(matchGrokBuildSelection(longCatalog, { id: "long", params: params({ reasoning_effort: longSecond }), maxMode: true })).toMatchObject({
    variant: "r".repeat(250) + "-max-2",
    params: { reasoning_effort: longSecond },
    maxMode: true,
  });
});
