import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { McpOAuthManager } from "./mcp-oauth.ts";

const MCP_URL = "https://mcp.example.com/mcp";
const TENANT = "https://login.microsoftonline.com/0b5c1d2e-0000-4000-8000-000000000001";
const ISSUER = `${TENANT}/v2.0`;
const TOKEN = `${TENANT}/oauth2/v2.0/token`;
const REDIRECT = "https://maus.example/mcp-oauth/callback";

let dir: string;
let tokenForms: URLSearchParams[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mcp-oauth-entra-"));
  tokenForms = [];
  // Entra ID as it answers: its openid-configuration lists no code_challenge_methods_supported.
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === MCP_URL) return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/prm"' } });
    if (url === "https://mcp.example.com/prm") return Response.json({ resource: MCP_URL, authorization_servers: [ISSUER], scopes_supported: ["api://corp-mcp/access_as_user"] });
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({ issuer: ISSUER, authorization_endpoint: `${TENANT}/oauth2/v2.0/authorize`, token_endpoint: TOKEN });
    }
    if (url === TOKEN) {
      tokenForms.push(new URLSearchParams(String(init?.body)));
      return Response.json({ access_token: `access-${tokenForms.length}`, refresh_token: `refresh-${tokenForms.length}`, token_type: "Bearer", expires_in: 1 });
    }
    return new Response("not found", { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

it("signs in to a server on Microsoft Entra ID without the resource parameter it refuses", async () => {
  const manager = new McpOAuthManager({
    file: join(dir, "mcp-oauth.json"),
    clients: () => ({ clientId: "entra-app", scopes: ["api://corp-mcp/access_as_user", "offline_access"], redirectUri: REDIRECT }),
  });
  try {
    const started = await manager.start("corp", MCP_URL);
    const link = new URL(started.authorizationUrl!);
    expect(link.searchParams.get("code_challenge_method")).toBe("S256");
    expect(link.searchParams.has("resource")).toBe(false);

    const done = await manager.completeCallback("corp", started.flowId, `${REDIRECT}?code=one-time&state=${link.searchParams.get("state")}`);
    expect(done.phase).toBe("succeeded");
    expect(await manager.accessToken("corp", MCP_URL)).toBe("access-2");

    expect(tokenForms.map((form) => form.get("grant_type"))).toEqual(["authorization_code", "refresh_token"]);
    for (const form of tokenForms) expect(form.has("resource")).toBe(false);
  } finally {
    manager.dispose();
  }
});
