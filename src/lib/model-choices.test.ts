import { describe, expect, it, vi } from "vitest";

import type { InstanceInfo, ModelSelection } from "@/state/store";
import { choiceIsSelected, modelChoices, modelSelectionForPick, withTypedModels } from "./model-choices";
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
  snapshot: { state: "available", version: "1.5.26" },
  capabilities: { modelVariants: true },
  models: { default: "gemini-4-neon", options: [{
    id: "gemini-4-neon", label: "Gemini 4 Neon",
    variants: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }, { id: "xhigh", label: "Extra" }],
  }, {
    id: "gemini-4-carbon", label: "Gemini 4 Carbon",
    variants: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
  }] },
} as InstanceInfo;

describe("picking an Antigravity model", () => {
  it("keeps the thinking level the conversation already has on the same model, and starts another model without one", () => {
    const onNeon = { instanceId: "google", model: "gemini-4-neon", variant: "high" };
    expect(modelSelectionForPick(onNeon, antigravity, "gemini-4-neon")).toEqual(onNeon);
    expect(modelSelectionForPick(onNeon, antigravity, "gemini-4-carbon")).toEqual({ instanceId: "google", model: "gemini-4-carbon" });
    expect(modelSelectionForPick({ instanceId: "claude", model: "opus", effort: "high" }, antigravity, "gemini-4-neon"))
      .toEqual({ instanceId: "google", model: "gemini-4-neon" });
  });
});

describe("Antigravity model rows for a menu with no reasoning row", () => {
  it("gives each thinking level its own row, and marks the row the selection names", () => {
    const choices = modelChoices(antigravity, antigravity.models.options);
    expect(choices.map((choice) => choice.label)).toEqual([
      "Gemini 4 Neon · Low", "Gemini 4 Neon · Medium", "Gemini 4 Neon · High", "Gemini 4 Neon · Extra",
      "Gemini 4 Carbon · Low", "Gemini 4 Carbon · Medium", "Gemini 4 Carbon · High",
    ]);
    const selection = { instanceId: "google", model: "gemini-4-neon" };
    expect(choices.map((choice) => choiceIsSelected(choice, { ...selection, variant: "medium" })))
      .toEqual([false, true, false, false, false, false, false]);
    expect(choices.map((choice) => choiceIsSelected(choice, selection))).toEqual(choices.map(() => false));
  });

  it("leaves another engine's models alone, and matches a row when the saved selection has a level", () => {
    const zcode: InstanceInfo = {
      instanceId: "zcode", driverKind: "customAcp", displayName: "ZCode",
      snapshot: { state: "available" }, capabilities: { modelVariants: true },
      models: { default: "glm-5.3", options: [{
        id: "glm-5.3", label: "GLM-5.3", variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
      }] },
    };
    const choices = modelChoices(zcode, zcode.models.options);
    expect(choices).toHaveLength(1);
    const selection = { instanceId: "zcode", model: "glm-5.3", variant: "high" };
    expect(choiceIsSelected(choices[0]!, selection)).toBe(true);
    expect(choiceIsSelected(choices[0]!, { ...selection, model: "glm-5.3-flash" })).toBe(false);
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
