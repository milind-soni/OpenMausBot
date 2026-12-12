//   GET /api/bots/:id/quick-actions  →  {actions, pending?}
// A few short requests a person could send this bot now. `pending`: a newer set is being written, ask again shortly.
// No model, or nothing known about the bot: an empty list, never an error.
import type { QuickActionsReply } from "../quick-actions.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface QuickActionsRouteDeps {
  exists(botId: string): boolean;
  read(botId: string): QuickActionsReply;
}

export function createQuickActionsRoutes(deps: QuickActionsRouteDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    const m = path.match(/^\/api\/bots\/([\w-]+)\/quick-actions$/);
    if (!m) return PASS;
    if (method !== "GET") return json(res, 405, { error: "Use GET." });
    if (!deps.exists(m[1]!)) return json(res, 404, { error: "no such bot" });
    return json(res, 200, deps.read(m[1]!));
  };
}
