// The Don't on a chat's quiet line "I'll tell you when they answer.".
import type { AppWatchEngine } from "../app-watch/engine.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** `watch` is null where no bot watches an app. Only a person's press reaches this: no bot tool calls it. */
export function createAppWatchRoutes(deps: { watch(): Pick<AppWatchEngine, "stopFollowing"> | null }): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    const match = /^\/api\/threads\/([\w-]+)\/app-follows\/([\w-]+)\/stop$/.exec(path);
    if (!match) return PASS;
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Administrator access required" });
    // One that is already closed is what the person asked for.
    deps.watch()?.stopFollowing(match[1]!, match[2]!);
    return json(res, 200, { ok: true });
  };
}
