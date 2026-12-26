/** What the members of a team may do, as its Owner and Admins set it. The Owner and Admins may always do everything, and a
 * rule never takes away what already exists. On the wire: `GET|PUT /api/team/rules`, and `teamRules` in the page's config. */
export interface TeamRules {
  /** Who may create a bot, in any way. */
  makeBots: TeamRuleValue;
  /** Who may open a bot to everyone or to a whole department. Sharing with named people is always allowed. */
  shareWithEveryone: TeamRuleValue;
  /** Who may add an app of their own. Signing in to one an admin set to "each person uses their own" is always allowed. */
  connectApps: TeamRuleValue;
}

export type TeamRuleValue = "everyone" | "admins";
export type TeamRule = keyof TeamRules;

export const TEAM_RULES_PATH = "/api/team/rules";
/** `code` in the body of a request a rule refused; `rule` beside it names the rule. */
export const TEAM_RULE_REFUSED = "team_rule";

export const TEAM_RULE_NAMES: readonly TeamRule[] = ["makeBots", "shareWithEveryone", "connectApps"];
export const OPEN_TEAM_RULES: Readonly<TeamRules> = { makeBots: "everyone", shareWithEveryone: "everyone", connectApps: "everyone" };

/** Whether someone may do what this rule is about. No rules, as anywhere but on a team, allow everything. */
export function ruleAllows(rules: TeamRules | null | undefined, rule: TeamRule, admin: boolean): boolean {
  return admin || rules?.[rule] !== "admins";
}

/** The rules a request changes: at least one, and nothing else. Null when it is anything different. */
export function parseTeamRulesPatch(value: unknown): Partial<TeamRules> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  const valid = entries.length > 0 && entries.every(([name, who]) => (TEAM_RULE_NAMES as readonly string[]).includes(name) && (who === "everyone" || who === "admins"));
  return valid ? Object.fromEntries(entries) as Partial<TeamRules> : null;
}
