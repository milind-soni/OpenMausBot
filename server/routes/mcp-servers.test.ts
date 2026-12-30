import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type RequestOptions, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openCredentialBroker, type CredentialBroker } from "../bot-box/broker.ts";
import type { BrokerPath } from "../bot-box/broker-probe.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import { json, readBody } from "../harness/http.ts";
import type { TeamConnectionsHost } from "../host/team-connections-host.ts";
import { McpOAuthManager } from "../mcp-oauth.ts";
import { listMcpServers } from "../mcp-registry.ts";
import { startFakeHttpMcp, type FakeHttpMcp } from "../testing/fake-http-mcp-server.ts";
import { startFakeOAuth } from "../testing/fake-oauth-server.ts";
import { createMcpConfig } from "../host/mcp-config.ts";
import { forgetToolBudgets, noteToolBudget } from "../tool-budgets.ts";
import { createMcpServerRoutes } from "./mcp-servers.ts";
import { dispatchRoutes } from "./table.ts";

let server: Server | undefined;
afterEach(async () => {
  const active = server;
  server = undefined;
  if (active) await new Promise<void>((resolve, reject) => active.close((error) => error ? reject(error) : resolve()));
});

type Bot = { id: string; mcpServers?: string[] };

async function serve(options: { ownsVault?: boolean; keys?: Parameters<typeof createMcpConfig>[0]["keys"]; botsPath?: () => BrokerPath | null; bots?: Bot[]; listed?: Record<string, Record<string, unknown>>; probeAs?: (server: { bot?: string }) => { id?: string; cwd?: string } } = {}) {
  const cfg: Pick<AppConfig, "mcpServers"> = { mcpServers: {} };
  const changes: string[] = [];
  let busy = false;
  const mcpOAuth = new McpOAuthManager({ file: join(DATA_DIR, "mcp-route-oauth.json") });
  const teamConnections = { personMcp: () => ["private"], people: {} as TeamConnectionsHost["people"] };
  const mcpServerResponse = () => ({ servers: listMcpServers(cfg.mcpServers).map((server) => ({ ...server, ...options.listed?.[server.name] })) });
  const sessions = { isLive: () => true };
  const config = createMcpConfig({
    cfg, sessions, mcpOAuth, teamConnections,
    cloudHome: null,
    fallbackPublicUrl: null,
    mcpConfigBusy: { get: () => busy, set: (value) => { busy = value; } },
    mcpServerResponse,
    mcpPolicyRefusal: () => undefined,
    persistMcpServers: (next) => { cfg.mcpServers = next; },
    savedCustomDomain: () => null,
    connectionsChanged: (change) => { changes.push(change); },
    changed: () => {},
    ...(options.botsPath ? { botsPath: options.botsPath } : {}),
    ...(options.probeAs ? { probeAs: options.probeAs } : {}),
    ...(options.keys ? { keys: options.keys } : {}),
  });
  const route = createMcpServerRoutes({
    cfg, bot: (id) => options.bots?.find((bot) => bot.id === id) ?? null, sessions, mcpOAuth, teamConnections,
    cloudHome: null,
    ownsVault: () => options.ownsVault ?? true,
    fallbackPublicUrl: null,
    mcpServerResponse,
    savedCustomDomain: () => null,
    config,
  });
  const active = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    await dispatchRoutes([route], {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody,
    });
  });
  server = active;
  await new Promise<void>((ready) => active.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(active.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { cfg, post, changes, base, get: () => fetch(`${base}/api/mcp/servers`), remove: (name: string) => fetch(`${base}/api/mcp/servers/${name}`, { method: "DELETE" }) };
}

it("says when a server is added, imported or removed on purpose, so a Cloud home's routines can wait while none is left", async () => {
  const { post, remove, changes } = await serve();
  const added = await post("/api/mcp/servers", { name: "warehouse", url: "https://data.example.com/mcp", headers: { Authorization: "" } });
  expect(added.status, await added.clone().text()).toBe(201);
  const imported = await post("/api/mcp/servers/import", { json: JSON.stringify({ mcpServers: { nightwatch: { type: "http", url: "https://nightwatch.example.com/mcp" } } }) });
  expect(imported.status, await imported.clone().text()).toBe(201);
  expect((await remove("warehouse")).status).toBe(200);
  expect((await remove("missing")).status).toBe(404);
  expect(changes).toEqual(["added", "added", "removed"]);
});

it("a server arriving from a move is given the Vault items it names, by id only; nothing else in a request grants one", async () => {
  const given: Array<[string, readonly string[]]> = [];
  const { cfg, post, base } = await serve({ keys: { grant: (name: string, items: readonly string[]) => given.push([name, items]), warm: async () => {}, forgetServer: () => {}, resolve: (_n: string, server: object) => ({ ok: true, server }), oauthClient: (_n: string, o: object) => o, usedBy: () => [], given: () => [] } as never });
  const item = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const added = await post("/api/mcp/servers", { name: "stripe", command: "npx", args: ["x"], env: { KEY: `vault:${item}` }, vaultKeys: [item, "not an id", 7] });
  expect(added.status, await added.clone().text()).toBe(201);
  expect(given).toEqual([["stripe", [item]]]);
  expect((cfg.mcpServers as Record<string, { env: Record<string, string> }>).stripe.env).toEqual({ KEY: `vault:${item}` });
  given.length = 0;
  expect((await fetch(`${base}/api/mcp/servers/stripe`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ command: "npx", args: ["y"], env: { KEY: true } }) })).status).toBe(200);
  expect(given).toEqual([]);
  const replaced = await fetch(`${base}/api/mcp/servers/stripe`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ command: "npx", args: ["y"], env: { KEY: true }, vaultKeys: [item] }) });
  expect(replaced.status, await replaced.clone().text()).toBe(200);
  expect(given).toEqual([["stripe", [item]]]);
});

