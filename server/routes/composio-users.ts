// GET  /api/connectors/composio-users             who holds connected apps in the person's own Composio project
// POST /api/connectors/composio-users { userId }  use that user's connected apps on this computer
// POST /api/connectors/composio-users/refresh     discovery again, as when the Apps page opens; adopts as a key save does
// GET  /api/connectors/composio-users/organizations  the organizations a saved personal key belongs to
// POST /api/connectors/composio-users/organizations { orgId }  use that organization's Composio For You apps
// POST /api/connectors/composio-sign-in           start Sign in with Composio: the page to approve it on
// GET  /api/connectors/composio-sign-in           its state; once, when approved, the personal key to save as a pasted one
// DELETE /api/connectors/composio-sign-in         stop waiting
import type { AppConfig } from "../config.ts";
import type { ComposioSignIn } from "../composio-sign-in.ts";
import { COMPOSIO_USER_ID, PERSONAL_KEY_SHARED_REFUSAL, type UsersState } from "../composio-users.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ComposioUserRouteDeps {
  cfg(): AppConfig;
  /** Security: on a server several people share, each member has their own Composio user, so none is chosen here. */
  shared(): boolean;
  mode(cfg: AppConfig): "managed" | "self-hosted" | "unavailable";
  state(cfg: AppConfig): Promise<UsersState>;
  switchUser(cfg: AppConfig, userId: string): Promise<UsersState>;
  rediscover(cfg: AppConfig): Promise<UsersState>;
  /** Apps came into use without a sign-in here. */
  switched(): void;
  organizations?(cfg: AppConfig): Promise<Array<{ id: string; name: string }>>;
  chooseOrganization?(cfg: AppConfig, orgId: string): Promise<unknown>;
  signIn?: ComposioSignIn;
  /** Security: a personal key is held here, so none may be fetched either. */
  personalHeld?(): boolean;
}

const SIGN_IN = "/api/connectors/composio-sign-in";

const ORGANIZATIONS = "/api/connectors/composio-users/organizations";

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
    choose: state.choose,
    ...(state.personal ? { personal: { orgName: state.personal.orgName } } : {}),
  };
}

function failure(error: unknown): { status: number; error: string } {
  const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 502;
  return { status, error: error instanceof Error ? error.message : String(error) };
}

export function createComposioUserRoutes(deps: ComposioUserRouteDeps): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    if (path === SIGN_IN && deps.signIn) {
      if (method !== "GET" && method !== "POST" && method !== "DELETE") return PASS;
      if (deps.shared() || deps.personalHeld?.()) return json(res, 403, { error: PERSONAL_KEY_SHARED_REFUSAL });
      try {
        if (method === "DELETE") { deps.signIn.cancel(); return json(res, 200, { state: "none" }); }
        return json(res, 200, method === "POST" ? await deps.signIn.start() : await deps.signIn.poll());
      } catch (error) {
        const { status, error: message } = failure(error);
        return json(res, status, { error: message });
      }
    }
    if (path === ORGANIZATIONS && deps.organizations && deps.chooseOrganization) {
      if (method !== "GET" && method !== "POST") return PASS;
      if (deps.shared()) return json(res, 403, { error: "On a computer several people share, each person's connected apps stay their own." });
      const cfg = deps.cfg();
      try {
        if (method === "POST") {
          const body = await readBody(req) as { orgId?: unknown } | null;
          const orgId = typeof body?.orgId === "string" ? body.orgId.trim() : "";
          if (!COMPOSIO_USER_ID.test(orgId)) return json(res, 400, { error: "Choose one of the listed organizations" });
          await deps.chooseOrganization(cfg, orgId);
          deps.switched();
        }
        return json(res, 200, { organizations: await deps.organizations(cfg), current: cfg.composio?.personal?.orgId ?? null });
      } catch (error) {
        const { status, error: message } = failure(error);
        return json(res, status, { error: message });
      }
    }
    const refresh = path === "/api/connectors/composio-users/refresh";
    if (refresh ? method !== "POST" : path !== "/api/connectors/composio-users" || (method !== "GET" && method !== "POST")) return PASS;
    if (deps.shared()) return json(res, 403, { error: "On a computer several people share, each person's connected apps stay their own." });
    const cfg = deps.cfg();
    if (deps.mode(cfg) !== "self-hosted") return json(res, 200, { available: false });
    try {
      if (method === "GET") return json(res, 200, publicState(await deps.state(cfg)));
      if (refresh) {
        const before = cfg.composio?.userId;
        const state = await deps.rediscover(cfg);
        const adopted = state.current.userId !== before;
        if (adopted) deps.switched();
        return json(res, 200, { ...publicState(state), ...(adopted ? { adopted: true } : {}) });
      }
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
