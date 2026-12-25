// GET /api/team/rules: what the team's members may do, for anyone on the team. PUT changes the rules it names; it is not in
// the client allow-list, so only the Owner and Admins reach it. Anywhere but on a team's Cloud: 404.
import { parseTeamRulesPatch, TEAM_RULES_PATH } from "../../shared/team-rules.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { TeamRulesHost } from "../team-rules.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface TeamRulesRouteDeps {
  rules: Pick<TeamRulesHost, "read" | "change"> | null;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  /** The rules changed: open pages are told. */
  changed(): void;
}

export function createTeamRulesRoutes({ rules, record, changed }: TeamRulesRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== TEAM_RULES_PATH) return PASS;
    if (!rules) return json(res, 404, { error: "not found" });
    if (method === "GET") return json(res, 200, rules.read());
    if (method !== "PUT") return json(res, 405, { error: "method not allowed" });
    const patch = parseTeamRulesPatch(await readBody(req));
    if (!patch) return json(res, 400, { error: 'Send any of makeBots, shareWithEveryone and connectApps, each "everyone" or "admins".' });
    const changes = rules.change(patch);
    for (const { rule, before, after } of changes) {
      record(auth, { category: "config", action: "rules.update", target: { kind: "team-rule", id: rule }, changed: [rule], before: { [rule]: before }, after: { [rule]: after } });
    }
    if (changes.length) changed();
    return json(res, 200, rules.read());
  };
}
