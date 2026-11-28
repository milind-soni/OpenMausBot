import { createHash } from "node:crypto";
import { z } from "zod";

import { PHOTO_FRAME_RPC, UI_PLUGIN_RPC_METHODS, type UiPluginRpcMethod } from "../../packages/phone-protocol/src/app-rpc.ts";
import { UI_PLUGIN_ID_PATTERN } from "../../packages/phone-protocol/src/wire.ts";
import { PHOTO_FRAME_PLUGIN_ID } from "../../shared/dashboard-photos.ts";
import { APP_LIMITS } from "../../shared/app.ts";
import { RPC_HOST_REFUSED, RPC_INVALID_PARAMS, RPC_METHOD_NOT_FOUND } from "../../shared/app-frame/bridge.ts";
import { pluginHasUse, UI_PLUGIN_LIMITS } from "../../shared/ui-plugins.ts";
import { rowRate } from "../chat-apps.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { PluginConnectorGateway } from "../ui-plugins/connector-gateway.ts";
import type { UiPluginRegistry } from "../ui-plugins/registry.ts";
import type { PluginStateStore } from "../ui-plugins/state-store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const botIdSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const INSTALL_PATH = /^\/api\/ui-plugins\/([^/]+)\/install$/;
const PLUGIN_ITEM_PATH = /^\/api\/ui-plugins\/([^/]+)$/;
const DOCUMENT_PATH = /^\/api\/ui-plugins\/([^/]+)\/document$/;
const RPC_PATH = /^\/api\/bots\/([^/]+)\/ui-plugins\/([^/]+)\/rpc$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function preferenceUserId(auth: RequestAuth): string | null {
  if (auth.kind === "loopback") return auth.trust === "service" ? null : "local-owner";
  const { session } = auth;
  if (session.moveIn) return null;
  if (session.userId && session.membershipAuthority !== "portal") return `user:${session.userId}`;
  const email = session.email?.trim().toLowerCase();
  if (email) return `email:${createHash("sha256").update(email).digest("hex")}`;
  return session.membershipAuthority ? null : "local-owner";
}

function decodePluginSegment(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return UI_PLUGIN_ID_PATTERN.test(decoded) ? decoded : null;
}

