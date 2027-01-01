import { describe, expect, it } from "vitest";

import type { ModelSelection } from "../../shared/wire.ts";
import { samePickedModel } from "./coordinate-model.ts";

const choice: ModelSelection = { instanceId: "claude", model: "claude-opus-5", effort: "high" };
const opened = (more: { pickedModel?: ModelSelection; modelSelection?: ModelSelection }) => ({
  openedBy: { botId: "chief", name: "Chief", at: 1, oneShot: true as const, ...(more.pickedModel ? { pickedModel: more.pickedModel } : {}) },
  modelSelection: more.modelSelection,
});

describe("a thread's picked model choice", () => {
  it("compares instance, model, effort and variant against the stored choice, not a later model change", () => {
    expect(samePickedModel(choice, opened({ pickedModel: choice, modelSelection: { instanceId: "codex", model: "gpt-5" } }))).toBe(true);
    expect(samePickedModel({ ...choice, effort: "low" }, opened({ pickedModel: choice }))).toBe(false);
    expect(samePickedModel({ ...choice, variant: "fast" }, opened({ pickedModel: choice }))).toBe(false);
  });

  it("treats a thread without the marker, a missing task, or no choice as a different choice", () => {
    expect(samePickedModel(choice, { openedBy: { botId: "chief", name: "Chief", at: 1, oneShot: true } })).toBe(false);
    expect(samePickedModel(choice, undefined)).toBe(false);
    expect(samePickedModel(undefined, opened({ pickedModel: choice }))).toBe(false);
  });
});
