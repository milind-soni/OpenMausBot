import { describe, expect, it } from "vitest";
import type { RequestAuth } from "./request-auth.ts";
import type { SessionRecord } from "./sessions.ts";
import { isSharedReactor } from "./shared-reactor.ts";

const session = (authMethod?: SessionRecord["authMethod"]): RequestAuth => ({
  kind: "session",
  session: { authMethod } as SessionRecord,
  via: "cookie",
  scopes: ["client"],
});

describe("shared reactor classification", () => {
  it("keys an authenticated Entra person separately even without shared membership", () => {
    expect(isSharedReactor(session("entra-oidc"), false, false)).toBe(true);
  });

  it("does not make other sessions or loopback requests shared by implication", () => {
    expect(isSharedReactor(session(), false, false)).toBe(false);
    expect(isSharedReactor({ kind: "loopback", scopes: ["admin"] }, true, true)).toBe(false);
  });

  it("keeps the existing shared-membership and Cloud-guest classifications", () => {
    expect(isSharedReactor(session(), true, false)).toBe(true);
    expect(isSharedReactor(session(), false, true)).toBe(true);
  });
});
