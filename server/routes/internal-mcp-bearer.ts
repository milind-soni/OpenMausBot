import type { SendTurnInput } from "../contracts.ts";
import type { McpTokenRefusal } from "../mcp-oauth.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export const isMcpBearerPath = (path: string): boolean => path === "/api/internal/mcp-bearer";

export type McpBearerOAuth = {
  accessToken(name: string, url: string): Promise<string | null>;
  tokenExpiry(name: string, url: string): number | null;
  tokenRefused(name: string, url: string): Promise<McpTokenRefusal>;
};

export interface InternalMcpBearerRouteDeps {
  capability: {
    botId: string;
    threadId: string;
    mcpBearer?: { name: string; url: string; oauth: McpBearerOAuth };
  };
  readBody(): Promise<unknown>;
  requireActive(): void;
  onToken?: (turn: { botId: string; threadId: string }, name: string, token: string) => void;
}

/** Attaches per-server loopback bearer renewal grants for OAuth URL MCP servers in a turn. */
export function attachMcpAuth(
  integrations: NonNullable<SendTurnInput["integrations"]>,
  custom: NonNullable<NonNullable<SendTurnInput["integrations"]>["custom"]>,
  turn: { botId: string; threadId: string; generation: string; port: number },
  oauthFor: (threadId: string, generation: string, name: string, url: string) => McpBearerOAuth | null,
  mint: (name: string, url: string, oauth: McpBearerOAuth) => string,
): void {
  const mcpAuth: NonNullable<SendTurnInput["integrations"]>["mcpAuth"] = {};
  for (const [name, server] of Object.entries(custom)) {
    if (!("url" in server)) continue;
    const oauth = oauthFor(turn.threadId, turn.generation, name, server.url);
    if (!oauth) continue;
    mcpAuth[name] = { harnessUrl: `http://127.0.0.1:${turn.port}`, token: mint(name, server.url, oauth), expiresAt: oauth.tokenExpiry(name, server.url) };
  }
  if (Object.keys(mcpAuth).length) integrations.mcpAuth = mcpAuth;
}

/** Renews the current turn's OAuth MCP bearer token while its capability stays active. */
export function createInternalMcpBearerRoutes(deps: InternalMcpBearerRouteDeps): RouteHandler {
  const { capability, readBody, requireActive, onToken } = deps;
  return async ({ res, path, method, json }) => {
    if (method !== "POST" || !isMcpBearerPath(path)) return PASS;

    const body = await readBody() as { refused?: unknown } | null | undefined;
    requireActive();
    const target = capability.mcpBearer;
    if (!target) return json(res, 403, { error: "unauthorized" });
    if (body?.refused === true) {
      const status = await target.oauth.tokenRefused(target.name, target.url);
      requireActive();
      if (status !== "refreshed") return json(res, 401, { status: "ended" });
    }
    const token = await target.oauth.accessToken(target.name, target.url);
    requireActive();
    if (!token) return json(res, 401, { status: "ended" });
    onToken?.({ botId: capability.botId, threadId: capability.threadId }, target.name, token);
    return json(res, 200, { token, expiresAt: target.oauth.tokenExpiry(target.name, target.url) });
  };
}
