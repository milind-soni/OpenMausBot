// Architectural boundary ratchet: forbidden layer edges stay at 0, and legacy cross-layer import counts may never grow.
import { describe, expect, it } from "vitest";

import { checkLayerImports } from "../check-layer-imports.mjs";

describe("cross-layer import boundaries", () => {
  it("keeps forbidden layer imports at zero and never grows legacy cross-layer counts", () => {
    const { problems } = checkLayerImports();
    expect(problems).toEqual([]);
  });
});
