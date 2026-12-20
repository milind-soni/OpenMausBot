import { describe, expect, it } from "vitest";

import { askedStrictModel, selectionFor, strictModelOf, strictModelRefusal } from "./strict-model.ts";

const botModel = { instanceId: "claude", model: "claude-sonnet-5" };
const bound = { strictModel: { instanceId: "ollama", model: "qwen3" } };

describe("a conversation bound to one model", () => {
  it("has no binding until one is asked for, and takes only an instance and a model", () => {
    expect(strictModelOf(undefined)).toBeNull();
    expect(strictModelOf({})).toBeNull();
    expect(askedStrictModel(undefined)).toEqual({ ok: true, value: undefined });
    expect(askedStrictModel(null)).toEqual({ ok: true, value: undefined });
    expect(askedStrictModel({ instanceId: " ollama ", model: " qwen3 " })).toEqual({ ok: true, value: { instanceId: "ollama", model: "qwen3" } });
    for (const bad of ["ollama", 7, [], {}, { instanceId: "ollama" }, { model: "qwen3" }, { instanceId: "", model: "qwen3" }]) {
      expect(askedStrictModel(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("runs on its binding, and refuses any other selection", () => {
    expect(selectionFor(bound, botModel)).toEqual({ instanceId: "ollama", model: "qwen3" });
    expect(selectionFor({}, botModel)).toEqual(botModel);
    expect(selectionFor({ modelSelection: { instanceId: "codex", model: "gpt-5" } }, botModel)).toEqual({ instanceId: "codex", model: "gpt-5" });
    expect(strictModelRefusal(bound, { instanceId: "ollama", model: "qwen3" })).toBeUndefined();
    expect(strictModelRefusal(bound, { instanceId: "ollama", model: "llama3" })).toMatch(/bound to qwen3 on ollama/);
    expect(strictModelRefusal(bound, { instanceId: "claude", model: "qwen3" })).toMatch(/bound to qwen3 on ollama/);
    expect(strictModelRefusal(bound, undefined)).toMatch(/bound to qwen3 on ollama/);
    expect(strictModelRefusal({}, botModel)).toBeUndefined();
    expect(strictModelRefusal(undefined, botModel)).toBeUndefined();
  });
});
