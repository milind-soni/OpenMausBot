import { describe, expect, it } from "vitest";

import {
  DEFAULT_MASCOT_BODY,
  MASCOT_BODIES,
  MASCOT_BODY_IDS,
  botMascotBody,
} from "../../shared/mascot-bodies.ts";

describe("the generated catalog", () => {
  it("gives every body the markup the renderer expects", () => {
    for (const id of MASCOT_BODY_IDS) {
      const entry = MASCOT_BODIES[id];
      expect(entry.body, id).toContain('fill="{{GRADIENT}}"');
      expect(entry.clip, id).not.toContain("fill=");
      expect(entry.fit, id).toMatch(/^translate\(/);
      expect(entry.name.length, id).toBeGreaterThan(0);
    }
  });

  it("places every face inside its body", () => {
    for (const id of MASCOT_BODY_IDS) {
      const { anchor } = MASCOT_BODIES[id];
      expect(anchor.scale, id).toBeGreaterThan(0);
      expect(anchor.x, id).toBeGreaterThan(0);
      expect(anchor.y, id).toBeGreaterThan(0);
    }
  });

  it("never gives a body a smaller face than the cursor's", () => {
    const floor = MASCOT_BODIES[DEFAULT_MASCOT_BODY].anchor.scale;
    for (const id of MASCOT_BODY_IDS) expect(MASCOT_BODIES[id].anchor.scale, id).toBeGreaterThanOrEqual(floor);
  });
});

describe("botMascotBody", () => {
  it("accepts a known id", () => {
    expect(botMascotBody("blob")).toBe("blob");
  });

  it("falls back to the cursor for anything else", () => {
    expect(botMascotBody("hexagram")).toBe("cursor");
    expect(botMascotBody(undefined)).toBe("cursor");
    expect(botMascotBody(null)).toBe("cursor");
    expect(botMascotBody(42)).toBe("cursor");
  });
});
