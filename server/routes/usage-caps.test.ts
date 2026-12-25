import { describe, expect, it } from "vitest";

import type { UsageCapsConfig } from "../usage-caps.ts";
import type { UsageCapView } from "../host/usage-cap-gate.ts";
import type { RequestAuth } from "../request-auth.ts";
import { callRoute } from "./call-route.ts";
import { createUsageCapRoutes } from "./usage-caps.ts";

const ADMIN = { kind: "session", scopes: ["admin", "client"] } as unknown as RequestAuth;
const MEMBER = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;

function setup(saved: UsageCapsConfig) {
  let caps = saved;
  const view = (): UsageCapView => ({ stops: caps.stops ?? "unattended", savedStops: caps.stops ?? "unattended", server: caps.server ?? {}, bots: caps.bots ?? {}, env: { stops: false, server: [], values: { server: {} } }, caps: [] });
  const routes = createUsageCapRoutes({ view, botExists: (id) => id === "ada" || id === "bo", save: (next) => { caps = next; } });
  return { caps: () => caps, call: (method: string, body: unknown, auth = ADMIN) => callRoute(routes, { method, path: "/api/usage/caps", auth, body }) };
}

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

  it("leaves PUT replacing the whole document", async () => {
    const { call, caps } = setup(saved);
    await call("PUT", { server: { monthlyUsd: 5 } });
    expect(caps()).toEqual({ stops: "unattended", server: { monthlyUsd: 5 }, bots: {} });
  });
});
