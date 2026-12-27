import { expect, it, vi } from "vitest";
import { AdminError, browserAction, createAdminClient, createPlatformClient, TenantLimitError, type StepContext } from "../../packages/mausbot-sdk/src/index.ts";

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

/** A server that keeps its bots in memory and answers the platform route as `platform` says. */
function provisioning(platform: (body: any) => Response, bot: Partial<{ canTakeCalls: boolean; enabled: boolean; stuckOn: boolean; keyless: boolean }> = {}) {
  const bots = new Map<string, { enabled: boolean }>();
  const calls: string[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push(method + " " + path + (body && "enabled" in body ? " " + body.enabled : ""));
    if (method === "POST" && path === "/api/bots") {
      bots.set(body.id, { enabled: bot.enabled ?? false });
      return Response.json({ bot: { id: body.id, name: body.settings.name } }, { status: 201 });
    }
    const id = path.split("/")[3]!;
    if (method === "DELETE") { bots.delete(id); return Response.json({ ok: true }); }
    if (path.endsWith("/platform")) return platform(body);
    if (method === "GET") return Response.json({ enabled: bots.get(id)!.enabled, canTakeCalls: bot.canTakeCalls ?? true, included: true, actsAsOwner: false });
    if (!body.enabled && bot.stuckOn) return Response.json({ error: "tenant_bound" }, { status: 409 });
    bots.get(id)!.enabled = body.enabled;
    return Response.json(body.enabled && !bot.keyless ? { key: "omb_bot-api-key" } : {});
  };
  return { bots, calls, admin: createAdminClient({ endpoint, token, fetch }) };
}
const input = { id: "north-sales", tenant: "north", name: "Piper" };

it("carries the server's reason, and reads the edge's bare 404 on the installation route as the admin origin's refusal", async () => {
  for (const [response, code] of [[new Response("", { status: 404 }), "admin_origin_required"],
    [Response.json({ error: "admin_origin_required" }, { status: 403 }), "admin_origin_required"],
    [Response.json({ error: "tenant_mismatch" }, { status: 409 }), "tenant_mismatch"]] as const) {
    const { admin } = provisioning(() => response.clone());
    const error = await admin.bots.rotate("north-sales", "north").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AdminError);
    expect(error).toMatchObject({ status: response.status, code });
    if (code === "admin_origin_required") expect((error as Error).message).toContain("OMB_PLATFORM_ADMIN_ORIGIN");
  }
  const said = createAdminClient({ endpoint, token, fetch: async () => Response.json({ error: "no such bot" }, { status: 404 }) });
  await expect(said.bots.list()).rejects.toMatchObject({ status: 404, code: undefined, message: "MausBot management request failed (404): no such bot" });
  const elsewhere = createAdminClient({ endpoint, token, fetch: async () => new Response("", { status: 404 }) });
  await expect(elsewhere.bots.list()).rejects.toMatchObject({ status: 404, code: undefined, message: "MausBot management request failed (404)" });
});

it("leaves nothing behind when the installation is refused, so the same provision can run again", async () => {
  let refused = true;
  const keys = { id: "inst", tenant: "north", endpoint: "https://maus.example.test/hooks/platform/v1/north-sales", key: "k", workerKey: "w", monitorKey: "m" };
  const server = provisioning(() => refused ? new Response("", { status: 404 }) : Response.json(keys));
  await expect(server.admin.bots.provision(input)).rejects.toMatchObject({ code: "admin_origin_required" });
  expect(server.calls).toEqual(["POST /api/bots", "GET /api/bots/north-sales/bot-api", "POST /api/bots/north-sales/bot-api true",
    "POST /api/bots/north-sales/bot-api/platform", "POST /api/bots/north-sales/bot-api false", "DELETE /api/bots/north-sales"]);
  expect(server.bots.size).toBe(0);
  refused = false;
  expect((await server.admin.bots.provision(input)).installation).toEqual(keys);
});

it("refuses a bot whose AI can't take platform calls in plain words, before turning anything on, and removes it", async () => {
  const server = provisioning(() => Response.json({}), { canTakeCalls: false });
  await expect(server.admin.bots.provision(input)).rejects.toThrow("This bot's AI can't take platform calls");
  expect(server.calls).toEqual(["POST /api/bots", "GET /api/bots/north-sales/bot-api", "DELETE /api/bots/north-sales"]);
});

