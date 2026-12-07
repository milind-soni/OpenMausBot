import { describe, expect, it } from "vitest";
import { deepseekRateModel } from "./deepseek-rate-model.ts";

describe("the model used to price a dsh turn", () => {
  it("drops the official provider name", () => {
    expect(deepseekRateModel("deepseek-official/deepseek-flash")).toBe("deepseek-flash");
  });

  it("drops the Ollama tag", () => {
    expect(deepseekRateModel("ollama-cloud/deepseek-v4.1-flash:1017")).toBe("deepseek-v4.1-flash");
  });

  it("keeps the slash in a gateway model name", () => {
    expect(deepseekRateModel("commandcode/deepseek/deepseek-v4.1-flash")).toBe("deepseek/deepseek-v4.1-flash");
  });

  it("keeps a bare model name", () => {
    expect(deepseekRateModel("deepseek-v4-pro")).toBe("deepseek-v4-pro");
  });
});
