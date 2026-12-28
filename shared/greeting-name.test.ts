import { describe, expect, it } from "vitest";

import { greetingName } from "./greeting-name.ts";

describe("greetingName", () => {
  it("greets a Latin-script name by its first word and keeps other names whole", () => {
    expect(greetingName("Ada Lovelace")).toBe("Ada");
    expect(greetingName("毛泽东")).toBe("毛泽东");
    expect(greetingName("  ")).toBe("");
  });

  it("treats an accent typed as a combining mark like the precomposed letter", () => {
    expect(greetingName("Jos\u00e9 Silva")).toBe("Jos\u00e9");
    expect(greetingName("Jose\u0301 Silva")).toBe("Jose\u0301");
  });
});
