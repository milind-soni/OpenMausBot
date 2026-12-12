import type { IncomingMessage } from "node:http";

import { mcpAllowsPrivateClientMetadataOrigin } from "./mcp-public-url.ts";
import { requestOrigin } from "./request-auth.ts";

export const MCP_OAUTH_CALLBACK_PATH = "/mcp-oauth/callback";
export const MCP_OAUTH_CLIENT_METADATA_PATH = "/mcp-oauth/client-metadata.json";

/** WHATWG URL.origin strips the default :443 port from https origins; accept an explicit :443 and normalize to url.origin. */
export function httpsOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const bare = value.replace(/\/+$/, "").toLowerCase();
    return bare === url.origin || (!url.port && bare === `${url.origin}:443`) ? url.origin : null;
  } catch {
    return null;
  }
}

export function mcpClientMetadataUrl(origin: string | null | undefined): string | null {
  const https = httpsOrigin(origin);
  return https ? `${https}${MCP_OAUTH_CLIENT_METADATA_PATH}` : null;
}

export interface McpClientMetadataDocument {
  client_id: string;
  client_name: string;
  token_endpoint_auth_method: string;
  response_types: string[];
  grant_types: string[];
  redirect_uris: string[];
}

/** RFC 8252 §7.3: loopback redirect URIs omit the port because the listener chooses one per sign-in. */
export function mcpClientMetadataDocument(origin: string): McpClientMetadataDocument {
  const https = httpsOrigin(origin);
  if (!https) throw new Error("A client ID metadata document needs an https address.");
  return {
    client_id: `${https}${MCP_OAUTH_CLIENT_METADATA_PATH}`,
    client_name: "OpenMausBot",
    token_endpoint_auth_method: "none",
    response_types: ["code"],
    grant_types: ["authorization_code", "refresh_token"],
    redirect_uris: [`${https}${MCP_OAUTH_CALLBACK_PATH}`, `http://127.0.0.1${MCP_OAUTH_CALLBACK_PATH}`, `http://[::1]${MCP_OAUTH_CALLBACK_PATH}`],
  };
}

export function mcpClientMetadataAnswer(req: IncomingMessage): { status: number; text: string; type: string } {
  const origin = requestOrigin(req);
  if (req.method !== "GET" || !origin || !mcpClientMetadataUrl(origin)) {
    return { status: 404, text: "This address does not publish a client ID metadata document.", type: "text/plain; charset=utf-8" };
  }
  return { status: 200, text: JSON.stringify(mcpClientMetadataDocument(origin)), type: "application/json; charset=utf-8" };
}

/** Security: a browser's proven origin wins only when it matches a configured origin (or none is configured); never trust an unverified Host header. */
export function mcpCallbackOrigin(browserOrigin: string | null, configured: ReadonlyArray<string | null | undefined>): string | null {
  const known = configured.map(httpsOrigin).filter((origin): origin is string => origin !== null);
  const proven = httpsOrigin(browserOrigin);
  if (proven && (known.length === 0 || known.includes(proven))) return proven;
  return known[0] ?? null;
}

export function mcpClientMetadataOrigins(sources: {
  publicOrigins: ReadonlyArray<string | null | undefined>;
  privateOrigin?: string | null | undefined;
  allowPrivate?: boolean;
}): Array<string | null | undefined> {
  return [...sources.publicOrigins, ...(sources.allowPrivate ? [sources.privateOrigin] : [])];
}

export function mcpClientMetadataCallbacks(sources: {
  cfg: () => { mcp?: { allowPrivateClientMetadataOrigin?: boolean } };
  publicOrigins: () => ReadonlyArray<string | null | undefined>;
  privateOrigin: () => string | null | undefined;
}): {
  clientMetadataOrigins: () => Array<string | null | undefined>;
  allowPrivateClientMetadataOrigin: () => boolean;
} {
  const allowPrivateClientMetadataOrigin = () => mcpAllowsPrivateClientMetadataOrigin(sources.cfg());
  return {
    allowPrivateClientMetadataOrigin,
    clientMetadataOrigins: () => mcpClientMetadataOrigins({
      publicOrigins: sources.publicOrigins(),
      privateOrigin: sources.privateOrigin(),
      allowPrivate: allowPrivateClientMetadataOrigin(),
    }),
  };
}

export async function mcpOAuthPublicAnswer(
  req: IncomingMessage,
  path: string,
  method: string | undefined,
  search: string,
  callback: (host: string | undefined, search: string) => Promise<{ status: number; text: string }>,
): Promise<{ status: number; text: string; type: string } | null> {
  if (path === MCP_OAUTH_CLIENT_METADATA_PATH) return mcpClientMetadataAnswer(req);
  if (path !== MCP_OAUTH_CALLBACK_PATH) return null;
  if (method !== "GET") {
    return { status: 400, text: "Invalid sign-in callback. Return to OpenMausBot and try again.", type: "text/plain; charset=utf-8" };
  }
  return { ...(await callback(req.headers.host, search)), type: "text/plain; charset=utf-8" };
}