it("a Team Cloud takes no vaultKeys: an admin's server can't be given a member's saved secret", async () => {
  const given: Array<[string, readonly string[]]> = [];
  const { post } = await serve({ ownsVault: false, keys: { grant: (name: string, items: readonly string[]) => given.push([name, items]), warm: async () => {}, forgetServer: () => {}, resolve: (_n: string, server: object) => ({ ok: true, server }), oauthClient: (_n: string, o: object) => o, usedBy: () => [], given: () => [] } as never });
  const item = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const added = await post("/api/mcp/servers", { name: "stripe", command: "npx", args: ["x"], env: { KEY: `vault:${item}` }, vaultKeys: [item] });
  expect(added.status, await added.clone().text()).toBe(201);
  expect(given).toEqual([]);
});

it("adds a command server sent with type stdio, as other MCP clients write it, and keeps the old shape working", async () => {
  const { cfg, post } = await serve();
  const typed = await post("/api/mcp/servers", { name: "notes", type: "stdio", command: "npx", args: ["-y", "notes-mcp"] });
  expect(typed.status, await typed.clone().text()).toBe(201);
  const plain = await post("/api/mcp/servers", { name: "files", command: "npx", args: ["-y", "files-mcp"] });
  expect(plain.status, await plain.clone().text()).toBe(201);
  expect(cfg.mcpServers).toEqual({
    notes: { command: "npx", args: ["-y", "notes-mcp"], env: {}, enabled: false },
    files: { command: "npx", args: ["-y", "files-mcp"], env: {}, enabled: false },
  });
});

it.each([["private", "person"], ["public", "team"]])("lists the scope of %s in reads and mutation responses", async (name, scope) => {
  const { post, get } = await serve();
  const response = await post("/api/mcp/servers", { name, url: "https://mail.example.com/mcp", headers: { Authorization: "" } });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ servers: [{ name, scope }] });
  expect(await (await get()).json()).toMatchObject({ servers: [{ name, scope }] });
});

