import { z } from "zod";

import {
  INTEGRATION_ACTIONS,
  INTEGRATION_TOKEN_DEFAULT_RATE_LIMIT,
  INTEGRATION_TOKEN_MAX_BOTS,
  INTEGRATION_TOKEN_MAX_EXPIRY_DAYS,
  INTEGRATION_TOKEN_MAX_RATE_LIMIT,
} from "../../shared/integration-api.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { IntegrationTokenManager } from "../integration-tokens.ts";
import type { RequestAuth } from "../request-auth.ts";
import { schemaIssue } from "../schema.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const DAY_MS = 24 * 60 * 60_000;
const BOT_ID = /^[\w-]{1,128}$/;
const TOKEN_ID = /^[A-Za-z0-9_-]{1,128}$/;

const createSchema = z.object({
  name: z.string().trim().min(1).max(80).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), "Name cannot contain control characters"),
  botIds: z.array(z.string().trim().regex(BOT_ID, "Use a bot id")).min(1).max(INTEGRATION_TOKEN_MAX_BOTS),
  actions: z.array(z.enum(INTEGRATION_ACTIONS)).min(1),
  expiresAt: z.number().finite().optional(),
  expiresInDays: z.number().int().min(1).max(INTEGRATION_TOKEN_MAX_EXPIRY_DAYS).optional(),
  rateLimitPerMinute: z.number().int().min(1).max(INTEGRATION_TOKEN_MAX_RATE_LIMIT).optional(),
}).strict().refine((value) => value.expiresAt === undefined || value.expiresInDays === undefined, {
  message: "Use either expiresAt or expiresInDays, not both",
  path: ["expiresAt"],
});

const settingsSchema = z.object({ enabled: z.boolean() }).strict();

export interface IntegrationTokenRouteDeps {
  manager: IntegrationTokenManager;
  botExists?: (botId: string) => boolean;
  record?: (auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">) => void;
  now?: () => number;
}

export function createIntegrationTokenRoutes(deps: IntegrationTokenRouteDeps): RouteHandler {
  const now = deps.now ?? Date.now;
  return async ({ req, res, url, path, method, auth, json: answer, readBody }) => {
    const base = path === "/api/integration-tokens";
    const settings = path === "/api/integration-tokens/settings";
    const audit = path === "/api/integration-tokens/audit";
    const item = /^\/api\/integration-tokens\/([A-Za-z0-9_-]{1,128})$/.exec(path);
    if (!base && !settings && !audit && !item) return PASS;
    if (!auth.scopes.includes("admin")) return answer(res, 403, { error: "Only an admin can manage integration tokens.", code: "forbidden" });
    const methodNotAllowed = (allowed: string) => {
      res.setHeader("allow", allowed);
      return answer(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
    };
    const failure = (error: unknown) => {
      const parsed = z.object({ status: z.number().int().optional(), code: z.string().optional() }).safeParse(error);
      const status = parsed.success ? parsed.data.status ?? 500 : 500;
      const code = parsed.success && parsed.data.code ? { code: parsed.data.code } : {};
      return answer(res, status, { error: error instanceof Error ? error.message : "Request failed", ...code });
    };

    try {
      if (base) {
        if (method === "GET") {
          const status = deps.manager.status();
          return answer(res, 200, {
            enabled: status.enabled,
            tokens: status.tokens,
            actions: [...INTEGRATION_ACTIONS],
            limits: {
              defaultRateLimitPerMinute: INTEGRATION_TOKEN_DEFAULT_RATE_LIMIT,
              maxRateLimitPerMinute: INTEGRATION_TOKEN_MAX_RATE_LIMIT,
              maxExpiryDays: INTEGRATION_TOKEN_MAX_EXPIRY_DAYS,
              maxBots: INTEGRATION_TOKEN_MAX_BOTS,
            },
          });
        }
        if (method !== "POST") return methodNotAllowed("GET, POST");
        const parsed = createSchema.safeParse(await readBody(req));
        if (!parsed.success) return answer(res, 400, { error: schemaIssue(parsed.error, "Send { name, botIds, actions }"), code: "invalid_request" });
        const botIds = [...new Set(parsed.data.botIds)];
        if (deps.botExists) {
          const missing = botIds.find((id) => !deps.botExists!(id));
          if (missing) return answer(res, 400, { error: `No bot with id ${missing}.`, code: "unknown_bot", botId: missing });
        }
        const expiresAt = parsed.data.expiresAt ?? (parsed.data.expiresInDays === undefined ? undefined : now() + parsed.data.expiresInDays * DAY_MS);
        const created = deps.manager.create({
          name: parsed.data.name,
          botIds,
          actions: parsed.data.actions,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(parsed.data.rateLimitPerMinute === undefined ? {} : { rateLimitPerMinute: parsed.data.rateLimitPerMinute }),
        });
        deps.record?.(auth, {
          category: "config",
          action: "integration-token.create",
          target: { kind: "integration-token", id: created.token.id, name: created.token.name },
          after: {
            name: created.token.name,
            botIds: created.token.botIds,
            actions: created.token.actions,
            ...(created.token.expiresAt === undefined ? {} : { expiresAt: created.token.expiresAt }),
            rateLimitPerMinute: created.token.rateLimitPerMinute,
          },
        });
        res.setHeader("cache-control", "no-store");
        return answer(res, 201, created);
      }
      if (settings) {
        if (method !== "POST") return methodNotAllowed("POST");
        const parsed = settingsSchema.safeParse(await readBody(req));
        if (!parsed.success) return answer(res, 400, { error: schemaIssue(parsed.error, "Send {\"enabled\": true | false}"), code: "invalid_request" });
        const enabled = deps.manager.setEnabled(parsed.data.enabled);
        deps.record?.(auth, {
          category: "config",
          action: enabled ? "integration-token.on" : "integration-token.off",
          target: { kind: "settings" },
          after: { enabled },
        });
        return answer(res, 200, { enabled });
      }
      if (audit) {
        if (method !== "GET") return methodNotAllowed("GET");
        const tokenId = url.searchParams.get("tokenId") ?? undefined;
        if (tokenId !== undefined && !TOKEN_ID.test(tokenId)) return answer(res, 400, { error: "Invalid tokenId.", code: "invalid_request" });
        const rawLimit = url.searchParams.get("limit");
        if (rawLimit !== null && !/^\d{1,3}$/.test(rawLimit)) return answer(res, 400, { error: "limit must be a whole number.", code: "invalid_request" });
        const limit = rawLimit === null ? undefined : Number(rawLimit);
        return answer(res, 200, { audit: deps.manager.listAudit({ ...(tokenId ? { tokenId } : {}), ...(limit === undefined ? {} : { limit }) }) });
      }
      if (!item) return PASS;
      if (method !== "DELETE") return methodNotAllowed("DELETE");
      const revoked = deps.manager.revoke(item[1]!);
      if (!revoked) return answer(res, 404, { error: "No such integration token.", code: "not_found" });
      deps.record?.(auth, {
        category: "config",
        action: "integration-token.revoke",
        target: { kind: "integration-token", id: revoked.id, name: revoked.name },
        after: { revokedAt: revoked.revokedAt },
      });
      return answer(res, 200, { ok: true, token: revoked });
    } catch (error) {
      return failure(error);
    }
  };
}
