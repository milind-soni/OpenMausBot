import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { createConnectorRoutes, type ConnectorRouteDeps } from "./connectors.ts";
import type { RouteContext } from "./table.ts";

const auth = { kind: "session", session: { email: "ada@acme.test" }, scopes: ["admin"] } as unknown as RequestAuth;

function setup(own: { status: number; body: unknown } | null = null) {
  const record = vi.fn(), known = new Set<string>();
  const route = createConnectorRoutes({
    cfg: () => ({}), appRefusal: () => null, routineHoldsConnections: () => {}, record,
    composio: { authorizeService: async () => ({ url: "https://sign-in.example" }), removeService: async () => ({ removed: 1 }) },
    settingsApps: { authorize: async () => own, remove: async () => own },
    connectionHealth: { added: (_kind: "app", slug: string) => !known.has(slug) && Boolean(known.add(slug)), removed: (_kind: "app", slug: string) => { known.delete(slug); } },
  } as unknown as ConnectorRouteDeps);
  const call = async (method: string, path: string) => {
    const json = vi.fn();
    await route({ req: {} as IncomingMessage, res: {} as ServerResponse, path, method, auth, json, readBody: async () => ({}), url: new URL(`http://localhost${path}`) } as unknown as RouteContext);
    return json.mock.calls[0]![1] as number;
  };
  return { record, call };
}

it("records an app when it is first connected for the team, and again when it is removed", async () => {
  const { record, call } = setup();
  expect(await call("POST", "/api/connectors/gmail/authorize")).toBe(200);
  expect(await call("POST", "/api/connectors/gmail/authorize"), "a second account").toBe(200);
  expect(await call("DELETE", "/api/connectors/gmail")).toBe(200);
  expect(record.mock.calls.map(([who, row]) => [who, row])).toEqual([
    [auth, { category: "config", action: "app.add", target: { kind: "app", id: "gmail" } }],
    [auth, { category: "config", action: "app.remove", target: { kind: "app", id: "gmail" } }],
  ]);
});

it("records nothing when a person connects their own", async () => {
  const { record, call } = setup({ status: 200, body: {} });
  await call("POST", "/api/connectors/gmail/authorize");
  await call("DELETE", "/api/connectors/gmail");
  expect(record).not.toHaveBeenCalled();
});