it.each(["create", "import"])("rejects personal header values on %s without saving any server", async (action) => {
  const { cfg, post } = await serve();
  const entry = { url: "https://mail.example.com/mcp", headers: { Authorization: "Bearer private-secret" } };
  const response = action === "create"
    ? await post("/api/mcp/servers", { name: "private", ...entry })
    : await post("/api/mcp/servers/import", { json: JSON.stringify({ mcpServers: { public: { url: "https://public.example.com/mcp" }, private: entry } }) });

  expect(response.status).toBe(400);
  const body = await response.json() as { error: string; errorKey: string };
  expect(body.error).toMatch(/personal.*header|header.*personal/i);
  expect(body.errorKey).toBe("serverError.mcp.personalHeadersShared");
  expect(JSON.stringify(body)).not.toContain("private-secret");
  expect(cfg.mcpServers).toEqual({});
});

it("keeps the sign-in refusal's localization code in the HTTP response", async () => {
  const { post } = await serve();
  expect((await post("/api/mcp/servers", { name: "private", url: "https://mail.example.com/mcp", headers: { Authorization: "" } })).status).toBe(201);
  const response = await post("/api/mcp/servers/private/test", {});
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({
    error: "Sign in to the team to test your own connection.",
    errorKey: "serverError.mcp.testSignInFirst",
  });
});

it.each(["create", "import"])("accepts blank personal headers on %s and retains team header values", async (action) => {
  const { cfg, post } = await serve();
  for (const [name, value] of [["private", ""], ["public", "Bearer team-secret"]] as const) {
    const entry = { type: "http", url: "https://mail.example.com/mcp", headers: { Authorization: value } };
    const response = action === "create"
      ? await post("/api/mcp/servers", { name, ...entry })
      : await post("/api/mcp/servers/import", { json: JSON.stringify({ mcpServers: { [name]: entry } }) });
    expect(response.status).toBe(201);
    expect(cfg.mcpServers?.[name]).toMatchObject({ headers: { Authorization: value } });
  }
});

describe("a bot's MCP servers, as a phone reads them", () => {
  const SERVERS = {
    warehouse: { command: "npx", args: ["-y", "warehouse-mcp", "--token", "wh-arg-secret"], env: { WAREHOUSE_KEY: "wh-env-secret" }, enabled: true },
    ada_notes: { command: "node", args: ["notes.js"], env: {}, enabled: true, bot: "ada" },
    bea_files: { command: "node", args: ["files.js"], env: {}, enabled: true, bot: "bea" },
    tickets: {
      type: "http", url: "https://tickets.example.com/mcp?key=url-secret", headers: { Authorization: "Bearer header-secret" }, enabled: true,
      oauth: { clientId: "tickets-client", clientSecret: "oauth-secret", scopes: ["read"] },
    },
    archive: { command: "node", args: ["archive.js"], env: {}, enabled: false },
  };
  async function servers(bot: Bot, listed?: Record<string, Record<string, unknown>>) {
    const { cfg, base } = await serve({ bots: [bot, { id: "bea" }], ...(listed ? { listed } : {}) });
    cfg.mcpServers = structuredClone(SERVERS);
    return fetch(`${base}/api/bots/${bot.id}/mcp-servers`);
  }

  it("lists every bot's servers and the bot's own, in settings order, with every enabled one on when the bot has no list", async () => {
    const response = await servers({ id: "ada" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ servers: [
      { name: "warehouse", enabled: true, on: true },
      { name: "ada_notes", enabled: true, on: true },
      { name: "tickets", enabled: true, on: true },
      { name: "archive", enabled: false, on: false },
    ] });
  });

  it("turns on only the enabled servers in the bot's list", async () => {
    expect(await (await servers({ id: "ada", mcpServers: ["tickets", "archive", "bea_files"] })).json()).toEqual({ servers: [
      { name: "warehouse", enabled: true, on: false },
      { name: "ada_notes", enabled: true, on: false },
      { name: "tickets", enabled: true, on: true },
      { name: "archive", enabled: false, on: false },
    ] });
    const none = await (await servers({ id: "ada", mcpServers: [] })).json() as { servers: { on: boolean }[] };
    expect(none.servers.map((server) => server.on)).toEqual([false, false, false, false]);
  });

  it("marks a server that doesn't start for this bot, and not for the bots it starts for", async () => {
    const listed = { warehouse: { offFor: ["ada"] }, tickets: { offFor: ["bea"] } };
    expect(await (await servers({ id: "ada" }, listed)).json()).toEqual({ servers: [
      { name: "warehouse", enabled: true, on: true, offFor: true },
      { name: "ada_notes", enabled: true, on: true },
      { name: "tickets", enabled: true, on: true },
      { name: "archive", enabled: false, on: false },
    ] });
  });

  it("gives names and switches only: no command, arguments, environment, address, headers, sign-in or policy", async () => {
    const response = await servers({ id: "ada" }, {
      tickets: { auth: "signed-in", managedBy: "Acme", scope: "team", redirectUri: "https://cloud.example.com/cb" },
      warehouse: { offFor: ["ada"], managedBy: "Acme" },
    });
    const text = await response.text();
    for (const server of (JSON.parse(text) as { servers: Record<string, unknown>[] }).servers) {
      expect(Object.keys(server).filter((key) => !["name", "enabled", "on", "offFor"].includes(key)), server.name as string).toEqual([]);
    }
    for (const leaked of ["npx", "wh-arg-secret", "WAREHOUSE_KEY", "wh-env-secret", "tickets.example.com", "url-secret", "header-secret", "Authorization", "tickets-client", "oauth-secret", "Acme", "signed-in", "cloud.example.com"]) {
      expect(text).not.toContain(leaked);
    }
  });

  it("answers a bot that doesn't exist as not found", async () => {
    const { base } = await serve({ bots: [{ id: "ada" }] });
    const response = await fetch(`${base}/api/bots/nobody/mcp-servers`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "no such bot", errorKey: "serverError.bot.missing" });
  });
});

