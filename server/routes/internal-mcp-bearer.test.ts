import type { ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { createInternalMcpBearerRoutes } from "./internal-mcp-bearer.ts";

function callRoute(route: ReturnType<typeof createInternalMcpBearerRoutes>, path = "/api/internal/mcp-bearer", method = "POST") {
  let result: { status: number; body: unknown } | undefined;
  return route({
    req: {} as never,
    res: {} as ServerResponse,
    url: new URL(`http://127.0.0.1${path}`),
    path,
    method,
    auth: undefined as never,
    json: (_res, status, body) => { result = { status, body }; return true; },
    readBody: async () => ({}),
  }).then((handled) => ({ handled, result }));
}

describe("createInternalMcpBearerRoutes", () => {
  it("re-checks capability activity after async OAuth awaits before returning a rotated token", async () => {
    let active = true;
    const onToken = vi.fn(() => true);
    const route = createInternalMcpBearerRoutes({
      capability: {
        botId: "b1",
        threadId: "t1",
        mcpBearer: {
          name: "srv",
          url: "https://mcp.example.test",
          oauth: {
            tokenRefused: async () => { active = false; return "refreshed"; },
            accessToken: async () => "new-token",
            tokenExpiry: () => Date.now() + 60_000,
          },
        },
      },
      readBody: async () => ({ refused: true, token: "old-token" }),
      requireActive: () => { if (!active) throw new Error("turn ended"); },
      onToken,
    });

    await expect(callRoute(route)).rejects.toThrow("turn ended");
    expect(onToken).not.toHaveBeenCalled();
  });

  it("returns rotated token, forwards refusedToken, and uses atomic accessTokenAndExpiry for non-brokered mounts", async () => {
    const onToken = vi.fn(() => true);
    const tokenRefused = vi.fn(async () => "refreshed" as const);
    const expiresAt = Date.now() + 60_000;
    const route = createInternalMcpBearerRoutes({
      capability: {
        botId: "b1",
        threadId: "t1",
        mcpBearer: {
          name: "srv",
          url: "https://mcp.example.test",
          oauth: {
            tokenRefused,
            accessToken: async () => "unused",
            accessTokenAndExpiry: async () => ({ token: "rotated-tok", expiresAt }),
            tokenExpiry: () => expiresAt + 99_999,
          },
        },
      },
      readBody: async () => ({ refused: true, token: "old-tok" }),
      requireActive: () => {},
      onToken,
    });

    const out = await callRoute(route);
    expect(out.handled).toBe(true);
    expect(tokenRefused).toHaveBeenCalledWith("srv", "https://mcp.example.test", { refusedToken: "old-tok", keepUnrenewable: true });
    expect(out.result).toEqual({ status: 200, body: { token: "rotated-tok", expiresAt } });
    expect(onToken).toHaveBeenCalledWith({ botId: "b1", threadId: "t1" }, "srv", "rotated-tok");
  });

  it("never returns raw tokens for brokered mounts and stops issuance when disabled or grant revoked", async () => {
    const expiresAt = Date.now() + 60_000;
    const tokenRefused = vi.fn(async () => "refreshed" as const);
    const oauth = {
      tokenRefused,
      accessToken: async () => "secret-tok",
      accessTokenAndExpiry: async () => ({ token: "secret-tok", expiresAt }),
      tokenExpiry: () => expiresAt,
    };

    const live = createInternalMcpBearerRoutes({
      capability: { botId: "b1", threadId: "t1", mcpBearer: { name: "srv", url: "https://mcp.example.test", oauth, brokered: true } },
      readBody: async () => ({ refused: true, token: "spoofed" }),
      requireActive: () => {},
      isEnabled: () => true,
      onToken: () => true,
    });
    const ok = await callRoute(live);
    expect(tokenRefused).toHaveBeenCalledWith("srv", "https://mcp.example.test", { keepUnrenewable: true });
    expect(ok.result).toEqual({ status: 200, body: { refreshed: true, expiresAt } });

    const revoked = createInternalMcpBearerRoutes({
      capability: { botId: "b1", threadId: "t1", mcpBearer: { name: "srv", url: "https://mcp.example.test", oauth, brokered: true } },
      readBody: async () => ({}),
      requireActive: () => {},
      isEnabled: () => true,
      onToken: () => false,
    });
    expect((await callRoute(revoked)).result).toEqual({ status: 401, body: { status: "ended" } });

    const disabled = createInternalMcpBearerRoutes({
      capability: { botId: "b1", threadId: "t1", mcpBearer: { name: "srv", url: "https://mcp.example.test", oauth } },
      readBody: async () => ({}),
      requireActive: () => {},
      isEnabled: () => false,
      onToken: () => true,
    });
    expect((await callRoute(disabled)).result).toEqual({ status: 401, body: { status: "ended" } });
  });
});