it("keeps a Bot API that was already on when installing an existing bot is refused", async () => {
  const server = provisioning(() => Response.json({ error: "unavailable", message: "This bot's AI can't take Bot API calls." }, { status: 403 }), { enabled: true });
  server.bots.set("north-sales", { enabled: true });
  await expect(server.admin.bots.install("north-sales", "north")).rejects.toMatchObject({ code: "unavailable",
    message: "MausBot management request failed (403, unavailable): This bot's AI can't take Bot API calls." });
  expect(server.calls).toEqual(["GET /api/bots/north-sales/bot-api", "POST /api/bots/north-sales/bot-api/platform"]);
});

it("says a server without the platform has none, on the platform endpoint only", async () => {
  const unknown = async () => Response.json({ error: "Unknown webhook endpoint" }, { status: 404 });
  const old = createPlatformClient({ endpoint: "https://maus.example.test/hooks/platform/v1/north-sales", token: "omp_k", fetch: unknown });
  await expect(old.list()).rejects.toMatchObject({ status: 404, code: "platform_missing", message: expect.stringContaining("has no platform") });
  const typo = createPlatformClient({ endpoint: "https://maus.example.test/hooks/platfrom/v1/north-sales", token: "omp_k", fetch: unknown });
  await expect(typo.list()).rejects.toMatchObject({ status: 404, code: "invalid_response" });
});

it("turns a refused tenant into a TenantLimitError that says what to do, and removes the bot provision made for it", async () => {
  const calls: [string, string][] = [];
  const admin = createAdminClient({ endpoint, token, fetch: async (url, init) => {
    const path = String(url).slice(endpoint.length), method = init?.method ?? "GET";
    calls.push([path, method]);
    if (path === "/api/bots" && method === "POST") return Response.json({ bot: { id: "south0001", name: "South" } });
    if (path.endsWith("/bot-api/platform")) return Response.json({ error: "tenant_limit", limit: 25, used: 25 }, { status: 409 });
    if (path.endsWith("/bot-api") && method === "GET") return Response.json({ enabled: false, actsAsOwner: false, canTakeCalls: true, included: true });
    if (path.endsWith("/bot-api") && JSON.parse(String(init?.body)).enabled === true) return Response.json({ key: "omb_bot-api-key" });
    return Response.json({});
  } });
  const refused = await admin.bots.provision({ id: "south0001", name: "South", tenant: "south" }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(TenantLimitError);
  expect(refused).toBeInstanceOf(AdminError);
  expect(refused).toMatchObject({ name: "TenantLimitError", status: 409, code: "tenant_limit", limit: 25, used: 25,
    message: "This server's licence allows 25 tenants, and 25 already have installations. Remove a tenant's installations, or ask us for a licence that allows more: https://mausbot.com/enterprise" });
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
    if (path.endsWith("/bot-api")) return Response.json({ key: "omb_bot-api-key" });
    return Response.json({});
  } });
  const left = await raced.bots.provision({ id: "south0002", name: "South", tenant: "south" }).catch((error: unknown) => error);
  expect(left).toBeInstanceOf(TenantLimitError);
  expect((left as TenantLimitError).leftBehind).toMatchObject({ botId: "south0002", error: { status: 409 } });
  expect(deletes).toEqual([]);
  const other = createAdminClient({ endpoint, token, fetch: async () => Response.json({ error: "tenant_limit" }, { status: 409 }) });
  await expect(other.bots.rotate("bot00001", "south")).rejects.toSatisfy((error: unknown) => error instanceof AdminError && !(error instanceof TenantLimitError));
});

