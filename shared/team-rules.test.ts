import { describe, expect, it } from "vitest";
import { OPEN_TEAM_RULES, parseTeamRulesPatch, ruleAllows, TEAM_RULE_NAMES } from "./team-rules.ts";

describe("a team's rules", () => {
  it("start with everyone allowed everything", () => {
    for (const rule of TEAM_RULE_NAMES) {
      expect(OPEN_TEAM_RULES[rule]).toBe("everyone");
      expect(ruleAllows({ ...OPEN_TEAM_RULES }, rule, false)).toBe(true);
      expect(ruleAllows(null, rule, false), "nowhere but on a team is anything held back").toBe(true);
    }
  });

  it("hold back members only, and only for the rule they name", () => {
    const rules = { ...OPEN_TEAM_RULES, makeBots: "admins" as const };
    expect(ruleAllows(rules, "makeBots", false)).toBe(false);
    expect(ruleAllows(rules, "makeBots", true)).toBe(true);
    expect(ruleAllows(rules, "connectApps", false)).toBe(true);
  });

  it("change by a body that names at least one rule and nothing else", () => {
    expect(parseTeamRulesPatch({ makeBots: "admins" })).toEqual({ makeBots: "admins" });
    expect(parseTeamRulesPatch({ shareWithEveryone: "everyone", connectApps: "admins" })).toEqual({ shareWithEveryone: "everyone", connectApps: "admins" });
    for (const body of [null, "admins", [], {}, { makeBots: "nobody" }, { makeBots: null }, { deleteBots: "admins" }, { makeBots: "admins", extra: 1 }]) {
      expect(parseTeamRulesPatch(body), JSON.stringify(body)).toBeNull();
    }
  });
});
