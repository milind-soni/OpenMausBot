import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";

import type { ConnectorCardData } from "../../shared/connector-card.ts";
import type { WireMessage } from "../../shared/wire.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createConnectorRoutes, type ConnectorRouteDeps } from "./connectors.ts";
import type { RouteContext } from "./table.ts";

const auth = { kind: "session", session: { email: "ada@acme.test" }, scopes: ["admin"] } as unknown as RequestAuth;

function setup(own: { status: number; body: unknown } | null = null) {
  const record = vi.fn(), known = new Set<string>(), gone = vi.fn();
  const route = createConnectorRoutes({
    cfg: () => ({}), appRefusal: () => null, routineHoldsConnections: () => {}, accountsRemoved: gone, record,
    composio: { removeAccount: async () => ({ removed: 1 }), authorizeService: async () => ({ url: "https://sign-in.example" }), removeService: async () => ({ removed: 1 }) },
    settingsApps: { authorize: async () => own, remove: async () => own },
    connectionHealth: { added: (_kind: "app", slug: string) => !known.has(slug) && Boolean(known.add(slug)), removed: (_kind: "app", slug: string) => { known.delete(slug); } },
  } as unknown as ConnectorRouteDeps);
  const call = async (method: string, path: string) => {
    const json = vi.fn();
    await route({ req: {} as IncomingMessage, res: {} as ServerResponse, path, method, auth, json, readBody: async () => ({}), url: new URL(`http://localhost${path}`) } as unknown as RouteContext);
    return json.mock.calls[0]![1] as number;
  };
  return { record, call, gone };
}

it("tells which accounts are gone, and nothing of a person's own", async () => {
  const { call, gone } = setup();
  await call("DELETE", "/api/connectors/gmail/accounts/ca_1");
  await call("DELETE", "/api/connectors/gmail");
  expect(gone.mock.calls).toEqual([["gmail", "ca_1"], ["gmail"]]);
  const own = setup({ status: 200, body: {} });
  await own.call("DELETE", "/api/connectors/gmail");
  expect(own.gone).not.toHaveBeenCalled();
});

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

function cardSetup(connector: Partial<ConnectorCardData> = {}) {
  let card: ConnectorCardData | null = { slug: "gmail", label: "Gmail", description: "", status: "authorizing", resumeKey: "request-1", ...connector };
  const asked: Array<{ answer(status: string): void; refuse(): void }> = [];
  const composioAnswer = () => new Promise<any>((resolve, reject) => {
    asked.push({ answer: (status) => resolve({ gmail: { connected: status === "ACTIVE", pending: status === "INITIATED", status } }), refuse: () => reject(new Error("refused")) });
  });
  const change = (patch: Partial<ConnectorCardData>) => { card = { ...card!, ...patch }; };
  const patchMessage = vi.fn((_thread: string, _id: string, patch: Partial<WireMessage>) => { card = patch.connector!; });
  const settled = vi.fn();
  const route = createConnectorRoutes({
    cfg: () => ({}), appRefusal: () => null,
    composio: { connectionStatus: composioAnswer, authorizeService: composioAnswer, normalizeAccountAlias: (alias?: string) => alias },
    connectorMessage: () => card && { id: "card-1", kind: "connector", connector: card } as WireMessage,
    patchMessage, connectCardSettle: { card: settled },
    maybeResumeConnectors: () => { if (card?.status === "connected" && !card.dismissed && !card.stopped) change({ resumed: true }); return true; },
  } as unknown as ConnectorRouteDeps);
  const call = async (method: string, action: string, body = {}) => {
    const path = `/api/bots/iris/connector-cards/card-1/${action}`;
    const json = vi.fn();
    await route({ req: {}, res: {}, path, method, auth, json, readBody: async () => ({ threadId: "t1", ...body }), url: new URL(`http://localhost${path}?threadId=t1`) } as unknown as RouteContext);
    return json.mock.calls[0]?.[2];
  };
  return { asked, change, patchMessage, settled, call, card: () => card, remove: () => { card = null; } };
}

it("keeps a resumed connect card resumed when an older check answers last", async () => {
  const { asked, call, card } = cardSetup();
  const older = call("GET", "status"), newer = call("GET", "status");
  asked[1]!.answer("ACTIVE");
  await newer;
  asked[0]!.answer("INITIATED");
  await older;
  expect(card()).toMatchObject({ status: "connected", resumed: true });
});

it.each([["stopped", { stopped: true }], ["superseded", { superseded: true }], ["relabelled", { alias: "work" }]] as const)(
  "leaves a connect card %s during a check as it is, and still settles other cards for the app", async (_name, during) => {
    const { asked, call, change, card, patchMessage, settled } = cardSetup();
    const checking = call("GET", "status");
    change(during);
    asked[0]!.answer("ACTIVE");
    await checking;
    expect(patchMessage).not.toHaveBeenCalled();
    expect(card()).toMatchObject({ status: "authorizing", ...during });
    expect(settled).toHaveBeenCalledWith("gmail", undefined);
  });

it.each([
  ["authorizing", { connected: false, pending: true, status: "authorizing" }],
  ["failed", { connected: false, pending: false, status: "failed" }],
  ["connected", { connected: true, pending: false, status: "connected" }],
] as const)("answers a check for the old label with the relabelled connect card, now %s", async (status, answer) => {
  const { asked, call, change } = cardSetup();
  const checking = call("GET", "status");
  change({ alias: "work", status });
  asked[0]!.answer("ACTIVE");
  expect(await checking).toEqual(answer);
});

it.each([["REVOKED", "failed"], ["not_connected", "authorizing"]] as const)(
  "moves a connected connect card off connected when a later check answers %s", async (answer, status) => {
    const { asked, call, card } = cardSetup({ status: "connected", resumed: true });
    const checking = call("GET", "status");
    asked[0]!.answer(answer);
    await checking;
    expect(card()).toMatchObject({ status, resumed: true });
  });

it("writes nothing for a connect card deleted during a check", async () => {
  const { asked, call, remove, patchMessage } = cardSetup();
  const checking = call("GET", "status");
  remove();
  asked[0]!.answer("FAILED");
  await checking;
  expect(patchMessage).not.toHaveBeenCalled();
});

it("keeps a connection made after the turn was stopped", async () => {
  const { asked, call, card } = cardSetup({ stopped: true });
  const checking = call("GET", "status");
  asked[0]!.answer("ACTIVE");
  await checking;
  expect(card()).toMatchObject({ status: "connected", stopped: true });
});

it.each([["stopped", { stopped: true }], ["connected", { status: "connected" }]] as const)(
  "leaves a connect card %s while a sign-in starts as it is when that fails", async (_name, during) => {
    const { asked, call, change, card, patchMessage } = cardSetup({ status: "required" });
    const authorizing = call("POST", "authorize");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    change(during);
    const before = card();
    asked[0]!.refuse();
    await expect(authorizing).rejects.toThrow("refused");
    expect(patchMessage).toHaveBeenCalledOnce();
    expect(card()).toEqual(before);
  });

it("gives a connect card its earlier account label back when the sign-in under a new one fails", async () => {
  const { asked, call, card } = cardSetup({ status: "failed", alias: "work" });
  const authorizing = call("POST", "authorize", { alias: "personal" });
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(card()).toMatchObject({ status: "authorizing", alias: "personal" });
  asked[0]!.refuse();
  await expect(authorizing).rejects.toThrow("refused");
  expect(card()).toMatchObject({ status: "failed", alias: "work", error: "refused" });
});
