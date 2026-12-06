import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
});

const { reasoningOptions, variantLabel, withEffort, withVariant } = await import("./model-picker-reasoning");

afterEach(() => setLocale("en"));

describe("a thinking choice's words", () => {
  it("are the app's own on the chat engine, in the reader's language", () => {
    expect(variantLabel({ id: "on", label: "On" }, "openai-compat")).toBe("On");
    setLocale("pt-br");
    expect(variantLabel({ id: "on", label: "On" }, "openai-compat")).toBe("Ligado");
    expect(variantLabel({ id: "off", label: "Off" }, "openai-compat")).toBe("Desligado");
    expect(variantLabel({ id: "low", label: "Low" }, "openai-compat")).toBe("Baixo");
  });

  it("stay what the model calls them when it names its own, and on other engines", () => {
    setLocale("pt-br");
    expect(variantLabel({ id: "deep-dive", label: "Deep Dive" }, "openai-compat")).toBe("Deep Dive");
    expect(variantLabel({ id: "low", label: "Low" }, "copilotAgent")).toBe("Low");
  });
});

describe("the reasoning a model offers", () => {
  const instance = (extra: object) => ({ instanceId: "e", driverKind: "claudeAgent", models: { default: "m", options: [{ id: "m", label: "M", effortLevels: ["low", "high"] }] }, ...extra }) as never;
  const sessions = {};

  it("is its effort levels, or its variants where the engine names them, and nothing when it has neither", () => {
    expect(reasoningOptions({ instances: [instance({})], modelVariantSessions: sessions }, { instanceId: "e", model: "m" }, "t")).toEqual({ kind: "effort", levels: ["low", "high"] });
    const variants = instance({ capabilities: { modelVariants: true }, models: { default: "m", options: [{ id: "m", label: "M", variants: [{ id: "fast", label: "Fast" }] }] } });
    expect(reasoningOptions({ instances: [variants], modelVariantSessions: sessions }, { instanceId: "e", model: "m" }, "t")).toMatchObject({ kind: "variant", options: [{ id: "fast" }] });
    const plain = instance({ models: { default: "m", options: [{ id: "m", label: "M" }] } });
    expect(reasoningOptions({ instances: [plain], modelVariantSessions: sessions }, { instanceId: "e", model: "m" }, "t")).toBeNull();
  });

  it("replaces the level or variant already picked, and a variant drops the effort level", () => {
    const picked = { instanceId: "e", model: "m", effort: "low" as const, variant: "fast" };
    expect(withEffort(picked, "high")).toEqual({ instanceId: "e", model: "m", effort: "high", variant: "fast" });
    expect(withEffort(picked, undefined)).toEqual({ instanceId: "e", model: "m", variant: "fast" });
    expect(withVariant(picked, "slow")).toEqual({ instanceId: "e", model: "m", variant: "slow" });
    expect(withVariant(picked, undefined)).toEqual({ instanceId: "e", model: "m" });
  });
});
