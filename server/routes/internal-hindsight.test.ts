import { describe, expect, it, vi } from "vitest";

import type { HindsightToolResult, HindsightUse } from "../hindsight/hindsight.ts";
import type { RequestAuth } from "../request-auth.ts";
import { callRoute } from "./call-route.ts";
import { createInternalHindsightRoutes, type InternalHindsightRouteDeps } from "./internal-hindsight.ts";

const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const USE: HindsightUse = { key: "hsk_test_key", bank: "perBot", replacesMemory: false };
const ok = (text: string): HindsightToolResult => ({ ok: true, text });

function makeDeps(overrides: Partial<InternalHindsightRouteDeps> = {}): InternalHindsightRouteDeps {
  return {
    readBody: async () => ({ query: "launch venue", content: "a fact" }),
    use: () => USE,
    bot: { id: "iris", name: "Iris" },
    recall: vi.fn(async () => ok("recalled")),
    reflect: vi.fn(async () => ok("reflected")),
    retain: vi.fn(async () => ok("retained")),
    ...overrides,
  };
}

describe("/api/internal/hindsight/*", () => {
  it("passes on other paths, other methods and unknown operations", async () => {
    const route = createInternalHindsightRoutes(makeDeps());
    expect((await callRoute(route, { method: "GET", path: "/api/internal/hindsight/recall", auth })).status).toBe(404);
    expect((await callRoute(route, { method: "POST", path: "/api/internal/memory", auth })).status).toBe(404);
    expect((await callRoute(route, { method: "POST", path: "/api/internal/hindsight/bank", auth })).status).toBe(404);
  });

  it("runs each tool with the saved key and the request body", async () => {
    const deps = makeDeps();
    const route = createInternalHindsightRoutes(deps);
    expect(await callRoute(route, { method: "POST", path: "/api/internal/hindsight/recall", auth })).toEqual({ status: 200, body: { text: "recalled" } });
    expect(await callRoute(route, { method: "POST", path: "/api/internal/hindsight/reflect", auth })).toEqual({ status: 200, body: { text: "reflected" } });
    expect(await callRoute(route, { method: "POST", path: "/api/internal/hindsight/retain", auth })).toEqual({ status: 200, body: { text: "retained" } });
    expect(deps.recall).toHaveBeenCalledWith(USE, { query: "launch venue", content: "a fact" });
  });

  it("answers in a room as in any chat (the route has no room check), and refuses without calling Hindsight where the host gives no use (a Team Cloud, another person's thread, no key)", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      for (const op of ["recall", "reflect", "retain"]) {
        const res = await callRoute(createInternalHindsightRoutes({ readBody: async () => ({ query: "launch venue", content: "a fact" }), use: () => null, bot: { id: "iris", name: "Iris" } }), { method: "POST", path: `/api/internal/hindsight/${op}`, auth });
        expect(res.status, op).toBe(400);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a bot whose own memory switch is off, whatever the host gives", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const route = createInternalHindsightRoutes({ readBody: async () => ({ query: "launch venue" }), use: () => USE, bot: { id: "iris", name: "Iris", memoryEnabled: false } });
      expect((await callRoute(route, { method: "POST", path: "/api/internal/hindsight/recall", auth })).status).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hands a refusal from Hindsight to the bot as an error, and treats a non-object body as empty", async () => {
    const deps = makeDeps({ use: () => null, readBody: async () => [1], recall: vi.fn(async () => ({ ok: false as const, error: "Hindsight isn't available for this bot here" })) });
    const res = await callRoute(createInternalHindsightRoutes(deps), { method: "POST", path: "/api/internal/hindsight/recall", auth });
    expect(res).toEqual({ status: 400, body: { error: "Hindsight isn't available for this bot here" } });
    expect(deps.recall).toHaveBeenCalledWith(null, {});
  });

  it("calls Hindsight's HTTP API on the bank auto recall uses: the bot's own, or mausbot_shared in shared mode, also while replacing the built-in memory", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { urls.push(String(url)); return new Response(JSON.stringify({ results: [] }), { status: 200 }); }));
    try {
      for (const use of [USE, { ...USE, bank: "shared" as const, replacesMemory: true }]) {
        const route = createInternalHindsightRoutes({ readBody: async () => ({ query: "launch venue" }), use: () => use, bot: { id: "iris", name: "Iris" } });
        expect((await callRoute(route, { method: "POST", path: "/api/internal/hindsight/recall", auth })).status).toBe(200);
      }
    } finally { vi.unstubAllGlobals(); }
    expect(urls).toEqual(["https://api.hindsight.ai/v1/default/banks/mausbot-iris/memories/recall", "https://api.hindsight.ai/v1/default/banks/mausbot_shared/memories/recall"]);
  });
});
