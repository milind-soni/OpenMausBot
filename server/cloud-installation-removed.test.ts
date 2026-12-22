import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { cloudRequestSignature } from "./cloud-home.ts";
import { CLOUD_INSTALLATION_REMOVED_PATH, createCloudSignedRoutes } from "./routes/cloud-signed.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const secret = "S".repeat(43);
const MBX = "mbx_" + "R".repeat(22);
const homes: string[] = [];
afterEach(async () => { for (const home of homes.splice(0)) await removeTempDir(home); });

function setup(team: { id: string; name: string } | null = null) {
  const home = mkdtempSync(join(tmpdir(), "omb-installation-removed-")); homes.push(home);
  let clock = Date.now();
  const now = () => clock;
  const sessions = new SessionRegistry({ file: join(home, "sessions.json"), now });
  const handle = createCloudSignedRoutes({ secret, sessions, health: { report: () => ({}) } as never, now, ...(team ? { team: team as never } : {}) });
  let counter = 0;
  const sign = (body: string, key = secret, method = "POST") => {
    const timestamp = String(Math.floor(now() / 1000)), nonce = `nonce-${String(++counter).padStart(12, "0")}`;
    return { "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce, "x-omb-cloud-signature": `v1=${cloudRequestSignature(key, timestamp, nonce, method, CLOUD_INSTALLATION_REMOVED_PATH, body)}`, "content-type": "application/json" };
  };
  const send = async (headers: Record<string, string>, body: string, method = "POST") => {
    const req = Object.assign(new PassThrough(), { method, url: CLOUD_INSTALLATION_REMOVED_PATH, headers, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
    let status = 0, text = "";
    const res = { setHeader() {}, writeHead(code: number) { status = code; }, end(data: string) { text = data; } } as unknown as ServerResponse;
    const url = new URL(CLOUD_INSTALLATION_REMOVED_PATH, "http://localhost");
    const answered = handle({ req, res, url, path: url.pathname, method });
    (req as unknown as PassThrough).end(body);
    expect(await answered).toBe(true);
    return { status, body: JSON.parse(text) };
  };
  const pair = (installation: string, renewal = false, email?: string) => {
    try {
      const opened = sessions.openPairing({ label: "MausBot (Chrome)", installation, ...(renewal ? { renewal: true as const } : {}), ...(email ? { member: { email, role: "member" as const } } : {}) });
      return sessions.exchange({ code: opened.credential, label: "MausBot (Chrome)", installation, source: "203.0.113.1" });
    } catch (error) {
      return { ok: false as const, status: (error as { status?: number }).status, code: (error as { code?: string }).code };
    }
  };
  return { sessions, sign, send, pair, pass: (ms: number) => { clock += ms; } };
}

describe("the account's signed word that a copy of MausBot was removed", () => {
  it("ends every session of that installation on a My Cloud, and refuses its codes until a fresh sign-in", async () => {
    const { sessions, sign, send, pair } = setup();
    const first = pair(MBX), second = pair(MBX), other = pair("mbx_" + "O".repeat(22));
    if (!first.ok || !second.ok || !other.ok) throw new Error("pairing failed");
    const body = JSON.stringify({ installation: MBX, account: { email: "owner@example.com" } });
    expect(await send(sign(body), body)).toEqual({ status: 200, body: { ok: true, ended: 2 } });
    expect(sessions.sessionEnd(first.token)).toBe("installation_removed");
    expect(sessions.sessionEnd(second.token)).toBe("installation_removed");
    expect(sessions.authenticate(other.token)).not.toBeNull();
    expect(pair(MBX, true)).toMatchObject({ ok: false, status: 403, code: "installation_removed" });
    expect(await send(sign(body), body), "delivered twice after a wake: still fine").toEqual({ status: 200, body: { ok: true, ended: 0 } });
  });

  it("on a Team Cloud ends only the signed account's sessions of the copy, and blocks only that member's renewals", async () => {
    const { sessions, sign, send, pair } = setup({ id: "team_1", name: "Team" });
    const adas = pair(MBX, false, "ada@example.com"), bos = pair(MBX, false, "bo@example.com");
    if (!adas.ok || !bos.ok) throw new Error("pairing failed");
    const body = JSON.stringify({ installation: MBX, account: { email: "Ada@Example.com" } });
    expect(await send(sign(body), body)).toEqual({ status: 200, body: { ok: true, ended: 1 } });
    expect(sessions.sessionEnd(adas.token)).toBe("installation_removed");
    expect(sessions.authenticate(bos.token), "a teammate who knows the ID ends nobody else's sessions").not.toBeNull();
    expect(pair(MBX, true, "ada@example.com")).toMatchObject({ ok: false, status: 403, code: "installation_removed" });
    expect(pair(MBX, true, "bo@example.com").ok).toBe(true);
  });

  it("refuses a removal that names no account", async () => {
    const { sessions, sign, send, pair } = setup({ id: "team_1", name: "Team" });
    const kept = pair(MBX, false, "ada@example.com");
    if (!kept.ok) throw new Error("pairing failed");
    for (const body of [JSON.stringify({ installation: MBX }), JSON.stringify({ installation: MBX, account: {} }), JSON.stringify({ installation: MBX, account: { email: "not an address" } })]) {
      expect(await send(sign(body), body), body).toEqual({ status: 400, body: { error: "invalid_account" } });
    }
    expect(sessions.authenticate(kept.token)).not.toBeNull();
  });

  it("refuses an unsigned, wrongly keyed or replayed request, a bad installation, and a wrong method", async () => {
    const { sessions, sign, send, pair } = setup();
    const kept = pair(MBX);
    if (!kept.ok) throw new Error("pairing failed");
    const body = JSON.stringify({ installation: MBX, account: { email: "owner@example.com" } });
    expect((await send(sign(body, "K".repeat(43)), body)).status).toBe(401);
    expect((await send({ "content-type": "application/json" }, body)).status).toBe(401);
    const headers = sign(JSON.stringify({ installation: "mbx_" + "N".repeat(22), account: { email: "owner@example.com" } }));
    expect((await send(headers, body)).status, "the signature covers the body").toBe(401);
    expect(sessions.authenticate(kept.token)).not.toBeNull();
    const bad = JSON.stringify({ installation: "mbx_short", account: { email: "owner@example.com" } });
    expect(await send(sign(bad), bad)).toEqual({ status: 400, body: { error: "invalid_installation" } });
    const once = sign(body);
    expect((await send(once, body)).status).toBe(200);
    expect((await send(once, body)).body).toEqual({ error: "replayed_request" });
    expect((await send(sign("", secret, "GET"), "", "GET")).status).toBe(405);
  });
});
