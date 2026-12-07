import { describe, expect, it } from "vitest";

import { shownModels } from "./hidden-models.ts";

const models = [{ id: "fable-5-2" }, { id: "opus-5-5" }, { id: "opus-4-1" }];

describe("models shown in a picker", () => {
  it("leaves out the hidden ones and keeps the order", () => {
    expect(shownModels(models, ["opus-4-1"]).map((model) => model.id)).toEqual(["fable-5-2", "opus-5-5"]);
    expect(shownModels(models, undefined)).toEqual(models);
    expect(shownModels(models, [])).toEqual(models);
  });

  it("keeps a hidden model that is already chosen", () => {
    expect(shownModels(models, ["opus-4-1"], (model) => model.id === "opus-4-1").map((model) => model.id)).toEqual(["fable-5-2", "opus-5-5", "opus-4-1"]);
  });

  it("hides every thinking level of a hidden model by its own id", () => {
    const levels = [{ id: '["gemini","low"]', nativeModel: "gemini" }, { id: '["gemini","high"]', nativeModel: "gemini" }, { id: "flash" }];
    expect(shownModels(levels, ["gemini"]).map((model) => model.id)).toEqual(["flash"]);
  });
});
