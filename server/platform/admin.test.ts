import { expect, it, vi } from "vitest";
import { AdminError, browserAction, createAdminClient, TenantLimitError, type StepContext } from "../../packages/mausbot-sdk/src/index.ts";

const endpoint = "https://operator.example";
const token = "operator-test";
const authorize = async () => true;
function step(signal: AbortSignal): StepContext {
  return {
    signal, step: 0, idempotencyKey: "test:0", runId: "test", tenant: "dealer", installation: "sales",
    subject: "staff", resource: "stock", action: { name: "check", version: "v1", input: {} },
  };
}

it("keeps management credentials off remote plaintext origins, public hooks and redirects", async () => {
  for (const value of ["http://operator.example", endpoint + "/hooks", "https://user:pw@operator.example"]) {
    expect(() => createAdminClient({ endpoint: value, token })).toThrow();
  }
  expect(() => createAdminClient({ endpoint, local: true })).toThrow();
  expect(() => createAdminClient({ endpoint, token: "omp_backend" })).toThrow();
  const admin = createAdminClient({ endpoint, token, fetch: async (url, init) => {
    expect(url).toBe(endpoint + "/api/bots?messages=0");
    expect(init).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
    return new Response("upstream key", { status: 403 });
  } });
  await expect(admin.bots.list()).rejects.toMatchObject({ status: 403, message: "MausBot management request failed (403)" });
});

it("lists only account identifiers and status and rejects insecure consent links", async () => {
  const account = { id: "ca_123", status: "ACTIVE", alias: "work" };
  const admin = createAdminClient({ endpoint, token, fetch: async url => {
    if (String(url).endsWith("/connected")) return Response.json({
      configured: true, services: { gmail: { connected: true, accounts: [{ ...account, token: "secret" }] } },
    });
    return Response.json({ url: "javascript:bad", auth: { authorizationUrl: "http://example.org" } });
  } });
  expect(await admin.connections.apps()).toEqual({ configured: true, apps: [{ name: "gmail", connected: true, accounts: [account] }] });
  await expect(admin.connections.authorize("gmail")).rejects.toThrow("HTTPS");
  await expect(admin.connections.startMcpLogin("stock")).rejects.toThrow("HTTPS");
  await expect(admin.connections.addMcp("stock", "https://example.org?secret=test")).rejects.toThrow("query");
  await expect(admin.teams.send({ id: "room", threadId: "one" }, "hello", "")).rejects.toThrow("request ID");
});

it("configures an approved connection and completes the correct sign-in flow", async () => {
  const requests: unknown[] = [];
  const auth = { flowId: "first", phase: "pending", authorizationUrl: "https://consent.example/login", expiresAt: "2030-01-01" };
  const admin = createAdminClient({ endpoint, token, fetch: async (url, init) => {
    requests.push([new URL(String(url)).pathname, init?.method, init?.body && JSON.parse(String(init.body))]);
    return Response.json({ auth, url: auth.authorizationUrl });
  } });
  const c = admin.connections;
  await c.addMcp("stock", "https://stock.example/mcp");
  expect(await c.startMcpLogin("stock")).toEqual(auth);
  await c.checkMcpLogin("stock", auth.flowId);
  await c.finishMcpLogin("stock", auth.flowId, "http://localhost/callback");
  expect(await c.authorize("gmail", "work")).toBe(auth.authorizationUrl);
  await c.disconnect("gmail", "ca_123");
  expect(requests).toEqual([
    ["/api/mcp/servers", "POST", { name: "stock", type: "http", enabled: false, url: "https://stock.example/mcp" }],
    ["/api/mcp/servers/stock/sign-in", "POST", {}],
    ["/api/mcp/servers/stock/sign-in/first", "GET", undefined],
    ["/api/mcp/servers/stock/sign-in/first", "POST", { callbackUrl: "http://localhost/callback" }],
    ["/api/connectors/gmail/authorize", "POST", { alias: "work" }],
    ["/api/connectors/gmail/accounts/ca_123", "DELETE", undefined],
  ]);
});

