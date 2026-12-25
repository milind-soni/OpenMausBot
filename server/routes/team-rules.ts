// GET /api/team/rules: what the team's members may do, for anyone on the team. PUT changes the rules it names, for the Owner
// and Admins by their role on the team as well as their sign-in's scope. Anywhere but on a team's Cloud: 404.
import { parseTeamRulesPatch, TEAM_RULES_PATH, type TeamRule } from "../../shared/team-rules.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { TeamRulesHost } from "../team-rules.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** What the team's activity calls each change. */
const ACTIONS: Readonly<Record<TeamRule, string>> = { makeBots: "rules.make-bots", shareWithEveryone: "rules.share-with-everyone", connectApps: "rules.connect-apps" };

export interface TeamRulesRouteDeps {
  rules: Pick<TeamRulesHost, "read" | "change" | "mayChange"> | null;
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
    if (!rules.mayChange(auth)) return json(res, 403, userError("serverError.auth.lacksScope", { scope: "admin" }));
    const patch = parseTeamRulesPatch(await readBody(req));
    if (!patch) return json(res, 400, { error: 'Send any of makeBots, shareWithEveryone and connectApps, each "everyone" or "admins".' });
    const changes = rules.change(patch);
    for (const { rule, before, after } of changes) {
      record(auth, { category: "config", action: ACTIONS[rule], changed: [rule], before: { [rule]: before }, after: { [rule]: after } });
    }
    if (changes.length) changed();
    return json(res, 200, rules.read());
  };
}
