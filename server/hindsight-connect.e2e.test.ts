import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";

const GOOD = "hsk_connect_0123456789abcdefghij";
const BAD = "hsk_wrong_0123456789abcdefghijk";

it("Connect with Hindsight: the browser's callback is checked against Hindsight, the key is handed over once and then saved like a pasted one", async () => {
  const calls: Array<{ path: string; authorization?: string }> = [];
  const stub = createServer((req, res) => {
    calls.push({ path: req.url ?? "", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) });
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== `Bearer ${GOOD}`) return res.writeHead(401).end(JSON.stringify({ detail: "Invalid or expired API key" }));
    res.end(JSON.stringify({ banks: [] }));
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const fixture = await launchVerificationServer({ ...process.env, OMB_HINDSIGHT_API_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}` });
  const api = async (path: string, method = "GET", payload?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json" }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const begin = async () => {
    const { status, body } = await api("/api/hindsight/connect/start", "POST");
    expect(status).toBe(200);
    const page = new URL(body.url);
    return { page, callback: (params: Record<string, string>) => fetch(`http://127.0.0.1:${page.searchParams.get("port")}/callback?${new URLSearchParams(params)}`) };
  };
  try {
    expect((await api("/api/config")).body.hindsight.connect).toBe(true);

    const first = await begin();
    expect(`${first.page.origin}${first.page.pathname}`).toBe("https://ui.hindsight.ai/connect/desktop");
    expect(first.page.searchParams.get("source")).toBe("mausbot");
    expect(first.page.searchParams.get("host")).toBeTruthy();
    const state = first.page.searchParams.get("state")!;
    expect((await first.callback({ state: "wrong", key: GOOD })).status).toBe(400);
    expect((await api("/api/hindsight/connect/status")).body).toEqual({ state: "waiting" });
    expect(calls).toEqual([]);

    const rejected = await first.callback({ state, key: BAD });
    expect(rejected.status).toBe(400);
    expect(calls).toEqual([{ path: "/v1/default/banks", authorization: `Bearer ${BAD}` }]);
    expect((await api("/api/hindsight/connect/status")).body).toEqual({ state: "failed", reason: "rejected" });
    expect((await api("/api/hindsight/connect/claim", "POST")).status).toBe(409);

    const second = await begin();
    expect((await second.callback({ state: second.page.searchParams.get("state")!, key: GOOD })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ path: "/v1/default/banks", authorization: `Bearer ${GOOD}` });
    expect((await api("/api/hindsight/connect/status")).body).toEqual({ state: "ready" });
    const claimed = await api("/api/hindsight/connect/claim", "POST");
    expect(claimed.body).toEqual({ key: GOOD });
    expect((await api("/api/hindsight/connect/claim", "POST")).status).toBe(409);

    const saved = await api("/api/config", "PUT", { hindsight: { key: claimed.body.key } });
    expect(saved.status).toBe(200);
    expect(saved.body.hindsight).toMatchObject({ configured: true, last4: "ghij" });
    expect(JSON.stringify(saved.body)).not.toContain(GOOD);
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(GOOD);
  } finally {
    await fixture.close();
    await new Promise((resolve) => stub.close(resolve));
  }
}, 120_000);