it.each(["abort", "error"])("closes the isolated browser context once on %s", async reason => {
  const controller = new AbortController();
  const close = vi.fn(async () => {});
  const browser = { newContext: vi.fn(async () => ({ newPage: async () => ({}), close })) };
  const action = browserAction({ browser, authorize, async perform() {
    if (reason === "abort") controller.abort();
    throw new Error("page interrupted");
  } });
  await expect(action.execute(step(controller.signal))).rejects.toThrow("page interrupted");
  expect(browser.newContext).toHaveBeenCalledWith({ serviceWorkers: "block", acceptDownloads: false });
  expect(close).toHaveBeenCalledTimes(1);
});

it("fails closed on shared computers", async () => {
  const fetch = vi.fn(async () => Response.json({ backend: "box", configured: true, teamComputer: {}, box: { boxId: "shared" } }));
  const { computers } = createAdminClient({ endpoint, token, fetch });
  await expect(computers.provisionBoat("bot")).rejects.toThrow("dedicated");
  const action = computers.boatAction({ botId: "bot", authorize, command: "true" });
  await expect(action.execute(step(new AbortController().signal))).rejects.toThrow("dedicated");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("turns a refused tenant into a TenantLimitError that says what to do, and removes the bot provision made for it", async () => {
  const calls: [string, string][] = [];
  const admin = createAdminClient({ endpoint, token, fetch: async (url, init) => {
    const path = String(url).slice(endpoint.length), method = init?.method ?? "GET";
    calls.push([path, method]);
    if (path === "/api/bots" && method === "POST") return Response.json({ bot: { id: "south0001", name: "South" } });
    if (path.endsWith("/bot-api/platform")) return Response.json({ error: "tenant_limit", limit: 25, used: 25 }, { status: 409 });
    if (path.endsWith("/bot-api") && method === "GET") return Response.json({ enabled: false, actsAsOwner: false, canTakeCalls: true, included: true });
    return Response.json({});
  } });
  const refused = await admin.bots.provision({ id: "south0001", name: "South", tenant: "south" }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(TenantLimitError);
  expect(refused).toBeInstanceOf(AdminError);
  expect(refused).toMatchObject({ name: "TenantLimitError", status: 409, code: "tenant_limit", limit: 25, used: 25,
    message: "This server's licence allows 25 tenants, and 25 already have installations. Remove a tenant's installations or use a licence that allows more tenants." });
  expect(calls.slice(-2)).toEqual([["/api/bots/south0001/bot-api", "POST"], ["/api/bots/south0001", "DELETE"]]);
  expect((refused as TenantLimitError).leftBehind).toBeUndefined();
  // Switching the API off fails (someone installed the new bot meanwhile): the bot is not deleted, and the error says so.
  const deletes: string[] = [];
  const raced = createAdminClient({ endpoint, token, fetch: async (url, init) => {
    const path = String(url).slice(endpoint.length), method = init?.method ?? "GET";
    if (method === "DELETE") deletes.push(path);
    if (path === "/api/bots" && method === "POST") return Response.json({ bot: { id: "south0002", name: "South" } });
    if (path.endsWith("/bot-api/platform")) return Response.json({ error: "tenant_limit", limit: 25, used: 25 }, { status: 409 });
    if (path.endsWith("/bot-api") && method === "GET") return Response.json({ enabled: false, actsAsOwner: false, canTakeCalls: true, included: true });
    if (path.endsWith("/bot-api") && JSON.parse(String(init?.body)).enabled === false) return Response.json({ error: "tenant_bound" }, { status: 409 });
    return Response.json({});
  } });
  const left = await raced.bots.provision({ id: "south0002", name: "South", tenant: "south" }).catch((error: unknown) => error);
  expect(left).toBeInstanceOf(TenantLimitError);
  expect((left as TenantLimitError).leftBehind).toMatchObject({ botId: "south0002", error: { status: 409 } });
  expect(deletes).toEqual([]);
  const other = createAdminClient({ endpoint, token, fetch: async () => Response.json({ error: "tenant_limit" }, { status: 409 }) });
  await expect(other.bots.rotate("bot00001", "south")).rejects.toSatisfy((error: unknown) => error instanceof AdminError && !(error instanceof TenantLimitError));
});