it("names a bot left behind on any refusal, never deleting one whose Bot API stayed on, and leaves on a Bot API it did not switch on", async () => {
  const stuck = provisioning(() => Response.json({ error: "tenant_mismatch" }, { status: 409 }), { stuckOn: true });
  const left = await stuck.admin.bots.provision(input).catch((error: unknown) => error);
  expect(left).toBeInstanceOf(AdminError);
  expect(left).not.toBeInstanceOf(TenantLimitError);
  expect(left).toMatchObject({ code: "tenant_mismatch", leftBehind: { botId: "north-sales", error: { status: 409, code: "tenant_bound" } } });
  expect(stuck.calls.some((call) => call.startsWith("DELETE"))).toBe(false);

  const quiet = provisioning(() => Response.json({ error: "tenant_mismatch" }, { status: 409 }), { keyless: true });
  await expect(quiet.admin.bots.provision(input)).rejects.toMatchObject({ code: "tenant_mismatch", leftBehind: { botId: "north-sales" } });
  expect(quiet.calls.filter((call) => call.endsWith("bot-api false"))).toEqual([]);
});

it("reads, sets and removes a tenant's own limits, and names a tenant that isn't there", async () => {
  const north = { tenant: "north", limits: { monthlyUsd: 50 }, used: { dailyUsd: 1, monthlyUsd: 2, dailyTokens: 3, monthlyTokens: 4 }, reached: false };
  const calls: unknown[] = [];
  const admin = createAdminClient({ endpoint, token, fetch: async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push([init?.method, String(url).slice(endpoint.length), body]);
    if (body?.tenant === "nroth") return Response.json({ error: "unknown_tenant", message: "No bot on this server is installed for nroth." }, { status: 404 });
    return Response.json(body ? { customer: body.limits && north } : { customers: [north] });
  } });
  expect(await admin.usage.limits()).toEqual([north]);
  expect(await admin.usage.setLimits("north", { monthlyUsd: 50 })).toEqual(north);
  expect(await admin.usage.setLimits("north", null)).toBeNull();
  await expect(admin.usage.setLimits("nroth", { monthlyUsd: 50 })).rejects.toMatchObject({ status: 404, code: "unknown_tenant" });
  await expect(admin.usage.setLimits("", { monthlyUsd: 50 })).rejects.toThrow();
  const path = "/api/usage/caps/customers";
  expect(calls).toEqual([["GET", path, undefined], ["PUT", path, { tenant: "north", limits: { monthlyUsd: 50 } }], ["PUT", path, { tenant: "north", limits: null }],
    ["PUT", path, { tenant: "nroth", limits: { monthlyUsd: 50 } }]]);
});

it("reports what every tenant used between two days, with work for no tenant apart and nothing else of the answer", async () => {
  const group = { key: "customer:north", label: "north", turns: 3, input: 900, cachedInput: 100, output: 50, costUsd: 0.5, estimatedUsd: 0.25,
    notBilledUsd: 0.125, unpriced: 1, billableUsd: 1.5, unbillable: 2, barTokens: 850 };
  const other = { key: "customer:", label: "", turns: 1, input: 10, cachedInput: 0, output: 5, costUsd: null, estimatedUsd: null, unpriced: 1, billableUsd: null };
  let billing: { currency: string } | null = { currency: "EUR" };
  const admin = createAdminClient({ endpoint, token, fetch: async (url, init) => {
    expect(String(url)).toBe(endpoint + "/api/usage?from=2026-12-01&to=2026-12-31&groupBy=customer");
    expect(init?.method).toBe("GET");
    return Response.json({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-31T23:59:59.999Z", groups: [group, other], total: group, billing, budget: { spentUsd: 9 }, caps: [] });
  } });
  const december = { from: "2026-12-01", to: "2026-12-31" };
  expect(await admin.usage.tenants(december)).toEqual({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-31T23:59:59.999Z", currency: "EUR", tenants: [
    { tenant: "north", turns: 3, inputTokens: 900, cachedInputTokens: 100, outputTokens: 50, costUsd: 0.5, estimatedUsd: 0.25, notBilledUsd: 0.125, unpricedTurns: 1, billable: 1.5, unbillableTurns: 2 },
    { tenant: null, turns: 1, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, costUsd: null, estimatedUsd: 0, notBilledUsd: 0, unpricedTurns: 1, billable: null, unbillableTurns: 0 },
  ] });
  billing = null;
  expect(await admin.usage.tenants(december)).toMatchObject({ currency: null });
});
