import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { json, readBody } from "../harness/http.ts";
import { createTtsRoutes } from "./tts.ts";

it("serves MiniMax MP3 and catalog through the existing HTTP voice routes", async () => {
  const originalFetch = globalThis.fetch;
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://api.minimaxi.com/")) return originalFetch(input, init);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-cn");
    seen.push(url);
    if (url.endsWith("/get_voice")) return Response.json({ base_resp: { status_code: 0 }, voice_cloning: [{ voice_id: "clone" }] });
    expect(JSON.parse(String(init?.body)).voice_setting.voice_id).toBe("clone");
    return Response.json({ base_resp: { status_code: 0 }, data: { audio: "494433" } });
  });
  const route = createTtsRoutes({ config: () => ({ tts: { provider: "minimax", minimaxRegion: "cn", minimaxCnKey: "fixture-cn" } }) });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    void route({ req, res, url, path: url.pathname, method: req.method ?? "GET", json, readBody, auth: { kind: "loopback", scopes: ["admin", "client"] } });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP fixture");
    const base = `http://127.0.0.1:${address.port}/api/tts`;
    const catalog = await fetch(base + "/voices");
    expect(await catalog.json()).toEqual({ voices: [{ id: "minimax:cn:clone", label: "clone" }] });
    const res = await fetch(base + "/speak", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "你好", voiceId: "minimax:cn:clone" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([73, 68, 51]);
    expect(seen).toHaveLength(2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllGlobals();
  }
});
