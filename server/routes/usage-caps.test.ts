import { describe, expect, it } from "vitest";

import type { CustomerCapsConfig, UsageCapsConfig } from "../usage-caps.ts";
import type { UsageCapView } from "../host/usage-cap-gate.ts";
import type { RequestAuth } from "../request-auth.ts";
import { callRoute } from "./call-route.ts";
import { createUsageCapRoutes } from "./usage-caps.ts";

const ADMIN = { kind: "session", scopes: ["admin", "client"] } as unknown as RequestAuth;
const MEMBER = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;

function setup(saved: UsageCapsConfig) {
  let caps = saved;
  const view = (): UsageCapView => ({ stops: caps.stops ?? "unattended", savedStops: caps.stops ?? "unattended", server: caps.server ?? {}, bots: caps.bots ?? {}, env: { stops: false, server: [], values: { server: {} } }, caps: [] });
  const routes = createUsageCapRoutes({
    view, botExists: (id) => id === "ada" || id === "bo", customers: () => [], customerExists: () => false,
    save: (next) => { if ("usageCaps" in next) caps = next.usageCaps; },
  });
  return { caps: () => caps, call: (method: string, body: unknown, auth = ADMIN) => callRoute(routes, { method, path: "/api/usage/caps", auth, body }) };
}

describe("/api/usage/caps/customers", () => {
  function setup(saved: CustomerCapsConfig = {}) {
    const used = { dailyUsd: 0, monthlyUsd: 0, dailyTokens: 0, monthlyTokens: 0 };
    let caps = saved;
    const routes = createUsageCapRoutes({
      view: () => { throw new Error("not the app's caps"); }, botExists: () => false, customerExists: (tenant) => tenant === "north" || tenant === "south",
      customers: () => Object.entries(caps).map(([tenant, limits]) => ({ tenant, limits, used, reached: false })),
      save: (next) => { if ("customerCaps" in next) caps = next.customerCaps; },
    });
    const call = (method: string, body?: unknown, auth = ADMIN) => callRoute(routes, { method, path: "/api/usage/caps/customers", auth, body });
    return { caps: () => caps, call, shown: (tenant: string, limits: object) => ({ tenant, limits, used, reached: false }) };
  }

  it("replaces one customer's limits, removes them with null and leaves every other customer's", async () => {
    const { call, caps, shown } = setup({ south: { dailyUsd: 2 } });
    expect(await call("PUT", { tenant: "north", limits: { monthlyUsd: 50, dailyTokens: 9 } })).toMatchObject({ status: 200, body: { customer: shown("north", { monthlyUsd: 50, dailyTokens: 9 }) } });
    await call("PUT", { tenant: "north", limits: { dailyUsd: 3 } });
    expect(caps()).toEqual({ south: { dailyUsd: 2 }, north: { dailyUsd: 3 } });
    expect(await call("GET")).toMatchObject({ status: 200, body: { customers: [shown("south", { dailyUsd: 2 }), shown("north", { dailyUsd: 3 })] } });
    expect(await call("PUT", { tenant: "south", limits: null })).toMatchObject({ status: 200, body: { customer: null } });
    expect(await call("PUT", { tenant: "west", limits: null })).toMatchObject({ status: 200, body: { customer: null } });
    expect(caps()).toEqual({ north: { dailyUsd: 3 } });
  });

  it("refuses anything that could mean a limit other than the one asked for, and saves nothing", async () => {
    const saved = { north: { monthlyUsd: 50 } }, { call, caps } = setup(saved);
    const invalid = [undefined, {}, { tenant: "north" }, { limits: { dailyUsd: 1 } }, { tenant: "north", limits: {} }, { tenant: "north", limits: { dailyUsd: 0 } }, { tenant: "north", limits: { dailyUsd: 1, monthlyUsd: 0 } },
      { tenant: "north", limits: { dailyUsd: "1" } }, { tenant: "north", limits: { dailyUsd: -1 } }, { tenant: "north", limits: { weeklyUsd: 1 } }, { tenant: "north", limits: 5 }, { tenant: "north sales", limits: { dailyUsd: 1 } },
      { tenant: "north", limits: { dailyUsd: 1 }, stops: "everything" }];
    for (const body of invalid) expect(await call("PUT", body), JSON.stringify(body)).toMatchObject({ status: 400, body: { error: "invalid_limits" } });
    for (const tenant of ["nroth", "constructor", "toString"]) expect(await call("PUT", { tenant, limits: { dailyUsd: 1 } })).toMatchObject({ status: 404, body: { error: "unknown_tenant" } });
    expect(caps()).toBe(saved);
  });

  it("keeps both limits when two customers' are set at once", async () => {
    const { call, caps } = setup();
    await Promise.all(["north", "south"].map((tenant) => call("PUT", { tenant, limits: { dailyUsd: 1 } })));
    expect(caps()).toEqual({ north: { dailyUsd: 1 }, south: { dailyUsd: 1 } });
  });

  it("still changes the limits of a customer whose bots are gone", async () => {
    const { call, caps } = setup({ west: { dailyUsd: 1 } });
    expect(await call("PUT", { tenant: "west", limits: { dailyUsd: 5 } })).toMatchObject({ status: 200 });
    expect(caps()).toEqual({ west: { dailyUsd: 5 } });
  });

  it("answers no one without the admin scope, and has no PATCH", async () => {
    const saved = { north: { monthlyUsd: 50 } }, { call, caps } = setup(saved);
    for (const [method, body] of [["GET"], ["PUT", { tenant: "north", limits: null }]] as const) {
      const refused = await call(method, body, MEMBER);
      expect(refused).toMatchObject({ status: 403 });
      expect(JSON.stringify(refused)).not.toMatch(/north|50/);
    }
    expect(await call("PATCH", { tenant: "north", limits: { dailyUsd: 1 } })).toMatchObject({ status: 404, body: { error: expect.stringContaining("no route") } });
    expect(caps()).toBe(saved);
  });
});

