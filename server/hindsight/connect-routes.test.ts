import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteContext } from "../routes/table.ts";
import { HindsightConnect } from "./connect.ts";
import { createHindsightConnectRoutes } from "./connect-routes.ts";

const KEY = "hsk_test_0123456789abcdefghij";

function ask(route: ReturnType<typeof createHindsightConnectRoutes>, method: string, path: string, auth: Partial<RequestAuth> = { kind: "loopback" }) {
  const sent: { status?: number; body?: any } = {};
  const ctx = {
    req: { headers: {} } as IncomingMessage,
    res: {} as ServerResponse,
    url: new URL(path, "http://127.0.0.1"),
    path,
    method,
    auth: auth as RequestAuth,
    json: (_res: ServerResponse, status: number, body: unknown) => { sent.status = status; sent.body = body; },
    readBody: async () => "",
  } as unknown as RouteContext;
  return route(ctx).then((out) => ({ out, ...sent }));
}

function setup(offered = true) {
  const connect = new HindsightConnect({ check: async () => ({ ok: true }), hostname: () => "mymac" });
  return { connect, route: createHindsightConnectRoutes({ connect, offered }) };
}

describe("Connect with Hindsight routes", () => {
  it("leaves every other path alone", async () => {
    const { route } = setup();
    expect((await ask(route, "GET", "/api/config")).out).toBe(PASS);
    expect((await ask(route, "GET", "/api/hindsightx")).out).toBe(PASS);
  });

  it("starts, reports, hands over the key once, and cancels", async () => {
    const { connect, route } = setup();
    const start = await ask(route, "POST", "/api/hindsight/connect/start");
    expect(start.status).toBe(200);
    const page = new URL(start.body.url);
    expect(page.searchParams.get("source")).toBe("mausbot");
    expect((await ask(route, "GET", "/api/hindsight/connect/status")).body).toEqual({ state: "waiting" });
    expect((await ask(route, "POST", "/api/hindsight/connect/claim")).status).toBe(409);

    const reply = await fetch(`http://127.0.0.1:${page.searchParams.get("port")}/callback?state=${page.searchParams.get("state")}&key=${KEY}`);
    expect(reply.status).toBe(200);
    expect((await ask(route, "GET", "/api/hindsight/connect/status")).body).toEqual({ state: "ready" });
    expect((await ask(route, "POST", "/api/hindsight/connect/claim")).body).toEqual({ key: KEY });
    expect((await ask(route, "POST", "/api/hindsight/connect/claim")).status).toBe(409);

    await ask(route, "POST", "/api/hindsight/connect/start");
    expect((await ask(route, "POST", "/api/hindsight/connect/cancel")).body).toEqual({ ok: true });
    expect(connect.status()).toEqual({ state: "idle" });
  });

  it("never hands a key to anyone but this computer's own owner", async () => {
    const { connect, route } = setup();
    for (const auth of [{ kind: "session" }, { kind: "token" }, { kind: "loopback", trust: "service" }] as Partial<RequestAuth>[]) {
      const answer = await ask(route, "POST", "/api/hindsight/connect/start", auth);
      expect(answer.status, JSON.stringify(auth)).toBe(403);
    }
    expect(connect.status()).toEqual({ state: "idle" });
  });

  it("refuses everything where it is not offered", async () => {
    const { route } = setup(false);
    expect((await ask(route, "POST", "/api/hindsight/connect/start")).status).toBe(403);
    expect((await ask(route, "GET", "/api/hindsight/connect/status")).status).toBe(403);
  });

  it("answers an unknown route under it with 404", async () => {
    const { route } = setup();
    expect((await ask(route, "GET", "/api/hindsight/connect/other")).status).toBe(404);
  });
});
