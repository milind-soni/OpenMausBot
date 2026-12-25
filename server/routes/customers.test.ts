import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { CustomerChanged } from "../../shared/customers.ts";
import { registerTenantSources } from "../license-tenants.ts";
import { createCustomersRoutes } from "./customers.ts";
import type { RouteContext } from "./pass.ts";

beforeEach(() => registerTenantSources({ held: () => new Set(["north"]) }));
afterEach(() => registerTenantSources(null));

/** Three bots of one tenant; `broken` can't be changed. */
function fixture(broken: string) {
  const states: Record<string, "on" | "off"> = { one: "on", two: "on", three: "on" };
  const installation = vi.fn((_auth: unknown, bot: string, body: unknown) => {
    if (bot === broken) return { status: 409, body: { error: "recovery_required" } };
    states[bot] = (body as { action: string }).action === "pause" ? "off" : "on";
    return { status: 200, body: { id: bot, tenant: "north" } };
  });
  const overview = () => ({ installations: Object.entries(states).map(([bot, state]) => ({ bot, tenant: "north", state, answers: 0, failures: 0, waiting: 0, executing: false })) });
  const route = createCustomersRoutes({ botApi: { installation, overview, sendTest: vi.fn(), inspectTest: vi.fn() } as never, botName: (bot) => "Bot " + bot, engines: () => [], routes: () => [], signInCommand: () => "openmausbot pair", ownAddress: () => false });
  const change = async (body: object) => {
    let answer: { status: number; body: CustomerChanged } | undefined;
    const headers = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", "sec-fetch-site": "same-origin", "content-type": "application/json" };
    await route({
      // SAFETY: the route and its access rule read only these
      req: { method: "POST", headers, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage, res: { setHeader() {} } as unknown as ServerResponse,
      url: new URL("http://127.0.0.1/api/customers/change"), path: "/api/customers/change", method: "POST", auth: { kind: "loopback", scopes: ["admin", "client"], desktopViewer: true },
      readBody: async () => body, json: (_res, status, sent) => { answer = { status, body: sent as CustomerChanged }; },
    } satisfies RouteContext);
    return answer!;
  };
  return { change, states, installation };
}

it("stops every bot it can when one fails, says which one is still on, and tries that one again", async () => {
  const f = fixture("two");
  const stopped = await f.change({ action: "pause", customer: "north" });
  expect(f.states).toEqual({ one: "off", two: "on", three: "off" });
  expect(stopped).toMatchObject({ status: 200, body: { failed: [{ botId: "two", error: "recovery_required" }] } });
  expect(stopped.body.view).toMatchObject({ customers: [{ id: "north", bots: [{ state: "off" }, { state: "on" }, { state: "off" }] }] });
  f.installation.mockClear();
  await f.change({ action: "pause", customer: "north" });
  expect(f.installation.mock.calls.map(([, bot]) => bot)).toEqual(["two"]);
});
