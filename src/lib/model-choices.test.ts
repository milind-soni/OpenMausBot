import { describe, expect, it, vi } from "vitest";

import type { InstanceInfo, ModelSelection } from "@/state/store";
import { choiceIsSelected, modelChoices, withTypedModels } from "./model-choices";
import { offeredEffortLevels } from "../../shared/wire";
import { simpleModelMenu } from "./simple-model-menu";

vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
});

const antigravity = {
  instanceId: "google",
  driverKind: "antigravityAgent",
  displayName: "Google Gemini (Antigravity)",
  snapshot: { state: "available", version: "1.4.3" },
  models: { default: "gemini-3.8-flash", options: [{
    id: "gemini-3.8-flash", label: "Gemini 3.8 Flash",
    variants: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
  }] },
} as InstanceInfo;

describe("Antigravity model choices", () => {
  it("presents each advertised thinking level as a selectable model row", () => {
    const choices = modelChoices(antigravity, antigravity.models.options);
    expect(choices.map((choice) => choice.label)).toEqual([
      "Gemini 3.8 Flash · Low", "Gemini 3.8 Flash · Medium", "Gemini 3.8 Flash · High",
    ]);
    const selection = { instanceId: "google", model: "gemini-3.8-flash" };
    expect(choices.map((choice) => choiceIsSelected(choice, { ...selection, variant: "medium" }))).toEqual([false, true, false]);
    expect(choices.map((choice) => choiceIsSelected(choice, selection))).toEqual([false, false, false]);
  });
});

describe("Custom ACP model choices", () => {
  it("matches a model row when the saved selection includes a thinking level", () => {
    const zcode: InstanceInfo = {
      instanceId: "zcode",
      driverKind: "customAcp",
      displayName: "ZCode",
      snapshot: { state: "available" },
      capabilities: { modelVariants: true },
      models: { default: "glm-5.3", options: [{
        id: "glm-5.3", label: "GLM-5.3",
        variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
      }] },
    };
    const choices = modelChoices(zcode, zcode.models.options);
    expect(choices).toHaveLength(1);
    const selection = { instanceId: "zcode", model: "glm-5.3", variant: "high" };
    expect(choiceIsSelected(choices[0]!, selection)).toBe(true);
    expect(choiceIsSelected(choices[0]!, { ...selection, model: "glm-5.3-flash" })).toBe(false);
  });
});

describe("choiceIsSelected", () => {
  const acp = {
    instanceId: "zcode", driverKind: "customAcp", displayName: "ZCode",
    snapshot: { state: "available", version: "1.0.0", authenticated: true },
    models: { default: "glm-5.3", options: [{ id: "glm-5.3", label: "GLM-5.3" }] },
  } as InstanceInfo;

  it("matches a plain one-row-per-model choice by model id even when the saved selection carries a reasoning variant", () => {
    expect(choiceIsSelected(acp.models.options[0]!, { instanceId: "zcode", model: "glm-5.3", variant: "high" })).toBe(true);
    expect(choiceIsSelected(acp.models.options[0]!, { instanceId: "zcode", model: "glm-5.3" })).toBe(true);
    expect(choiceIsSelected(acp.models.options[0]!, { instanceId: "zcode", model: "glm-5.3", variant: "low" })).toBe(true);
    expect(choiceIsSelected(acp.models.options[0]!, { instanceId: "zcode", model: "glm-5.3-flash" })).toBe(false);
  });

  it("still matches a split variant row only on the exact variant", () => {
    const choices = modelChoices(antigravity, antigravity.models.options);
    expect(choiceIsSelected(choices[0]!, { instanceId: "google", model: "gemini-3.8-flash", variant: "medium" })).toBe(false);
    expect(choiceIsSelected(choices[1]!, { instanceId: "google", model: "gemini-3.8-flash", variant: "medium" })).toBe(true);
  });
});

describe("OpenCode models typed by hand", () => {
  const opencode = {
    instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", access: "subscription",
    snapshot: { state: "available", version: "1.19.4", authenticated: true },
    models: { default: "opencode/big-pickle", options: [
      { id: "opencode/big-pickle", label: "Zen · Big Pickle" }, { id: "venice/deepseek-v4-flash", label: "Venice · DeepSeek V4 Flash" },
    ] },
  } as InstanceInfo;
  const typed = "venice/deepseek-v4-1-flash-uncensored";
  const onPickle: ModelSelection = { instanceId: "opencode", model: "opencode/big-pickle" };
  const added = (instances: InstanceInfo[]) => instances[0]!.models.options.slice(opencode.models.options.length);

  it("offers a provider/model id typed in the search box, saved as typed and labelled typed by hand", () => {
    expect(added(withTypedModels([opencode], onPickle, ` ${typed} `))).toEqual([{ id: `typed::${typed}`, label: `${typed} · typed by hand` }]);
    const menu = simpleModelMenu({ instances: [opencode], listed: withTypedModels([opencode], onPickle, typed), selection: onPickle,
      bot: { name: "Pepper", selection: onPickle }, query: typed, expanded: new Set(), probing: new Set(), loading: false });
    expect(menu.search).toBe(true);
    expect(menu.groups[0]!.body).toMatchObject({ kind: "models", rows: [{ option: { id: `typed::${typed}` }, label: `${typed} · typed by hand` }] });
  });

  it("keeps a typed selection listed and named, and adds nothing the catalog has or that is not an id", () => {
    expect(added(withTypedModels([opencode], { instanceId: "opencode", model: `typed::${typed}` }, ""))).toEqual([
      { id: `typed::${typed}`, label: `${typed} · typed by hand` },
    ]);
    for (const query of ["venice/deepseek-v4-flash", "deepseek", "venice/ x"]) {
      expect(withTypedModels([opencode], onPickle, query)[0]).toBe(opencode);
    }
    expect(withTypedModels([opencode], { instanceId: "opencode", model: "venice/retired" }, "")[0]).toBe(opencode);
    expect(withTypedModels([antigravity], { instanceId: "google", model: `typed::${typed}` }, typed)[0]).toBe(antigravity);
  });

  it("never offers or keeps listed an id under a provider OpenCode lists no model of, which it cannot run", () => {
    // Another engine's id pasted into the search box: OpenCode lists no "chutes" or "deepseek-ai" model here.
    for (const query of ["chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017", "deepseek-ai/DeepSeek-V4.1-Flash-1017"]) {
      expect(withTypedModels([opencode], onPickle, query)[0]).toBe(opencode);
      expect(withTypedModels([opencode], { instanceId: "opencode", model: `typed::${query}` }, "")[0]).toBe(opencode);
    }
    expect(added(withTypedModels([opencode], onPickle, "opencode/brand-new"))).toEqual([{ id: "typed::opencode/brand-new", label: "opencode/brand-new · typed by hand" }]);
  });
});

describe("offeredEffortLevels", () => {
  it("falls back cleanly when a partial instance omits models or options", () => {
    expect(offeredEffortLevels({ capabilities: { effortLevels: ["low", "high"] } }, "gpt-5")).toEqual(["low", "high"]);
    expect(offeredEffortLevels({ models: {}, adapter: { capabilities: { effortLevels: ["medium"] } } }, "gpt-5")).toEqual(["medium"]);
    expect(offeredEffortLevels(undefined, "gpt-5")).toEqual([]);
  });
});
