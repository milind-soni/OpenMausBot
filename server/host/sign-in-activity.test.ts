import { describe, expect, it } from "vitest";

import { activityAfterSignInBlock } from "./sign-in-activity.ts";

describe("activityAfterSignInBlock", () => {
  it("keeps a signed-out person turn visibly waiting, not idle", () => {
    expect(activityAfterSignInBlock(true)).toBe("waiting-on-you");
  });

  it("leaves other failures as idle", () => {
    expect(activityAfterSignInBlock(false)).toBe("idle");
  });
});