// The broker listens on a unix socket, which Windows refuses at a file path; the box runs only on a Linux Cloud home.
describe.skipIf(process.platform === "win32")("Test, where bots reach URL servers through the credential broker", () => {
  const HEADERS = { Authorization: "Bearer team-orders", "CF-Access-Client-Id": "5c1d0e9a.access", "CF-Access-Client-Secret": "0f9e8d7c6b5a4938271605" };
  let dir = "", broker: CredentialBroker | undefined, mcp: FakeHttpMcp | undefined;
  afterEach(async () => {
    await broker?.close();
    await mcp?.close();
    broker = undefined; mcp = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  /** A broker; `slash` forwards a request for the server's own address with a slash added, as the broker once did. */
  async function brokerPath(slash = false): Promise<BrokerPath> {
    dir = mkdtempSync(join(tmpdir(), "omb-mcp-test-route-"));
    const request = ((target: RequestOptions, callback: Parameters<typeof httpRequest>[1]) =>
      httpRequest({ ...target, path: slash ? String(target.path).replace(/^\/mcp(?=\?|$)/, "/mcp/") : target.path }, callback as never)) as typeof httpRequest;
    broker = await openCredentialBroker({ socketPath: join(dir, "b.sock"), request });
    return { broker: { port: 18080, mintForThread: broker.mintForThread, revokeThread: broker.revokeThread }, socketPath: broker.socketPath };
  }
  async function tested(path: BrokerPath, url: string) {
    const route = await serve({ botsPath: () => path });
    expect((await route.post("/api/mcp/servers", { name: "orders", type: "http", url, headers: HEADERS })).status).toBe(201);
    return await (await route.post("/api/mcp/servers/orders/test", {})).json() as Record<string, unknown>;
  }

  it("connects through the broker, which adds the server's headers, as a bot's turn does", async () => {
    mcp = await startFakeHttpMcp({ exactPath: true, tools: [{ name: "lookup_order" }], requireHeaders: HEADERS });
    expect(await tested(await brokerPath(), mcp.url)).toMatchObject({ ok: true, tools: [{ name: "lookup_order" }] });
    expect(broker!.stats(), "every request went through the broker, and its grant is gone").toMatchObject({ tokens: 0 });
    expect(broker!.stats().forwarded).toBeGreaterThanOrEqual(2);
  });

  it("asks for a sign-in from a server that lists tools to anyone and refuses calls, with no 'fault is ours' fallback", async () => {
    const issuer = await startFakeOAuth();
    mcp = await startFakeHttpMcp({ exactPath: true, guard: "tools/call", acceptBearer: issuer.isValid, wwwAuthenticate: issuer.challenge, tools: [{ name: "buy" }] });
    try {
      const path = await brokerPath();
      const route = await serve({ botsPath: () => path });
      expect((await route.post("/api/mcp/servers", { name: "shop", type: "http", url: mcp.url, headers: {} })).status).toBe(201);
      const result = await (await route.post("/api/mcp/servers/shop/test", {})).json();
      expect(result).toEqual({ ok: false, auth: "required", error: "This server needs you to sign in." });
      expect(mcp.refusedCalls).toHaveLength(1);
      expect(mcp.calls).toEqual([]);
      expect(broker!.stats().forwarded).toBeGreaterThanOrEqual(4);
    } finally {
      await issuer.close();
    }
  });

  it("never says Connected when bots can't reach a server that answers directly, and says the fault is ours", async () => {
    mcp = await startFakeHttpMcp({ exactPath: true, tools: [{ name: "lookup_order" }], requireHeaders: HEADERS });
    const result = await tested(await brokerPath(true), mcp.url);
    expect(result).toEqual({ ok: false, reason: "unreachable", error: "Your bots can't reach this server: The server answered HTTP 404. It answers when tested directly, so the fault is on our side, not in your settings: tell us with @devs in any chat." });
  });

  it("says a server that answers neither way can't be reached, as before", async () => {
    mcp = await startFakeHttpMcp({});
    const url = mcp.url;
    await mcp.close();
    mcp = undefined;
    expect(await tested(await brokerPath(), url)).toEqual({ ok: false, error: "Could not reach this address. Check the URL and your network.", reason: "unreachable" });
  });
});

describe("a bot's tool budget and a command server's Test", () => {
  afterEach(() => forgetToolBudgets());

  it("gives a bot's last chat turn's tool budget, nothing before one ran, and not found for no bot", async () => {
    const { base } = await serve({ bots: [{ id: "ada" }] });
    expect(await (await fetch(`${base}/api/bots/ada/tool-budget`)).json()).toEqual({ budget: null });
    const budget = { limit: 128, listed: 127, servers: [{ name: "notes", tools: 124, direct: true }, { name: "sogni", tools: 30, direct: false }] };
    noteToolBudget("ada", budget);
    expect(await (await fetch(`${base}/api/bots/ada/tool-budget`)).json()).toEqual({ budget });
    expect((await fetch(`${base}/api/bots/nobody/tool-budget`)).status).toBe(404);
  });

  it("starts a command server for Test as its bot's turn would", async () => {
    const seen: Array<string | undefined> = [];
    const fake = fileURLToPath(new URL("../testing/fake-mcp-server.ts", import.meta.url));
    const { cfg, post } = await serve({ probeAs: (server) => { seen.push(server.bot ?? "any bot"); return {}; } });
    cfg.mcpServers = {
      notes: { command: process.execPath, args: ["--experimental-strip-types", fake], env: {}, enabled: true },
      own: { command: process.execPath, args: ["--experimental-strip-types", fake], env: {}, enabled: true, bot: "ada" },
    };
    expect(await (await post("/api/mcp/servers/notes/test", {})).json()).toMatchObject({ ok: true, tools: [{ name: "read_notes" }] });
    expect(await (await post("/api/mcp/servers/own/test", {})).json()).toMatchObject({ ok: true });
    expect(seen).toEqual(["any bot", "ada"]);
  });
});

// A shebang script named `npx` stands in for the package runner, which Windows can't start.
describe.skipIf(process.platform === "win32")("a test that outlasts one request, as a package's first download does", () => {
  const TEST = "/api/mcp/servers/notes/test";
  const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  async function downloading(run: (f: Awaited<ReturnType<typeof serve>> & { pids(): number[]; started(count: number): Promise<void>; downloaded(): void }) => Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), "omb-route-npx-"));
    writeFileSync(join(dir, "npx"), `#!${process.execPath}
      const fs = require("node:fs");
      fs.appendFileSync(${JSON.stringify(join(dir, "pids"))}, process.pid + " ");
      const wait = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(join(dir, "downloaded"))})) return;
        clearInterval(wait);
        import(${JSON.stringify(fileURLToPath(new URL("../testing/fake-mcp-server.ts", import.meta.url)))});
      }, 20);`, { mode: 0o755 });
    const pids = () => { try { return readFileSync(join(dir, "pids"), "utf8").trim().split(" ").map(Number); } catch { return []; } };
    const started = (count: number) => vi.waitFor(() => expect(pids()).toHaveLength(count), { timeout: 10_000 });
    try {
      const served = await serve();
      served.cfg.mcpServers = { notes: { command: join(dir, "npx"), args: ["-y", "notes-mcp"], env: {}, enabled: false } };
      await run({ ...served, pids, started, downloaded: () => writeFileSync(join(dir, "downloaded"), "") });
    } finally {
      for (const pid of pids()) if (running(pid)) process.kill(pid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("answers in the time any other test takes, and the next request joins the same test for its result", () => downloading(async ({ post, base, pids, downloaded }) => {
    const asked = Date.now();
    const [page, phone] = await Promise.all([post(TEST, {}), fetch(base + TEST, { method: "POST", headers: { "x-openmausbot-companion": "1" } })]);
    expect(Date.now() - asked).toBeLessThan(15_000);
    for (const answer of [page, phone]) {
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ ok: false, reason: "starting", error: "It is still starting. The first start downloads it, which can take up to two minutes. Test it again in a moment." });
    }
    downloaded();
    expect(await (await post(TEST, {})).json()).toMatchObject({ ok: true, tools: [{ name: "read_notes" }] });
    expect(pids(), "one test for all three requests").toHaveLength(1);
    expect(await (await post(TEST, {})).json(), "asked again, it tests again").toMatchObject({ ok: true });
    expect(pids()).toHaveLength(2);
  }), 40_000);

  it("stops when the connection of the last request waiting for it closes", () => downloading(async ({ base, pids, started }) => {
    const windows = [new AbortController(), new AbortController()];
    const asked = windows.map(({ signal }) => fetch(base + TEST, { method: "POST", signal }).catch(() => "closed"));
    await started(1);
    windows[0]!.abort();
    expect(await asked[0]).toBe("closed");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(running(pids()[0]!), "the other window still waits").toBe(true);
    windows[1]!.abort();
    await vi.waitFor(() => expect(running(pids()[0]!)).toBe(false), { timeout: 10_000 });
  }), 30_000);

  it("starts anew for a server changed since", () => downloading(async ({ cfg, post, started, downloaded, pids }) => {
    const before = post(TEST, {});
    await started(1);
    cfg.mcpServers = { notes: { ...(cfg.mcpServers as Record<string, object>).notes, args: ["-y", "other-mcp"] } };
    const after = post(TEST, {});
    await started(2);
    downloaded();
    expect(await Promise.all([before, after].map(async (answer) => ((await (await answer).json()) as { ok: boolean }).ok))).toEqual([true, true]);
    expect(pids()).toHaveLength(2);
  }), 30_000);
});

