import { describe, expect, it } from "vitest";
import { codexToolSurfaceArgs } from "./codex-tool-surface.ts";

describe("codexToolSurfaceArgs", () => {
  it("leaves the account's Apps catalog out of every Codex turn", () => {
    const argv = codexToolSurfaceArgs();
    expect(argv).toContain("features.apps=false");
    expect(argv[argv.indexOf("features.apps=false") - 1]).toBe("-c");
    expect(argv).toContain("features.plugins=false");
  });
});
