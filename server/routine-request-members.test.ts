import { describe, expect, it } from "vitest";

import { MAX_ROUTINE_BOTS } from "./routine-lanes.ts";
import { proposalMembers, routineProposalSchema, storedOperationSchema } from "./routine-request-schemas.ts";

describe("chat automation membership", () => {
  const members = Array.from({ length: MAX_ROUTINE_BOTS }, (_, i) => "bot-" + i);

  it("rejects empty updates unless they specify membership", () => {
    const update = { action: "update", routineId: "routine", changes: {} };
    expect(routineProposalSchema.safeParse(update).success).toBe(false);
    expect(routineProposalSchema.safeParse({ ...update, botIds: [] }).success).toBe(true);
    const stored = { ...update, expectedUpdatedAt: 1 };
    expect(storedOperationSchema.safeParse(stored).success).toBe(false);
    expect(storedOperationSchema.safeParse({ ...stored, botIds: ["owner"] }).success).toBe(true);
  });

  it("distinguishes keeping membership from clearing secondary bots", () => {
    expect(proposalMembers("owner").parse(undefined)).toBeUndefined();
    expect(proposalMembers("owner").parse([])).toEqual(["owner"]);
    expect(proposalMembers("owner").parse(["owner"])).toEqual(["owner"]);
  });

  it("puts the owner first and retains the order of distinct secondary bots", () => {
    expect(proposalMembers("owner").parse([" b ", "owner", "a", "b"])).toEqual(["owner", "b", "a"]);
  });

  it("counts an implicit owner before accepting a full group", () => {
    expect(proposalMembers(members[0]!).parse(members)).toEqual(members);
    expect(proposalMembers("owner").safeParse(members).success).toBe(false);
  });

  it("rejects malformed entries instead of silently removing members", () => {
    for (const invalid of [null, "a", [" "], [123], ["a".repeat(129)], ["a", null]]) {
      expect(proposalMembers("owner").safeParse(invalid).success).toBe(false);
    }
  });
});