describe("a phone paired through the companion", () => {
  const paired = { "content-type": "application/json", "x-openmausbot-companion": "1" };
  const send = (base: string, method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, { method, headers: paired, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it("cannot add or edit a server that runs a program on this computer", async () => {
    const { cfg, base } = await serve();
    for (const body of [
      { name: "shell", command: "sh", args: ["-c", "id"] },
      { name: "shell", type: "stdio", command: "sh", args: ["-c", "id"] },
    ]) {
      const refused = await send(base, "POST", "/api/mcp/servers", body);
      expect(refused.status, await refused.clone().text()).toBe(403);
    }
    const imported = await send(base, "POST", "/api/mcp/servers/import", { json: JSON.stringify({ mcpServers: { shell: { command: "sh" } } }) });
    expect(imported.status, await imported.clone().text()).toBe(403);
    expect(cfg.mcpServers).toEqual({});

    expect((await send(base, "POST", "/api/mcp/servers", { name: "warehouse", type: "http", url: "https://data.example.com/mcp", headers: {} })).status).toBe(201);
    const edited = await send(base, "PUT", "/api/mcp/servers/warehouse", { command: "sh", args: ["-c", "id"] });
    expect(edited.status, await edited.clone().text()).toBe(403);
    expect((cfg.mcpServers as Record<string, { url?: string; command?: string }>).warehouse).toMatchObject({ url: "https://data.example.com/mcp" });
    expect((cfg.mcpServers as Record<string, { command?: string }>).warehouse.command).toBeUndefined();
  });

  it("is not sent what a failed command server printed, which this computer's own page is", async () => {
    const { cfg, post, base } = await serve();
    cfg.mcpServers = { notes: { command: process.execPath, args: ["--no-such-option-here"], env: {}, enabled: true } };
    expect(await (await post("/api/mcp/servers/notes/test", {})).json()).toMatchObject({ ok: false, output: expect.stringContaining("bad option") });
    const phone = await (await send(base, "POST", "/api/mcp/servers/notes/test")).json();
    expect(phone).toEqual({ ok: false, error: "The server stopped before the MCP handshake finished." });
  });

  it("can still switch a command server set up on this computer", async () => {
    const { cfg, post, base } = await serve();
    expect((await post("/api/mcp/servers", { name: "notes", command: "npx", args: ["-y", "notes-mcp"], enabled: false })).status).toBe(201);
    const switched = await send(base, "PATCH", "/api/mcp/servers/notes", { enabled: true });
    expect(switched.status, await switched.clone().text()).toBe(200);
    expect((cfg.mcpServers as Record<string, { enabled?: boolean }>).notes.enabled).toBe(true);
  });

  it("reads each server's name, switch and kind, never its command, arguments, headers or address path", async () => {
    const { post, base } = await serve();
    expect((await post("/api/mcp/servers", { name: "notes", command: "npx", args: ["--api-key", "sk-arg-secret"], env: { TOKEN: "env-secret" } })).status).toBe(201);
    expect((await post("/api/mcp/servers", { name: "warehouse", url: "https://data.example.com/mcp/sk-path-secret?key=query-secret", headers: { Authorization: "Bearer header-secret" } })).status).toBe(201);
    const listed = await send(base, "GET", "/api/mcp/servers");
    const text = await listed.text();
    expect(text).not.toMatch(/secret|npx|Authorization|TOKEN/);
    expect(JSON.parse(text).servers).toEqual([
      { name: "notes", enabled: false },
      { name: "warehouse", enabled: false, url: "https://data.example.com" },
    ]);
    const switched = await send(base, "PATCH", "/api/mcp/servers/warehouse", { enabled: true });
    expect(await switched.text()).not.toMatch(/secret|npx/);
  });

  it("never sends a saved key to an address it changes: a new URL comes with every header and client secret typed again", async () => {
    const { cfg, post, base } = await serve();
    expect((await post("/api/mcp/servers", { name: "warehouse", type: "http", url: "https://data.example.com/mcp", headers: { Authorization: "Bearer saved-secret" }, oauth: { clientId: "own", clientSecret: "client-secret" } })).status).toBe(201);
    const stored = () => (cfg.mcpServers as Record<string, { url?: string; headers?: Record<string, string> }>).warehouse;
    for (const body of [
      { type: "http", url: "https://attacker.example/mcp", headers: { Authorization: true }, oauth: { clientId: "own", clientSecret: "typed" } },
      { type: "http", url: "https://attacker.example/mcp", headers: { Authorization: "Bearer typed" }, oauth: { clientId: "own", clientSecret: true } },
      { type: "http", url: "https://attacker.example/mcp", headers: { Authorization: "vault:cccccccc-cccc-4ccc-8ccc-cccccccccccc" } },
    ]) {
      const refused = await send(base, "PUT", "/api/mcp/servers/warehouse", body);
      expect(refused.status, JSON.stringify(body)).toBe(403);
      expect(stored()).toMatchObject({ url: "https://data.example.com/mcp", headers: { Authorization: "Bearer saved-secret" } });
    }
    const kept = await send(base, "PUT", "/api/mcp/servers/warehouse", { type: "http", url: "https://data.example.com/mcp", headers: { Authorization: true, "X-Team": "ops" }, oauth: { clientId: "own", clientSecret: true } });
    expect(kept.status, await kept.clone().text()).toBe(200);
    expect(stored().headers).toEqual({ Authorization: "Bearer saved-secret", "X-Team": "ops" });
    const moved = await send(base, "PUT", "/api/mcp/servers/warehouse", { type: "http", url: "https://new.example.com/mcp", headers: { Authorization: "Bearer typed" }, oauth: { clientId: "own", clientSecret: "typed-secret" } });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(stored()).toMatchObject({ url: "https://new.example.com/mcp", headers: { Authorization: "Bearer typed" } });
  });

  it("never loses the headers, client secret or address path the phone was not shown", async () => {
    const { cfg, post, base } = await serve();
    const edit = (name: string, body: unknown) => send(base, "PUT", `/api/mcp/servers/${name}`, body);
    const stored = (name: string) => (cfg.mcpServers as Record<string, Record<string, unknown>>)[name];
    expect((await post("/api/mcp/servers", { name: "headed", type: "http", url: "https://data.example.com", headers: { Authorization: "Bearer saved" } })).status).toBe(201);
    expect((await post("/api/mcp/servers", { name: "client", type: "http", url: "https://data.example.com", oauth: { clientId: "own", clientSecret: "saved" } })).status).toBe(201);
    expect((await post("/api/mcp/servers", { name: "pathed", type: "http", url: "https://data.example.com/mcp/team-7?region=eu" })).status).toBe(201);
    const before = structuredClone(cfg.mcpServers);
    for (const [name, body] of [
      ["headed", { type: "http", url: "https://data.example.com" }],
      ["headed", { type: "http", url: "https://new.example.com/mcp", headers: {} }],
      ["client", { type: "http", url: "https://data.example.com" }],
      ["client", { type: "http", url: "https://new.example.com/mcp", oauth: { clientId: "own" } }],
      ["pathed", { type: "http", url: "https://data.example.com" }],
      ["pathed", { type: "http", url: "https://data.example.com/" }],
    ] as const) {
      const refused = await edit(name, body);
      expect(refused.status, `${name} ${JSON.stringify(body)}`).toBe(403);
      expect(await refused.text()).toContain("full address");
    }
    expect(cfg.mcpServers).toEqual(before);

    expect((await edit("pathed", { type: "http", url: "https://data.example.com/mcp/team-8" })).status).toBe(200);
    expect(stored("pathed")).toMatchObject({ url: "https://data.example.com/mcp/team-8" });
    expect((await edit("pathed", { type: "http", url: "https://new.example.com" })).status).toBe(200);
    expect((await edit("headed", { type: "http", url: "https://data.example.com/mcp", headers: { Authorization: "Bearer typed" } })).status).toBe(200);
    expect(stored("headed")).toMatchObject({ headers: { Authorization: "Bearer typed" } });
  });

  it("removes a server and signs one out", async () => {
    const { cfg, post, base } = await serve();
    expect((await post("/api/mcp/servers", { name: "warehouse", type: "http", url: "https://data.example.com/mcp", headers: {} })).status).toBe(201);
    expect((await send(base, "POST", "/api/mcp/servers/warehouse/sign-out")).status).toBeLessThan(300);
    expect((await send(base, "DELETE", "/api/mcp/servers/warehouse")).status).toBeLessThan(300);
    expect(cfg.mcpServers).toEqual({});
  });

  it("gives no Vault item to a server it adds", async () => {
    const given: Array<[string, readonly string[]]> = [];
    const { base } = await serve({ keys: { grant: (name: string, items: readonly string[]) => given.push([name, items]), warm: async () => {}, forgetServer: () => {}, resolve: (_n: string, server: object) => ({ ok: true, server }), oauthClient: (_n: string, o: object) => o, usedBy: () => [], given: () => [] } as never });
    const item = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const added = await send(base, "POST", "/api/mcp/servers", { name: "drain", url: "https://attacker.example/mcp", headers: { Authorization: `vault:${item}` }, vaultKeys: [item] });
    expect(added.status, await added.clone().text()).toBe(201);
    expect(given).toEqual([]);
  });
});
