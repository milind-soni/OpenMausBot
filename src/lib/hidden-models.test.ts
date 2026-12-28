// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { forgetHiddenModelsForTest, hiddenModels, hiddenModelKey, isModelHidden, splitHiddenModels, toggleHiddenModel } from "./hidden-models";

afterEach(() => {
  localStorage.clear();
  forgetHiddenModelsForTest();
});

describe("hidden models", () => {
  it("saves a model hidden on this device and removes it again", () => {
    expect(isModelHidden(hiddenModels(), "claude", "haiku-5")).toBe(false);
    toggleHiddenModel("claude", "haiku-5");
    expect(isModelHidden(hiddenModels(), "claude", "haiku-5")).toBe(true);
    expect(JSON.parse(localStorage.getItem("omb-hidden-models") ?? "[]")).toEqual([hiddenModelKey("claude", "haiku-5")]);
    toggleHiddenModel("claude", "haiku-5");
    expect(isModelHidden(hiddenModels(), "claude", "haiku-5")).toBe(false);
    expect(JSON.parse(localStorage.getItem("omb-hidden-models") ?? "[]")).toEqual([]);
  });

  it("treats a missing or broken saved list as none hidden", () => {
    localStorage.setItem("omb-hidden-models", "{not json");
    forgetHiddenModelsForTest();
    expect(hiddenModels().size).toBe(0);
  });

  it("leaves the selected model in the list and puts the other hidden models aside", () => {
    const options = [
      { id: "opus-5-5", label: "Opus 5.5" },
      { id: "sonnet-5-5", label: "Sonnet 5.5" },
      { id: "haiku-5-5", label: "Haiku 5.5" },
    ];
    const hidden = new Set([hiddenModelKey("claude", "sonnet-5-5"), hiddenModelKey("claude", "haiku-5-5")]);
    const split = splitHiddenModels(options, "claude", hidden, "sonnet-5-5");
    expect(split.visible.map((option) => option.id)).toEqual(["opus-5-5", "sonnet-5-5"]);
    expect(split.hidden.map((option) => option.id)).toEqual(["haiku-5-5"]);
  });

  it("keys a thinking-level variant by its model, so hiding one hides every level", () => {
    const choices = [{ id: JSON.stringify(["gemini-4-neon", "high"]), nativeModel: "gemini-4-neon", label: "Neon High" }];
    const split = splitHiddenModels(choices, "antigravity", new Set([hiddenModelKey("antigravity", "gemini-4-neon")]));
    expect(split.visible).toEqual([]);
    expect(split.hidden).toEqual(choices);
  });
});
