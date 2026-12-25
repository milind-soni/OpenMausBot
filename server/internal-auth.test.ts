import { describe, expect, it } from "vitest";

import { internalAuthRefusalReason } from "./internal-auth.ts";

describe("internalAuthRefusalReason", () => {
  const token = "tok-123";
  const capabilities = new Map([[token, { orphanExpiresAt: Date.now() + 60_000 }]]);

  it("reports an unknown header without matching anything", () => {
    expect(internalAuthRefusalReason("Bearer other", capabilities, () => true)).toBe("no matching internal capability");
    expect(internalAuthRefusalReason(undefined, capabilities, () => true)).toBe("no matching internal capability");
    expect(internalAuthRefusalReason(["Bearer a", "Bearer b"], capabilities, () => true)).toBe("no matching internal capability");
  });

  it("names expiry for a matched capability past its orphan deadline", () => {
    const expired = new Map([[token, { orphanExpiresAt: Date.now() - 1 }]]);
    expect(internalAuthRefusalReason(`Bearer ${token}`, expired, () => false)).toBe("internal capability expired");
  });

  it("names a superseded generation when the capability is stale but not expired", () => {
    expect(internalAuthRefusalReason(`Bearer ${token}`, capabilities, () => false))
      .toBe("internal capability is no longer the active generation for its thread");
  });

  it("keeps the bare reason when a matched capability is somehow still active", () => {
    expect(internalAuthRefusalReason(`Bearer ${token}`, capabilities, () => true)).toBe("unauthorized");
  });
});
