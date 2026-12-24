import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { PhonePush } from "../phone-push.ts";
import type { RequestAuth } from "../request-auth.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPhonePresenceRoutes, createPhonePushRoutes } from "./phone-push.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  await Promise.all(dirs.splice(0).map(removeTempDir));
});

const APNS = "ab".repeat(32);
const session = (id: string, cookieOnly = false): RequestAuth => ({
  kind: "session", via: "bearer", scopes: ["client"],
  session: { id, cookieOnly } as unknown as Extract<RequestAuth, { kind: "session" }>["session"],
});
const companion = (device: string): RequestAuth => ({ kind: "loopback", scopes: ["admin", "client"], companionDevice: device });
const desktop: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

async function setup(options: { enabled?: boolean; live?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "phone-push-routes-"));
  dirs.push(dir);
  const push = new PhonePush({
    dataDir: dir,
    access: () => null,
    enabled: () => options.enabled ?? true,
    live: () => false,
    room: () => undefined,
    log: () => {},
  });
  let auth: RequestAuth = session("s1");
  const presence: Array<[string, boolean]> = [];
  const routes = [
    createPhonePushRoutes({ push, live: () => options.live ?? true }),
    createPhonePresenceRoutes({ live: () => options.live ?? true, away: (key, away) => presence.push([key, away]) }),
  ];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "elsewhere" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, contentType = "application/json") => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": contentType },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { push, call, presence, as: (next: RequestAuth) => { auth = next; } };
}

describe("/api/push/device", () => {
  it("registers, reads back and removes the calling phone's own registration, never echoing the token", async () => {
    const { call, push } = await setup();
    const put = await call("PUT", "/api/push/device", { platform: "apns", token: APNS, pairing: "pair-tag-0001" });
    expect(put).toEqual({ status: 200, body: { push: "no-account", relay: "off", device: expect.objectContaining({ platform: "apns", pairing: "pair-tag-0001" }) } });
    expect(JSON.stringify(put.body)).not.toContain(APNS);
    expect((await call("GET", "/api/push/device")).body).toMatchObject({ push: "no-account", device: { platform: "apns" } });
    expect(push.answer("session:s1").device).not.toBeNull();
    expect(await call("DELETE", "/api/push/device")).toEqual({ status: 200, body: { push: "no-account", device: null } });
  });

  it("keys a companion phone by the device the sidecar vouched for, and refuses anything that is not a phone", async () => {
    const { call, as, push } = await setup();
    as(companion("device-7"));
    expect((await call("PUT", "/api/push/device", { platform: "apns", token: APNS })).status).toBe(200);
    expect(push.answer("companion:device-7").device).not.toBeNull();
    for (const who of [desktop, session("browser", true)]) {
      as(who);
      expect(await call("PUT", "/api/push/device", { platform: "apns", token: APNS })).toEqual({ status: 403, body: { error: expect.stringContaining("Only a paired phone") } });
    }
  });

  it("takes the largest registration a phone may send: the longest FCM token with a full channel list and a full mute list", async () => {
    const { call } = await setup();
    const ids = (from: number) => Array.from({ length: 200 }, (_, index) => `00000000-0000-4000-8000-${String(from + index).padStart(12, "0")}`);
    const put = await call("PUT", "/api/push/device", { platform: "fcm", token: `a:${"x".repeat(4094)}`, pairing: "pair-tag-0001", kinds: ["approval", "question", "sign-in", "done"], botChannels: ids(0), mutedBots: ids(200) });
    expect(put.status).toBe(200);
    expect((put.body.device as { mutedBots: string[] }).mutedBots).toEqual(ids(200));
  });

  it("answers off and keeps nothing while phone push is switched off", async () => {
    const { call, push } = await setup({ enabled: false });
    expect(await call("PUT", "/api/push/device", { platform: "apns", token: APNS })).toEqual({ status: 200, body: { push: "off", relay: "off", device: null } });
    expect(push.answer("session:s1").device).toBeNull();
  });

  it("refuses an expired session, a body that is not JSON or not a registration, and other methods", async () => {
    expect((await (await setup({ live: false })).call("GET", "/api/push/device")).status).toBe(401);
    const { call } = await setup();
    expect((await call("PUT", "/api/push/device", "token=abc", "text/plain")).status).toBe(415);
    expect((await call("PUT", "/api/push/device", { platform: "apns", token: "nope" })).status).toBe(400);
    expect((await call("POST", "/api/push/device", { platform: "apns", token: APNS })).status).toBe(405);
    expect((await call("GET", "/api/push/devices")).body).toEqual({ from: "elsewhere" });
  });
});

describe("/api/push/presence", () => {
  it("marks the calling phone's own streams away or back, keyed by what authenticated it", async () => {
    const { call, as, presence } = await setup();
    expect(await call("PUT", "/api/push/presence", { away: true })).toEqual({ status: 200, body: { away: true } });
    as(companion("device-7"));
    expect(await call("PUT", "/api/push/presence", { away: false })).toEqual({ status: 200, body: { away: false } });
    expect(presence).toEqual([["session:s1", true], ["companion:device-7", false]]);
  });

  it("refuses an expired session, anything that is not a phone, a body that is not JSON or not a presence, and other methods", async () => {
    const expired = await setup({ live: false });
    expect((await expired.call("PUT", "/api/push/presence", { away: true })).status).toBe(401);
    const { call, as, presence } = await setup();
    for (const who of [desktop, session("browser", true)]) {
      as(who);
      expect(await call("PUT", "/api/push/presence", { away: true })).toEqual({ status: 403, body: { error: expect.stringContaining("Only a paired phone") } });
    }
    as(session("s1"));
    expect((await call("PUT", "/api/push/presence", "away=1", "text/plain")).status).toBe(415);
    for (const body of [{}, { away: "yes" }, { away: true, until: 5 }]) expect((await call("PUT", "/api/push/presence", body)).status).toBe(400);
    expect((await call("GET", "/api/push/presence")).status).toBe(405);
    expect([...presence, ...expired.presence]).toEqual([]);
  });
});
