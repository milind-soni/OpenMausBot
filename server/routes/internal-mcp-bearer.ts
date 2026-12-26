import type { SendTurnInput } from "../contracts.ts";
import type { McpTokenRefusal } from "../mcp-oauth.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export const isMcpBearerPath = (path: string): boolean => path === "/api/internal/mcp-bearer";

export type McpBearerOAuth = {
  accessToken(name: string, url: string): Promise<string | null>;
  accessTokenAndExpiry?(name: string, url: string): Promise<{ token: string; expiresAt: number | null } | null>;
  tokenExpiry(name: string, url: string): number | null;
  tokenRefused(name: string, url: string, options?: { refusedToken?: string; keepUnrenewable?: boolean }): Promise<McpTokenRefusal>;
};

export interface InternalMcpBearerRouteDeps {
  capability: {
    botId: string;
    threadId: string;
    mcpBearer?: { name: string; url: string; oauth: McpBearerOAuth; brokered?: boolean };
  };
  readBody(): Promise<unknown>;
  requireActive(): void;
  isEnabled?: (name: string) => boolean;
  onToken?: (turn: { botId: string; threadId: string }, name: string, token: string) => boolean;
}

/** Attaches per-server loopback bearer renewal grants for OAuth URL MCP servers in a turn. */
export function attachMcpAuth(
  integrations: NonNullable<SendTurnInput["integrations"]>,
  custom: NonNullable<NonNullable<SendTurnInput["integrations"]>["custom"]>,
  turn: { botId: string; threadId: string; generation: string; port: number },
  oauthFor: (threadId: string, generation: string, name: string, url: string) => McpBearerOAuth | null,
  mint: (name: string, url: string, oauth: McpBearerOAuth, brokered: boolean) => string,
  isBrokered?: (turn: { botId: string; threadId: string }, name: string) => boolean,
): void {
  const mcpAuth: NonNullable<SendTurnInput["integrations"]>["mcpAuth"] = {};
  for (const [name, server] of Object.entries(custom)) {
    if (!("url" in server)) continue;
    const oauth = oauthFor(turn.threadId, turn.generation, name, server.url);
    if (!oauth) continue;
    const brokered = isBrokered?.({ botId: turn.botId, threadId: turn.threadId }, name) === true;
    mcpAuth[name] = { harnessUrl: `http://127.0.0.1:${turn.port}`, token: mint(name, server.url, oauth, brokered), expiresAt: oauth.tokenExpiry(name, server.url) };
  }
  if (Object.keys(mcpAuth).length) integrations.mcpAuth = mcpAuth;
}

/** Renews the current turn's OAuth MCP bearer token while its capability stays active and enabled. */
export function createInternalMcpBearerRoutes(deps: InternalMcpBearerRouteDeps): RouteHandler {
  const { capability, readBody, requireActive, isEnabled, onToken } = deps;
  return async ({ res, path, method, json }) => {
    if (method !== "POST" || !isMcpBearerPath(path)) return PASS;

    const body = await readBody() as { refused?: unknown; token?: unknown } | null | undefined;
    requireActive();
    const target = capability.mcpBearer;
    if (!target) return json(res, 403, { error: "unauthorized" });
    if (isEnabled && !isEnabled(target.name)) return json(res, 401, { status: "ended" });
    if (body?.refused === true) {
      const refusedToken = !target.brokered && typeof body.token === "string" && body.token ? body.token : undefined;
      const status = await target.oauth.tokenRefused(target.name, target.url, { ...(refusedToken ? { refusedToken } : {}), keepUnrenewable: true });
      requireActive();
      if (isEnabled && !isEnabled(target.name)) return json(res, 401, { status: "ended" });
      if (status !== "refreshed") return json(res, 401, { status: "ended" });
    }
    const pair = target.oauth.accessTokenAndExpiry
      ? await target.oauth.accessTokenAndExpiry(target.name, target.url)
      : await target.oauth.accessToken(target.name, target.url).then((token) => token ? { token, expiresAt: target.oauth.tokenExpiry(target.name, target.url) } : null);
    requireActive();
    if (isEnabled && !isEnabled(target.name)) return json(res, 401, { status: "ended" });
    if (!pair) return json(res, 401, { status: "ended" });
    if (target.brokered) {
      if (!onToken?.({ botId: capability.botId, threadId: capability.threadId }, target.name, pair.token)) {
        return json(res, 401, { status: "ended" });
      }
      return json(res, 200, { refreshed: true, expiresAt: pair.expiresAt });
    }
    onToken?.({ botId: capability.botId, threadId: capability.threadId }, target.name, pair.token);
    return json(res, 200, { token: pair.token, expiresAt: pair.expiresAt });
  };
}
