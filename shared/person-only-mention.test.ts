import { describe, expect, it } from "vitest";
import { mentionablePeople } from "./person-mention";
import { mentionsOnlyTeammates } from "./person-only-mention";

describe("mentionsOnlyTeammates", () => {
  const people = mentionablePeople([
    { key: "mira@acme.test", name: "Mira Chen" },
    { key: "leo@acme.test", name: "Leo Park" },
  ]);

  it("returns true when a message tags a teammate and no bot or department", () => {
    expect(mentionsOnlyTeammates("@Mira can you check this before we send it?", {
      people,
      botNames: ["Closer", "Prospector"],
      departmentNames: ["Sales", "Support"],
    })).toBe(true);
  });

  it("returns false when a bot, department, or @everyone is also targeted", () => {
    expect(mentionsOnlyTeammates("@Mira @Closer please draft it", {
      people,
      botNames: ["Closer"],
      hasExplicitBotOrDept: true,
    })).toBe(false);
    expect(mentionsOnlyTeammates("@Mira @everyone", {
      people,
      botNames: ["Closer"],
      everyoneTagged: true,
    })).toBe(false);
  });

  it("returns false for plain messages with no @person mention", () => {
    expect(mentionsOnlyTeammates("Can someone draft the follow-up?", {
      people,
      botNames: ["Closer"],
    })).toBe(false);
  });
});
