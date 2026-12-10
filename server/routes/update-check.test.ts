import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createRestartHold, type RestartHold } from "../restart-hold.ts";
import type { ServerUpdater } from "../server-update.ts";
import type { UpdateCheck } from "../update-check.ts";
import { dispatchRoutes } from "./table.ts";
import type { CliUpdateRow } from "../../shared/cli-update.ts";
import type { CliUpdates } from "../cli-updates.ts";
import { createUpdateCheckRoutes, updateRouteDeps, type EngineUpdatesDeps } from "./update-check.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(check: (options?: { fresh?: boolean }) => Promise<UpdateCheck>, updater?: ServerUpdater, auth: RequestAuth = { kind: "loopback", scopes: ["admin"] }, engines?: EngineUpdatesDeps, hold?: RestartHold, clis?: CliUpdates): Promise<string> {
  const routes = [createUpdateCheckRoutes({ check, ...(updater ? { server: updater, actor: () => ({ kind: "loopback" as const }) } : {}), ...(engines ? { engines } : {}), ...(hold ? { hold } : {}), ...(clis ? { clis } : {}) })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth, json, readBody,
    });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("update check route", () => {
  it("is open to chat-only sessions: it only reads a version", () => {
    expect(requiredScope("GET", "/api/updates/check")).toBe("client");
  });

  it("answers with the check, and leaves other requests to the next handler", async () => {
    const result: UpdateCheck = { current: "0.1.92", install: "docker", latest: "0.1.93", available: true };
    const base = await serve(async () => result);
    const response = await fetch(`${base}/api/updates/check`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect((await fetch(`${base}/api/updates/check`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/api/updates`)).status).toBe(404);
  });

  it("asks for a fresh lookup only when the request says fresh=1", async () => {
    const asked: Array<{ fresh?: boolean } | undefined> = [];
    const base = await serve(async (options?: { fresh?: boolean }) => {
      asked.push(options);
      return { current: "0.1.177", install: "docker", available: false };
    });
    await fetch(`${base}/api/updates/check`);
    await fetch(`${base}/api/updates/check?fresh=1`);
    expect(asked).toEqual([{ fresh: false }, { fresh: true }]);
  });

  it("reports a failed lookup as a 502 with the reason", async () => {
    const base = await serve(async () => { throw new Error("GitHub answered 403"); });
    const response = await fetch(`${base}/api/updates/check`);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Could not check for updates: GitHub answered 403" });
  });

  it("hands the Update server button only an admin's session; loopback and other methods are refused", async () => {
    const asked: string[] = [];
    const server: ServerUpdater = {
      status: async () => { asked.push("status"); return { mode: "button", current: "0.1.150", available: true, activeTurns: 0 }; },
      request: async () => { asked.push("request"); return { status: 202, body: { ok: true } }; },
    };
    const check = async (): Promise<UpdateCheck> => ({ current: "0.1.150", install: "docker", available: true });
    const admin = { kind: "session", session: {}, via: "cookie", scopes: ["admin", "client"] } as unknown as RequestAuth;
    const base = await serve(check, server, admin);
    expect((await fetch(`${base}/api/updates/server`)).status).toBe(200);
    expect((await fetch(`${base}/api/updates/server`, { method: "POST", body: '{"version":"0.0.1","image":"evil"}' })).status).toBe(202);
    expect((await fetch(`${base}/api/updates/server`, { method: "DELETE" })).status).toBe(404);
    expect(asked).toEqual(["status", "request"]);
    const loopback = await serve(check, server);
    const refused = await fetch(`${loopback}/api/updates/server`, { method: "POST" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "admin_only" });
    expect(asked).toEqual(["status", "request"]);
  });

  it("answers and presses Update all's engines for an admin or this desktop app, never a guest or a local service", async () => {
    let pressed = 0;
    const engines: EngineUpdatesDeps = { rows: async () => [], running: () => false, update: () => { pressed += 1; }, activeTurns: () => 0, desktopManaged: true };
    const check = async (): Promise<UpdateCheck> => ({ current: "0.1.150", install: "docker", available: false });
    const guest = { kind: "session", session: {}, via: "cookie", scopes: ["client"] } as unknown as RequestAuth;
    const admin = { kind: "session", session: {}, via: "cookie", scopes: ["admin", "client"] } as unknown as RequestAuth;
    for (const auth of [guest, { kind: "loopback", scopes: ["client"], trust: "service" } as RequestAuth]) {
      const base = await serve(check, undefined, auth, engines);
      for (const method of ["GET", "POST"]) {
        const refused = await fetch(`${base}/api/updates/engines`, { method });
        expect(refused.status, `${auth.kind} ${method}`).toBe(403);
        expect(await refused.json()).toMatchObject({ code: "admin_only" });
      }
    }
    expect(pressed).toBe(0);
    for (const auth of [admin, { kind: "loopback", scopes: ["admin"] } as RequestAuth]) {
      const base = await serve(check, undefined, auth, engines);
      expect((await fetch(`${base}/api/updates/engines`)).status).toBe(200);
      expect((await fetch(`${base}/api/updates/engines`, { method: "POST" })).status).toBe(202);
    }
    expect(pressed).toBe(2);
  });

  it("takes the restart hold only while nothing runs, renews and lets it go, for an admin or this desktop app only", async () => {
    let busy = 1;
    const hold = createRestartHold({ busy: () => busy, log: () => {} });
    const engines: EngineUpdatesDeps = { rows: async () => [], running: () => false, update: () => {}, activeTurns: () => busy, desktopManaged: true };
    const check = async (): Promise<UpdateCheck> => ({ current: "0.1.195", install: "desktop", available: true, latest: "0.1.196" });
    const send = (base: string, method: string, by: unknown = "update-all") => fetch(`${base}/api/updates/hold`, { method, body: JSON.stringify({ by }) });
    const guest = { kind: "session", session: {}, via: "cookie", scopes: ["client"] } as unknown as RequestAuth;
    for (const auth of [guest, { kind: "loopback", scopes: ["client"], trust: "service" } as RequestAuth]) {
      const refused = await send(await serve(check, undefined, auth, engines, hold), "POST");
      expect(refused.status).toBe(403);
    }
    const base = await serve(check, undefined, { kind: "loopback", scopes: ["admin"] }, engines, hold);
    expect((await send(base, "POST", "anyone")).status).toBe(400);
    const whileBusy = await send(base, "POST");
    expect(whileBusy.status).toBe(409);
    expect(await whileBusy.json()).toEqual({ held: false, busy: 1 });
    busy = 0;
    const taken = await send(base, "POST");
    expect(taken.status).toBe(200);
    expect(await taken.json()).toMatchObject({ held: true });
    expect(hold.refusal()).not.toBeNull();
    const other = await send(base, "POST", "quiet-install");
    expect(await other.json()).toEqual({ held: false, heldBy: "update-all" });
    expect((await send(base, "POST")).status).toBe(200);
    expect(await (await send(base, "DELETE")).json()).toEqual({ held: false });
    expect(hold.refusal()).toBeNull();
  });

  it("lists and starts AI app updates for an admin or this desktop app only, never a guest, a local service or a server's loopback", async () => {
    const row: CliUpdateRow = { key: "claudeAgent-abc", driverKind: "claudeAgent", name: "Claude Code", instanceIds: ["claude"], current: "2.1.290", latest: "2.1.300", state: "available", command: "claude update" };
    const started: string[] = [];
    const asked: boolean[] = [];
    const clis: CliUpdates = {
      rows: async (options) => { asked.push(options?.fresh === true); return [row]; },
      start: async (key) => { started.push(key); return key === row.key ? { ...row, state: "updating" } : key === "geminiAgent-bun" ? "manual" : null; },
      settled: async () => {},
    };
    const check = async (): Promise<UpdateCheck> => ({ current: "0.1.198", install: "desktop", available: false });
    const engines = (desktopManaged: boolean): EngineUpdatesDeps => ({ rows: async () => [], running: () => false, update: () => {}, activeTurns: () => 0, desktopManaged });
    const guest = { kind: "session", session: {}, via: "cookie", scopes: ["client"] } as unknown as RequestAuth;
    const admin = { kind: "session", session: {}, via: "cookie", scopes: ["admin", "client"] } as unknown as RequestAuth;
    const refusedBy: Array<[RequestAuth, boolean]> = [[guest, true], [{ kind: "loopback", scopes: ["client"], trust: "service" } as RequestAuth, true], [{ kind: "loopback", scopes: ["admin"] }, false]];
    for (const [auth, desktop] of refusedBy) {
      const base = await serve(check, undefined, auth, engines(desktop), undefined, clis);
      const list = await fetch(`${base}/api/updates/clis`);
      expect(list.status, `${auth.kind} GET`).toBe(403);
      expect(await list.json()).toMatchObject({ code: "admin_only" });
      expect((await fetch(`${base}/api/updates/clis/${row.key}`, { method: "POST" })).status, `${auth.kind} POST`).toBe(403);
    }
    expect(started).toEqual([]);
    for (const [auth, desktop] of [[admin, false], [{ kind: "loopback", scopes: ["admin"] }, true]] as Array<[RequestAuth, boolean]>) {
      const base = await serve(check, undefined, auth, engines(desktop), undefined, clis);
      expect(await (await fetch(`${base}/api/updates/clis?fresh=1`)).json()).toEqual({ clis: [row] });
      const press = await fetch(`${base}/api/updates/clis/${row.key}`, { method: "POST" });
      expect(press.status).toBe(202);
      expect(await press.json()).toEqual({ cli: { ...row, state: "updating" } });
      expect((await fetch(`${base}/api/updates/clis/geminiAgent-bun`, { method: "POST" })).status).toBe(409);
      expect((await fetch(`${base}/api/updates/clis/nothing-here`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${base}/api/updates/clis`, { method: "POST" })).status).toBe(404);
    }
    expect(asked).toEqual([true, true]);
    expect(requiredScope("GET", "/api/updates/clis")).toBe("admin");
    expect(requiredScope("POST", "/api/updates/clis/claudeAgent-abc")).toBe("admin");
  });

  it("offers no AI app updates on a Cloud or hosted workspace", () => {
    const clis: CliUpdates = { rows: async () => [], start: async () => null, settled: async () => {} };
    const where = { desktopManaged: false, dataDir: "/tmp/omb-none", activeTurns: () => 0, actor: () => ({ kind: "loopback" as const }), clis };
    expect(updateRouteDeps({ ...where, managed: true }).clis).toBeUndefined();
    expect(updateRouteDeps({ ...where, managed: false }).clis).toBe(clis);
  });
});
