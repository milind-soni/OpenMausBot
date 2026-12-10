import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";

import {
  httpsOrigin,
  MCP_OAUTH_CALLBACK_PATH,
  MCP_OAUTH_CLIENT_METADATA_PATH,
  mcpCallbackOrigin,
  mcpClientMetadataCallbacks,
  mcpClientMetadataDocument,
  mcpClientMetadataOrigins,
  mcpClientMetadataUrl,
  mcpOAuthPublicAnswer,
} from "./mcp-client-metadata.ts";

describe("httpsOrigin", () => {
  it("accepts canonical https origins and explicit :443 ports", () => {
    expect(httpsOrigin("https://omb.example")).toBe("https://omb.example");
    expect(httpsOrigin("https://omb.example/")).toBe("https://omb.example");
    expect(httpsOrigin("https://omb.example:443")).toBe("https://omb.example");
    expect(httpsOrigin("https://omb.example:443/")).toBe("https://omb.example");
    expect(httpsOrigin("HTTPS://OMB.EXAMPLE:443/")).toBe("https://omb.example");
    expect(httpsOrigin("https://[::1]:443")).toBe("https://[::1]");
    expect(httpsOrigin("https://omb.example:8443/")).toBe("https://omb.example:8443");
  });

  it("rejects non-https schemes, credentials, paths, queries, fragments, and malformed origins", () => {
    for (const invalid of [
      null,
      undefined,
      "",
      "not a url",
      "http://omb.example",
      "http://omb.example:443",
      "https://user:pw@omb.example:443",
      "https://user@omb.example:443",
      "https://@omb.example:443",
      "https://omb.example:443/path",
      "https://omb.example:443/foo/../",
      "https://omb.example:443?a=1",
      "https://omb.example:443#hash",
      "https://omb.example:",
      "https://omb.example:0443",
    ]) {
      expect(httpsOrigin(invalid), String(invalid)).toBeNull();
    }
  });
});

describe("mcpClientMetadataOrigins and mcpClientMetadataCallbacks", () => {
  it("includes the private origin only when allowPrivate is enabled", () => {
    const override = process.env.OMB_MCP_ALLOW_PRIVATE_CLIENT_METADATA_ORIGIN;
    delete process.env.OMB_MCP_ALLOW_PRIVATE_CLIENT_METADATA_ORIGIN;
    try {
      expect(mcpClientMetadataOrigins({ publicOrigins: ["https://pub.example"], privateOrigin: "https://box.ts.net", allowPrivate: false })).toEqual(["https://pub.example"]);
      expect(mcpClientMetadataOrigins({ publicOrigins: ["https://pub.example"], privateOrigin: "https://box.ts.net", allowPrivate: true })).toEqual(["https://pub.example", "https://box.ts.net"]);

      let allow = false;
      const callbacks = mcpClientMetadataCallbacks({
        cfg: () => ({ mcp: { allowPrivateClientMetadataOrigin: allow } }),
        publicOrigins: () => ["https://pub.example:443"],
        privateOrigin: () => "https://box.ts.net",
      });
      expect(callbacks.allowPrivateClientMetadataOrigin()).toBe(false);
      expect(callbacks.clientMetadataOrigins()).toEqual(["https://pub.example:443"]);
      allow = true;
      expect(callbacks.allowPrivateClientMetadataOrigin()).toBe(true);
      expect(callbacks.clientMetadataOrigins()).toEqual(["https://pub.example:443", "https://box.ts.net"]);
    } finally {
      if (override === undefined) delete process.env.OMB_MCP_ALLOW_PRIVATE_CLIENT_METADATA_ORIGIN;
      else process.env.OMB_MCP_ALLOW_PRIVATE_CLIENT_METADATA_ORIGIN = override;
    }
  });

  it("normalizes explicit :443 consistently across url, document, and callback origin", () => {
    expect(mcpClientMetadataUrl("https://omb.example:443")).toBe(`https://omb.example${MCP_OAUTH_CLIENT_METADATA_PATH}`);
    expect(mcpClientMetadataDocument("https://omb.example:443").client_id).toBe(`https://omb.example${MCP_OAUTH_CLIENT_METADATA_PATH}`);
    expect(mcpCallbackOrigin("https://omb.example:443", ["https://omb.example"])).toBe("https://omb.example");
  });
});

describe("mcpOAuthPublicAnswer", () => {
  it("dispatches metadata and callback routes and returns null for unrelated paths", async () => {
    const req = { method: "GET", headers: { host: "omb.example:443", "x-forwarded-proto": "https" } } as unknown as IncomingMessage;
    const meta = await mcpOAuthPublicAnswer(req, MCP_OAUTH_CLIENT_METADATA_PATH, "GET", "", async () => ({ status: 500, text: "unused" }));
    expect(meta).toEqual({ status: 200, text: JSON.stringify(mcpClientMetadataDocument("https://omb.example")), type: "application/json; charset=utf-8" });

    const cb = await mcpOAuthPublicAnswer(req, MCP_OAUTH_CALLBACK_PATH, "GET", "?code=1", async (host, search) => ({ status: 200, text: `${host}:${search}` }));
    expect(cb).toEqual({ status: 200, text: "omb.example:443:?code=1", type: "text/plain; charset=utf-8" });

    const badMethod = await mcpOAuthPublicAnswer(req, MCP_OAUTH_CALLBACK_PATH, "POST", "", async () => ({ status: 500, text: "unused" }));
    expect(badMethod?.status).toBe(400);

    expect(await mcpOAuthPublicAnswer(req, "/api/health", "GET", "", async () => ({ status: 200, text: "ok" }))).toBeNull();
  });
});
