// GET  /api/connectors/composio-users             who holds connected apps in the person's own Composio project
// POST /api/connectors/composio-users { userId }  use that user's connected apps on this computer
import type { AppConfig } from "../config.ts";
import { COMPOSIO_USER_ID, type UsersState } from "../composio-users.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ComposioUserRouteDeps {
  cfg(): AppConfig;
  /** Security: on a server several people share, each member has their own Composio user, so none is chosen here. */
  shared(): boolean;
  mode(cfg: AppConfig): "managed" | "self-hosted" | "unavailable";
  state(cfg: AppConfig): Promise<UsersState>;
  switchUser(cfg: AppConfig, userId: string): Promise<UsersState>;
  /** Apps came into use without a sign-in here. */
  switched(): void;
}

const listing = (user: UsersState["others"][number]) => ({ userId: user.userId, apps: [...user.apps], accounts: user.accounts, overCap: [...user.overCap] });

/** Security: Composio's account records carry tokens; only ids, toolkit slugs and counts leave the server. */
function publicState(state: UsersState) {
  return {
    available: true,
    current: { ...listing(state.current), foreign: state.current.foreign },
    others: state.others.map(listing),
    ...(state.previous ? { previous: state.previous } : {}),
    truncated: state.truncated,
    unattributed: state.unattributed,
    ...(state.unaligned?.length ? { unaligned: [...state.unaligned] } : {}),
  };
}

function failure(error: unknown): { status: number; error: string } {
  const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 502;
  return { status, error: error instanceof Error ? error.message : String(error) };
}

export function createComposioUserRoutes(deps: ComposioUserRouteDeps): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    if (path !== "/api/connectors/composio-users" || (method !== "GET" && method !== "POST")) return PASS;
    if (deps.shared()) return json(res, 403, { error: "On a computer several people share, each person's connected apps stay their own." });
    const cfg = deps.cfg();
    if (deps.mode(cfg) !== "self-hosted") return json(res, 200, { available: false });
    try {
      if (method === "GET") return json(res, 200, publicState(await deps.state(cfg)));
      const body = await readBody(req) as { userId?: unknown } | null;
      const userId = typeof body?.userId === "string" ? body.userId.trim() : "";
      if (!COMPOSIO_USER_ID.test(userId)) return json(res, 400, { error: "Choose one of the listed Composio users" });
      const state = await deps.switchUser(cfg, userId);
      deps.switched();
      return json(res, 200, publicState(state));
    } catch (error) {
      const { status, error: message } = failure(error);
      return json(res, status, { error: message });
    }
  };
}
