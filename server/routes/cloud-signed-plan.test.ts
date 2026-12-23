import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import { createCloudHealth } from "../cloud-health.ts";
import { cloudRequestSignature } from "../cloud-home.ts";
import { DATA_DIR } from "../config.ts";
import { SessionRegistry } from "../sessions.ts";
import { CLOUD_PLAN_PATH, createCloudSignedRoutes } from "./cloud-signed.ts";

const secret = "S".repeat(43);

function routes(withPlan = true, withLimits = true) {
  let counter = 0;
  const now = () => 1_800_000_000_000;
  const told: boolean[] = [], tiers: string[] = [], names: string[] = [], limits: unknown[] = [];
  const sessions = new SessionRegistry({ file: join(DATA_DIR, "sessions.json"), now });
  const health = createCloudHealth({
    store: { onChange: () => () => {}, botByThread: () => null, bots: [] }, bus: { subscribe: () => () => {} },
    engines: () => [], dataDir: DATA_DIR, eventsDir: DATA_DIR, version: "0.1.0", image: undefined, connectors: () => null,
    browser: () => ({ available: true, installing: false, interrupted: 0 }), now,
  });
  const handle = createCloudSignedRoutes({ secret, sessions, health, now, ...(withPlan ? { plan: (cancelled: boolean) => { told.push(cancelled); }, planTier: (tier: string) => { tiers.push(tier); }, cloudName: (name: string) => { names.push(name); } } : {}),
    ...(withLimits ? { planLimits: (said: unknown) => { if ((said as { fail?: unknown }).fail) throw new Error("disk full"); limits.push(said); return { turnCap: { mode: "report", max: 8, source: "admin", taken: true } }; } } : {}) });
  const sign = (body: string, key = secret, method = "POST") => {
    const timestamp = String(Math.floor(now() / 1000)), nonce = `nonce-${String(++counter).padStart(12, "0")}`;
    return { "content-type": "application/json", "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
      "x-omb-cloud-signature": `v1=${cloudRequestSignature(key, timestamp, nonce, method, CLOUD_PLAN_PATH, body)}` };
  };
  const send = async (method: string, headers: Record<string, string>, body: string) => {
    const req = Object.assign(new PassThrough(), { method, url: CLOUD_PLAN_PATH, headers, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
    let status = 0, text = "";
    const res = { setHeader() {}, writeHead(code: number) { status = code; }, end(data: string) { text = data; } } as unknown as ServerResponse;
    const url = new URL(CLOUD_PLAN_PATH, "http://localhost");
    const answered = handle({ req, res, url, path: url.pathname, method });
    (req as unknown as PassThrough).end(body);
    return { answered: await answered, status, body: text ? JSON.parse(text) : null };
  };
  return { sign, send, told, tiers, names, limits };
}

describe("POST /api/cloud/plan", () => {
  it("takes which plan this Cloud is on, alone or with the cancelled word, and leaves it alone when an older Admin says nothing of it", async () => {
    const { sign, send, told, tiers } = routes();
    const post = (value: unknown) => { const body = JSON.stringify(value); return send("POST", sign(body), body); };
    expect((await post({ v: 1, tier: "starter" })).status).toBe(200);
    expect(tiers).toEqual(["starter"]);
    expect(told).toEqual([]);
    expect((await post({ v: 1, cancelled: false })).status).toBe(200);
    expect(tiers).toEqual(["starter"]);
    expect(told).toEqual([false]);
    expect((await post({ v: 1, cancelled: true, tier: "pro" })).status).toBe(200);
    expect(tiers).toEqual(["starter", "pro"]);
    for (const bad of [{ v: 1 }, { v: 1, tier: "NOT A TIER" }, { v: 1, tier: 3 }, { v: 1, cancelled: false, tier: "../x" }, { v: 1, cancelled: "yes", tier: "pro" }]) {
      expect(await post(bad)).toMatchObject({ status: 400, body: { error: "invalid_plan" } });
    }
    expect(tiers).toEqual(["starter", "pro"]);
    expect(told).toEqual([false, true]);
    const forged = JSON.stringify({ v: 1, tier: "max" });
    expect((await send("POST", sign(forged, "F".repeat(43)), forged)).status).toBe(401);
    expect(tiers).toEqual(["starter", "pro"]);
  });

  it("takes what the account calls this Cloud, alone or beside the plan, and never refuses the plan over it", async () => {
    const { sign, send, tiers, names } = routes();
    const post = (value: unknown) => { const body = JSON.stringify(value); return send("POST", sign(body), body); };
    expect(await post({ v: 1, name: "Studio" })).toMatchObject({ status: 200, body: { ok: true } });
    expect((await post({ v: 1, tier: "pro", name: "Lab" })).status).toBe(200);
    expect((await post({ v: 1, tier: "pro", name: 7 })).status).toBe(200);
    expect(names).toEqual(["Studio", "Lab"]);
    expect(tiers).toEqual(["pro", "pro"]);
    expect(await post({ v: 1, name: 7 })).toMatchObject({ status: 400, body: { error: "invalid_plan" } });
    const forged = JSON.stringify({ v: 1, name: "Other" });
    expect((await send("POST", sign(forged, "F".repeat(43)), forged)).status).toBe(401);
    expect(names).toEqual(["Studio", "Lab"]);
  });

  it("takes the Admin's signed word that the plan was cancelled, or renews again", async () => {
    const { sign, send, told } = routes();
    const cancelled = JSON.stringify({ v: 1, cancelled: true });
    expect(await send("POST", sign(cancelled), cancelled)).toEqual({ answered: true, status: 200, body: { ok: true } });
    const renewing = JSON.stringify({ v: 1, cancelled: false });
    expect((await send("POST", sign(renewing), renewing)).status).toBe(200);
    expect(told).toEqual([true, false]);
  });

  it("refuses a wrong key, a replay, a body that says neither, and anything but POST; changes nothing", async () => {
    const { sign, send, told } = routes();
    const body = JSON.stringify({ v: 1, cancelled: true });
    expect((await send("POST", sign(body, "W".repeat(43)), body)).status).toBe(401);
    const once = sign(body);
    expect((await send("POST", once, body)).status).toBe(200);
    expect((await send("POST", once, body)).body).toEqual({ error: "replayed_request" });
    const vague = JSON.stringify({ v: 1, cancelled: "yes" });
    expect((await send("POST", sign(vague), vague)).body).toEqual({ error: "invalid_plan" });
    expect((await send("GET", sign("", secret, "GET"), "")).status).toBe(405);
    expect(told).toEqual([true]);
  });

  it("takes the limits the Admin sets for this Cloud, alone or with the plan, and answers with what is in force", async () => {
    const { sign, send, tiers, told, limits } = routes();
    const post = (value: unknown) => { const body = JSON.stringify(value); return send("POST", sign(body), body); };
    const inForce = { turnCap: { mode: "report", max: 8, source: "admin", taken: true } };
    expect(await post({ v: 1, limits: { turnCap: { mode: "report" } } })).toEqual({ answered: true, status: 200, body: { ok: true, limits: inForce } });
    expect(await post({ v: 1, tier: "pro", limits: { turnCap: { mode: "on", max: 6 }, somethingLater: 1 } })).toMatchObject({ status: 200, body: { ok: true, limits: inForce } });
    // Limits that name no turn cap are passed on too: they are the Admin's whole word.
    expect((await post({ v: 1, limits: {} })).status).toBe(200);
    expect(limits).toEqual([{ turnCap: { mode: "report" } }, { turnCap: { mode: "on", max: 6 }, somethingLater: 1 }, {}]);
    expect([tiers, told]).toEqual([["pro"], []]);
  });

  it("passes over limits that are not an object without refusing the plan they came with, and says nothing of limits it was not sent", async () => {
    const { sign, send, tiers, limits } = routes();
    const post = (value: unknown) => { const body = JSON.stringify(value); return send("POST", sign(body), body); };
    for (const odd of ["on", 4, null, ["on"], true]) {
      expect(await post({ v: 1, tier: "pro", limits: odd }), JSON.stringify(odd)).toEqual({ answered: true, status: 200, body: { ok: true } });
      // With nothing else in the message there is nothing it says.
      expect(await post({ v: 1, limits: odd }), JSON.stringify(odd)).toMatchObject({ status: 400, body: { error: "invalid_plan" } });
    }
    expect(await post({ v: 1, tier: "pro" })).toEqual({ answered: true, status: 200, body: { ok: true } });
    // A plan it must refuse changes no limit either.
    expect((await post({ v: 1, tier: "NOT A TIER", limits: { turnCap: { mode: "on" } } })).status).toBe(400);
    expect([limits, tiers]).toEqual([[], ["pro", "pro", "pro", "pro", "pro", "pro"]]);
    const forged = JSON.stringify({ v: 1, limits: { turnCap: { mode: "off" } } });
    expect((await send("POST", sign(forged, "F".repeat(43)), forged)).status).toBe(401);
    expect(limits).toEqual([]);
  });

  it("takes the plan even when taking the limits fails, and leaves them out of its answer", async () => {
    const { sign, send, tiers, told, limits } = routes();
    const post = (value: unknown) => { const body = JSON.stringify(value); return send("POST", sign(body), body); };
    expect(await post({ v: 1, tier: "pro", cancelled: true, limits: { fail: true } })).toEqual({ answered: true, status: 200, body: { ok: true } });
    expect(await post({ v: 1, limits: { fail: true } })).toEqual({ answered: true, status: 200, body: { ok: true } });
    expect([tiers, told, limits]).toEqual([["pro"], [true], []]);
  });

  it("leaves limits out of its answer on a server that keeps none, as a home from before them does", async () => {
    const { sign, send, tiers } = routes(true, false);
    const post = (value: unknown) => { const body = JSON.stringify(value); return send("POST", sign(body), body); };
    expect(await post({ v: 1, tier: "pro", limits: { turnCap: { mode: "on" } } })).toEqual({ answered: true, status: 200, body: { ok: true } });
    expect((await post({ v: 1, limits: { turnCap: { mode: "on" } } })).status).toBe(400);
    expect(tiers).toEqual(["pro"]);
  });

  it("is not a route on a server with no routines to hold", async () => {
    const { sign, send } = routes(false, false);
    const body = JSON.stringify({ v: 1, cancelled: true });
    expect((await send("POST", sign(body), body)).answered).toBe(false);
  });
});
