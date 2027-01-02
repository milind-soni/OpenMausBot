import type { IncomingMessage, ServerResponse } from "node:http";

import { INTEGRATION_API_PREFIX } from "../shared/integration-api.ts";
import { appendAdminAction, type AdminActionRow } from "./admin-activity.ts";
import { DATA_DIR } from "./config.ts";
import type { DecisionActor } from "./decision-log.ts";
import { json } from "./harness/http.ts";
import { authorizeIntegrationRequest, IntegrationTokenManager, type IntegrationAuthorization } from "./integration-tokens.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createIntegrationTokenRoutes } from "./routes/integration-tokens.ts";
import type { Store } from "./store.ts";

export interface IntegrationTokenHostDeps {
  store?: Pick<Store, "bot" | "onChange">;
  manager?: IntegrationTokenManager;
  file?: string;
  now?: () => number;
  record?: (auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">) => void;
}

function auditActor(auth: RequestAuth): DecisionActor {
  if (auth.kind === "loopback") return auth.trust === "service" ? { kind: "worker" } : { kind: "loopback" };
  const session = auth.session;
  return {
    kind: "session",
    sessionId: session.id,
    label: session.label,
    ...(session.email ? { email: session.email } : {}),
    ...(session.userId && !session.userId.startsWith("portal:") ? { userId: session.userId } : {}),
  };
}

function refuse(res: ServerResponse, auth: Extract<IntegrationAuthorization, { ok: false }>): true {
  if (auth.status === 401) res.setHeader("www-authenticate", 'Bearer realm="openmausbot"');
  if (auth.retryAfterSeconds !== undefined) res.setHeader("retry-after", String(auth.retryAfterSeconds));
  json(res, auth.status, { error: auth.error, code: auth.code });
  return true;
}

export function createIntegrationTokenHost(deps: IntegrationTokenHostDeps = {}) {
  const manager = deps.manager ?? new IntegrationTokenManager({
    ...(deps.file ? { file: deps.file } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
  const stopStore = deps.store?.onChange((change) => {
    if (change.type !== "bot.deleted") return;
    try {
      manager.removeBot(change.botId);
    } catch (error) {
      console.warn("integration tokens: could not remove deleted bot scope:", error);
    }
  });
  const record = deps.record ?? ((auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">) => {
    appendAdminAction(DATA_DIR, { ...row, actor: auditActor(auth) });
  });
  const routes = createIntegrationTokenRoutes({
    manager,
    ...(deps.store ? { botExists: (botId: string) => Boolean(deps.store!.bot(botId)) } : {}),
    record,
    ...(deps.now ? { now: deps.now } : {}),
  });

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== INTEGRATION_API_PREFIX && !url.pathname.startsWith(`${INTEGRATION_API_PREFIX}/`)) return false;
    res.setHeader("cache-control", "no-store");
    if (url.pathname === `${INTEGRATION_API_PREFIX}/me` && req.method === "GET") {
      const auth = authorizeIntegrationRequest(manager, req.headers.authorization, {}, { method: "GET", path: url.pathname });
      if (!auth.ok) return refuse(res, auth);
      auth.complete(200);
      json(res, 200, { token: manager.list().find((token) => token.id === auth.token.id) ?? auth.token });
      return true;
    }
    if (url.pathname === `${INTEGRATION_API_PREFIX}/me`) {
      req.resume();
      res.setHeader("allow", "GET");
      json(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
      return true;
    }
    req.resume();
    json(res, 404, { error: "Not found.", code: "not_found" });
    return true;
  }

  return {
    manager,
    routes,
    handle,
    close() {
      stopStore?.();
      manager.close();
    },
  };
}
