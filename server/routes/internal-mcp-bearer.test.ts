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
    const onToken = vi.fn();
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
      readBody: async () => ({ refused: true }),
      requireActive: () => { if (!active) throw new Error("turn ended"); },
      onToken,
    });

    await expect(callRoute(route)).rejects.toThrow("turn ended");
    expect(onToken).not.toHaveBeenCalled();
  });

  it("returns rotated token and forwards it to the broker updater when active", async () => {
    const onToken = vi.fn();
    const expiresAt = Date.now() + 60_000;
    const route = createInternalMcpBearerRoutes({
      capability: {
        botId: "b1",
        threadId: "t1",
        mcpBearer: {
          name: "srv",
          url: "https://mcp.example.test",
          oauth: {
            tokenRefused: async () => "refreshed",
            accessToken: async () => "rotated-tok",
            tokenExpiry: () => expiresAt,
          },
        },
      },
      readBody: async () => ({ refused: true }),
      requireActive: () => {},
      onToken,
    });

    const out = await callRoute(route);
    expect(out.handled).toBe(true);
    expect(out.result).toEqual({ status: 200, body: { token: "rotated-tok", expiresAt } });
    expect(onToken).toHaveBeenCalledWith({ botId: "b1", threadId: "t1" }, "srv", "rotated-tok");
  });
});