export function createUiPluginsRoutes(deps: {
  registry: UiPluginRegistry;
  stateStore: PluginStateStore;
  connector: PluginConnectorGateway;
  authorizeMember?: (auth: RequestAuth) => Promise<boolean> | boolean;
  canAccessBot?: (auth: RequestAuth, botId: string) => boolean;
}): RouteHandler {
  const rpcRate = rowRate(APP_LIMITS.rpcPerMinute, 60_000);

  async function authorizedUserId(
    auth: RequestAuth,
  ): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
    if (auth.kind === "loopback") {
      if (auth.trust === "service" || (!auth.scopes.includes("client") && !auth.scopes.includes("admin"))) {
        return { ok: false, error: "Family member access required" };
      }
    } else {
      if (auth.session.moveIn || (!auth.scopes.includes("client") && !auth.scopes.includes("admin"))) {
        return { ok: false, error: "Family member access required" };
      }
    }
    const userId = preferenceUserId(auth);
    if (!userId) {
      return { ok: false, error: "A stable family account identity is required" };
    }
    if (deps.authorizeMember && !(await deps.authorizeMember(auth))) {
      return { ok: false, error: "Family membership required" };
    }
    return { ok: true, userId };
  }

  return async ({ req, res, path, method, url, auth, json, readBody }) => {
    const isList = path === "/api/ui-plugins";
    const installMatch = INSTALL_PATH.exec(path);
    const itemMatch = PLUGIN_ITEM_PATH.exec(path);
    const docMatch = DOCUMENT_PATH.exec(path);
    const rpcMatch = RPC_PATH.exec(path);

    if (!isList && !installMatch && !itemMatch && !docMatch && !rpcMatch) {
      return PASS;
    }

    res.setHeader("cache-control", "private, no-store");

    const access = await authorizedUserId(auth);
    if (!access.ok) {
      return json(res, 403, { error: access.error, code: "forbidden" });
    }

    if (isList) {
      if (method !== "GET") return json(res, 405, { error: "Method not allowed", code: "invalid_request" });
      return json(res, 200, { plugins: deps.registry.listCatalog().filter((plugin) => plugin.id !== PHOTO_FRAME_PLUGIN_ID) });
    }

    if (installMatch) {
      if (method !== "POST") return json(res, 405, { error: "Method not allowed", code: "invalid_request" });
      const pluginId = decodePluginSegment(installMatch[1]!);
      if (!pluginId) return json(res, 400, { error: "Invalid plugin id", code: "invalid_request" });
      const outcome = deps.registry.install(pluginId);
      if (!outcome.ok) return json(res, outcome.status, { error: outcome.error, code: outcome.code });
      return json(res, 200, { plugin: outcome.plugin });
    }

    if (itemMatch) {
      if (method !== "DELETE") return json(res, 405, { error: "Method not allowed", code: "invalid_request" });
      const pluginId = decodePluginSegment(itemMatch[1]!);
      if (!pluginId) return json(res, 400, { error: "Invalid plugin id", code: "invalid_request" });
      const outcome = deps.registry.uninstall(pluginId);
      if (!outcome.ok) return json(res, outcome.status, { error: outcome.error, code: outcome.code });
      return json(res, 200, { ok: true });
    }

    if (docMatch) {
      if (method !== "GET") return json(res, 405, { error: "Method not allowed", code: "invalid_request" });
      const pluginId = decodePluginSegment(docMatch[1]!);
      if (!pluginId) return json(res, 400, { error: "Invalid plugin id", code: "invalid_request" });
      const parsedBot = botIdSchema.safeParse(url.searchParams.get("botId") ?? "");
      if (!parsedBot.success) return json(res, 400, { error: "A valid botId is required", code: "invalid_request" });
      if (deps.canAccessBot && !deps.canAccessBot(auth, parsedBot.data)) {
        return json(res, 403, { error: "Bot access required", code: "forbidden" });
      }
      const outcome = deps.registry.buildDocument(pluginId);
      if (!outcome.ok) return json(res, outcome.status, { error: outcome.error, code: outcome.code });
      return json(res, 200, outcome.document);
    }

    if (rpcMatch) {
      if (method !== "POST") return json(res, 405, { error: "Method not allowed", code: "invalid_request" });
      const parsedBot = botIdSchema.safeParse(rpcMatch[1]!);
      const pluginId = decodePluginSegment(rpcMatch[2]!);
      if (!parsedBot.success || !pluginId) {
        return json(res, 400, { error: { code: RPC_INVALID_PARAMS, message: "Invalid botId or pluginId." } });
      }
      if (deps.canAccessBot && !deps.canAccessBot(auth, parsedBot.data)) {
        return json(res, 403, { error: { code: RPC_HOST_REFUSED, message: "Bot access required." } });
      }

      const manifest = deps.registry.readInstalledManifest(pluginId);
      if (!manifest) {
        return json(res, 404, { error: { code: RPC_HOST_REFUSED, message: "Plugin is not installed." } });
      }

      if (!rpcRate.take(`${access.userId}:${parsedBot.data}:${pluginId}`)) {
        return json(res, 429, { error: { code: RPC_HOST_REFUSED, message: "Too many calls from this plugin. Wait a moment." } });
      }

      const body = await readBody(req, UI_PLUGIN_LIMITS.rpcArgumentsBytes + 16_384);
      if (!isRecord(body) || typeof body.method !== "string") {
        return json(res, 400, { error: { code: RPC_INVALID_PARAMS, message: "RPC request requires {method, params?}." } });
      }
      if (!(UI_PLUGIN_RPC_METHODS as readonly string[]).includes(body.method)) {
        return json(res, 400, { error: { code: RPC_METHOD_NOT_FOUND, message: "Method not found." } });
      }
      if (body.params !== undefined && !isRecord(body.params)) {
        return json(res, 400, { error: { code: RPC_INVALID_PARAMS, message: "params must be an object." } });
      }

      const rpcMethod = body.method as UiPluginRpcMethod;
      const params = isRecord(body.params) ? body.params : {};

      if (rpcMethod === PHOTO_FRAME_RPC) {
        return json(res, 409, { error: { code: RPC_HOST_REFUSED, message: "Open the dashboard configurator to set up the photo frame." } });
      }

      if (rpcMethod === "mausbot/data/query") {
        return json(res, 409, {
          error: { code: RPC_HOST_REFUSED, message: "UI plugins do not support bot database queries." },
        });
      }

      if (rpcMethod.startsWith("mausbot/state/")) {
        if (!pluginHasUse(manifest.uses, "state")) {
          return json(res, 409, {
            error: { code: RPC_HOST_REFUSED, message: `Plugin "${pluginId}" did not declare "state" in uses.` },
          });
        }
        const scope = { userId: access.userId, botId: parsedBot.data, pluginId };
        if (rpcMethod === "mausbot/state/keys") {
          const keys = deps.stateStore.keys(scope);
          return keys.ok
            ? json(res, 200, { keys: keys.value })
            : json(res, keys.status, { error: { code: RPC_HOST_REFUSED, message: keys.error } });
        }
        const key = params.key;
        if (typeof key !== "string" || key.length === 0 || key.length > APP_LIMITS.pageStateKeyChars) {
          return json(res, 400, {
            error: {
              code: RPC_INVALID_PARAMS,
              message: `A state key is text of 1 to ${APP_LIMITS.pageStateKeyChars} characters.`,
            },
          });
        }
        if (rpcMethod === "mausbot/state/get") {
          const got = deps.stateStore.get(scope, key);
          return got.ok
            ? json(res, 200, got.value === undefined ? {} : { value: got.value })
            : json(res, got.status, { error: { code: RPC_HOST_REFUSED, message: got.error } });
        }
        const saved = deps.stateStore.set(scope, key, params.value);
        return saved.ok
          ? json(res, 200, {})
          : json(res, saved.status, {
              error: { code: saved.status === 400 ? RPC_INVALID_PARAMS : RPC_HOST_REFUSED, message: saved.error },
            });
      }

      if (rpcMethod === "mausbot/connector/accounts") {
        const answer = await deps.connector.accounts({ auth, manifest, params });
        return json(res, answer.status, answer.body);
      }

      const answer = await deps.connector.call({ auth, manifest, params });
      return json(res, answer.status, answer.body);
    }

    return PASS;
  };
}
