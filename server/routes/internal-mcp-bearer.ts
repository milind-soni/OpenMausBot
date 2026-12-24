import type { McpTokenRefusal } from "../mcp-oauth.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export const isMcpBearerPath = (path: string): boolean => path === "/api/internal/mcp-bearer";

export interface InternalMcpBearerRouteDeps {
  capability: {
    botId: string;
    threadId: string;
    mcpBearer?: {
      name: string;
      url: string;
      oauth: {
        accessToken(name: string, url: string): Promise<string | null>;
        tokenExpiry(name: string, url: string): number | null;
        tokenRefused(name: string, url: string): Promise<McpTokenRefusal>;
      };
    };
  };
  readBody(): Promise<unknown>;
  requireActive(): void;
  onToken?: (turn: { botId: string; threadId: string }, name: string, token: string) => void;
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