describe("PATCH /api/usage/caps", () => {
  const saved: UsageCapsConfig = { stops: "unattended", server: { dailyUsd: 20, monthlyTokens: 900 }, bots: { ada: { dailyUsd: 3, monthlyUsd: 40 }, gone: { dailyUsd: 1 } } };

  it("changes only what it names, so two people at once keep each other's limits", async () => {
    const { call, caps } = setup(saved);
    expect(await call("PATCH", { stops: "everything", server: { monthlyUsd: 50 } })).toMatchObject({ status: 200 });
    expect(await call("PATCH", { bots: { bo: { dailyUsd: 2 } } })).toMatchObject({ status: 200 });
    expect(caps()).toEqual({ stops: "everything", server: { dailyUsd: 20, monthlyTokens: 900, monthlyUsd: 50 }, bots: { ada: { dailyUsd: 3, monthlyUsd: 40 }, gone: { dailyUsd: 1 }, bo: { dailyUsd: 2 } } });
  });

  it("removes a limit set to 0 and leaves the rest, what they stop included", async () => {
    const { call, caps } = setup({ ...saved, stops: "everything" });
    await call("PATCH", { server: { dailyUsd: 0 }, bots: { ada: { dailyUsd: 0 } } });
    expect(caps()).toEqual({ stops: "everything", server: { monthlyTokens: 900 }, bots: { ada: { monthlyUsd: 40 }, gone: { dailyUsd: 1 } } });
  });

  it("refuses a member, a bot that is not there and a limit that is no number, and saves nothing", async () => {
    const { call, caps } = setup(saved);
    expect(await call("PATCH", { server: { monthlyUsd: 1 } }, MEMBER)).toMatchObject({ status: 403 });
    expect(await call("PATCH", { bots: { nobody: { dailyUsd: 1 } } })).toMatchObject({ status: 404 });
    expect(await call("PATCH", { server: { monthlyUsd: "lots" } })).toMatchObject({ status: 400 });
    expect(caps()).toBe(saved);
  });

  it("saves the overall cap when PUT echoes an unchanged cap for a deleted bot", async () => {
    const { call, caps } = setup(saved);
    const server = { monthlyUsd: 60 };
    expect(await call("PUT", { server, bots: saved.bots })).toMatchObject({ status: 200 });
    expect(caps()).toEqual({ ...saved, server });
  });

  it("rejects new or changed missing bot caps without saving the overall change", async () => {
    const { call, caps } = setup(saved);
    for (const bots of [{ gone: { dailyUsd: 2 } }, { gone: {} }, { nobody: { dailyUsd: 1 } }]) {
      expect(await call("PUT", { server: { monthlyUsd: 60 }, bots })).toMatchObject({ status: 404 });
    }
    expect(await call("PATCH", { bots: saved.bots })).toMatchObject({ status: 404 });
    expect(caps()).toEqual(saved);
  });

  it("leaves PUT replacing the whole document", async () => {
    const { call, caps } = setup(saved);
    await call("PUT", { server: { monthlyUsd: 5 } });
    expect(caps()).toEqual({ stops: "unattended", server: { monthlyUsd: 5 }, bots: {} });
  });
});
