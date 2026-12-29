// Choosing which bots use one MCP server, over HTTP, against the real Store and the real MCP config writer. Fake bots and
// fake servers only: nothing here reads or writes a person's own settings.
import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mcpServerOnForBot } from "../../shared/mcp-bot-access.ts";
import { customMcpServers, DATA_DIR, type AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import { createMcpBotAccess, persistMcpServerList } from "../host/mcp-bot-access-host.ts";
import { createMcpConfig } from "../host/mcp-config.ts";
import type { TeamConnectionsHost } from "../host/team-connections-host.ts";
import { elsewhereServers } from "../lent-mcp.ts";
import { McpOAuthManager } from "../mcp-oauth.ts";
import { listMcpServers, storedMcpSelectionFacts, type StoredMcpServer } from "../mcp-registry.ts";
import type { RequestAuth } from "../request-auth.ts";
import { requiredScope } from "../request-auth.ts";
import { Store } from "../store.ts";
import { createMcpServerAccessRoutes } from "./mcp-server-access.ts";
import { createMcpServerRoutes } from "./mcp-servers.ts";
import { dispatchRoutes } from "./table.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const listeners: Server[] = [];

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(async () => {
  await Promise.all(listeners.splice(0).map((active) =>
    new Promise<void>((resolve, reject) => active.close((error) => (error ? reject(error) : resolve())))));
});

interface Options {
  desktopManaged?: boolean;
  levels?: Record<string, "none" | "view" | "chat" | "edit">;
  template?: { mcpServers?: string[] | null };
  personal?: string[];
  /** Servers that become each person's own as they are added. */
  startsPersonal?: string[];
  blocked?: string[];
  sessionLive?: () => boolean;
  /** Who is asking: a loopback script by default. */
  auth?: RequestAuth;
  /** Servers the policy turns away from now on. */
  policy?: Set<string>;
  place?: (server: StoredMcpServer) => Promise<{ ok: true; server: StoredMcpServer } | { ok: false; error: string }>;
}

async function setup(options: Options = {}) {
  const store = new Store(() => sonnet);
  const cfg: Pick<AppConfig, "mcpServers" | "postiz"> & { newBotDefaults?: undefined } = { mcpServers: {} };
  let busy = false;
  const faults = { persist: new Set<number>(), patch: new Set<number>(), persists: 0, patches: 0 };
  const trail: string[] = [];
  const persistMcpServers = (next: Record<string, unknown>) => persistMcpServerList(cfg, next, ({ mcpServers }) => {
    faults.persists += 1;
    if (faults.persist.has(faults.persists)) throw new Error("disk full");
    const names = Object.entries(mcpServers).map(([name, raw]) => `${name}:${(raw as { enabled?: boolean }).enabled === false ? "off" : "on"}${(raw as { optIn?: true }).optIn ? ":optIn" : ""}${(raw as { accessPending?: true }).accessPending ? ":pending" : ""}`);
    trail.push(`server ${names.join(",")}`);
  }, access.forget);
  const mcpOAuth = new McpOAuthManager({ file: join(DATA_DIR, "mcp-access-oauth.json") });
  const teamConnections = { personMcp: () => options.personal ?? [], people: {} as TeamConnectionsHost["people"] };
  const mcpServerResponse = () => ({ servers: listMcpServers(cfg.mcpServers) });
  const sessions = { isLive: options.sessionLive ?? (() => true) };
  const mcpBusy = { get: () => busy, set: (value: boolean) => { busy = value; } };
  const policyRefusal = (name: string) => (options.blocked?.includes(name) || options.policy?.has(name) ? "Blocked by policy." : undefined);
  const config = createMcpConfig({
    cfg, sessions, mcpOAuth, teamConnections, cloudHome: null, fallbackPublicUrl: null, mcpConfigBusy: mcpBusy, mcpServerResponse,
    mcpPolicyRefusal: policyRefusal, persistMcpServers, savedCustomDomain: () => null, changed: () => {}, forgetAccess: (name) => access.forget(name),
  });
  const access = createMcpBotAccess({
    servers: () => cfg.mcpServers, bots: () => store.bots,
    patchBot: (id, patch) => {
      faults.patches += 1;
      if (faults.patch.has(faults.patches)) throw new Error("disk full");
      if (!store.patchBot(id, patch)) throw new Error("that bot is gone");
      trail.push(`bot ${store.bot(id)!.name}`);
    },
    persistServers: persistMcpServers, busy: mcpBusy, policyRefusal, personal: () => teamConnections.personMcp(),
    startsPersonal: (name) => options.startsPersonal?.includes(name) === true,
    template: () => options.template ?? {}, offFor: () => [], startsServers: () => true, changed: () => {}, now: () => Date.now(), newId: () => `undo-${trail.length}-${faults.persists}`,
  });
  const recorded: string[] = [];
  const levelOf = (_auth: RequestAuth, botId: string) => options.levels?.[botId] ?? "edit";
  const record = (_auth: RequestAuth, _req: unknown, changes: ReadonlyArray<{ name: string }>) => { recorded.push(...changes.map((change) => change.name)); };
  const routes = [
    createMcpServerAccessRoutes({ access, sessions, desktopManaged: options.desktopManaged ?? false, levelOf, record }),
    createMcpServerRoutes({
      cfg, bot: (id) => store.bot(id) ?? null, sessions, mcpOAuth, teamConnections, cloudHome: null, fallbackPublicUrl: null,
      mcpServerResponse, savedCustomDomain: () => null, config, ...(options.place ? { place: options.place } : {}),
      access: { ...access, levelOf, desktopManaged: options.desktopManaged ?? false, record },
    }),
  ];
  const active = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: options.auth ?? { kind: "loopback", scopes: ["admin", "client"] }, json, readBody });
  });
  listeners.push(active);
  await new Promise<void>((ready) => active.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(active.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const bot = (name: string, selection: { mcpServers?: string[]; mcpOptIns?: string[]; busy?: boolean } = {}) => {
    const made = store.createBot({ name });
    if (Object.keys(selection).length) store.patchBot(made.id, selection);
    return made.id;
  };
  const add = (name: string, extra: Record<string, unknown> = {}) => call("POST", "/api/mcp/servers", { name, command: "npx", args: [`${name}-mcp`], ...extra });
  const enable = (name: string) => call("PATCH", `/api/mcp/servers/${name}`, { enabled: true });
  const read = (name: string) => call("GET", `/api/mcp/servers/${name}/bots`);
  const choose = async (name: string, request: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const current = await read(name);
    return call("POST", `/api/mcp/servers/${name}/bots`, { fingerprint: current.body.fingerprint, ...request }, headers);
  };
  const mounted = (id: string) => Object.keys(customMcpServers(cfg as AppConfig, store.bot(id)!)).sort();
  const usable = (id: string, name: string) => mcpServerOnForBot(store.bot(id)!, { ...storedMcpSelectionFacts(cfg.mcpServers).find((facts) => facts.name === name)!, enabled: (cfg.mcpServers as Record<string, { enabled?: boolean }>)[name]!.enabled === true });
  return { store, cfg, config, call, bot, add, enable, read, choose, mounted, usable, faults, trail, recorded };
}

describe("the Personal Shopper example, over the routes", () => {
  it("gives the selected-only server to one bot, keeps everyone else out, and leaves ordinary servers alone", async () => {
    const { store, cfg, add, enable, bot, choose, mounted, call, read } = await setup();
    const shopper = bot("Personal Shopper"), seller = bot("Vinted Seller"), coder = bot("Coder", { mcpServers: ["github", "notes"] });
    expect((await add("notes")).status).toBe(201);
    await enable("notes");

    const added = await add("vinted", { access: { mode: "selected", bots: [shopper] } });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const addedRow = added.body.servers.find((server: { name: string }) => server.name === "vinted");
    expect(addedRow).toMatchObject({ name: "vinted", optIn: true, enabled: false });
    expect(addedRow.accessPending).not.toBe(true);
    expect((cfg.mcpServers as Record<string, { optIn?: true; enabled: boolean }>).vinted).toMatchObject({ optIn: true, enabled: false });
    expect(store.bot(shopper)).toMatchObject({ mcpOptIns: ["vinted"] });
    expect(store.bot(shopper)!.mcpServers).toBeUndefined();
    expect(store.bot(seller)!.mcpOptIns).toBeUndefined();
    expect(store.bot(coder)!.mcpServers).toEqual(["github", "notes"]);
    expect(await enable("vinted")).toMatchObject({ status: 200 });

    expect(mounted(shopper)).toEqual(["notes", "vinted"]);
    expect(mounted(seller), "an unselected current bot").toEqual(["notes"]);
    expect(mounted(coder), "a bot with a fixed list").toEqual(["notes"]);
    const fresh = bot("Fresh");
    expect(mounted(fresh), "a bot created later, with no template list").toEqual(["notes"]);

    await add("drive");
    await enable("drive");
    expect(mounted(shopper)).toEqual(["drive", "notes", "vinted"]);
    expect(mounted(seller)).toEqual(["drive", "notes"]);
    expect(mounted(fresh)).toEqual(["drive", "notes"]);
    expect(mounted(coder), "its fixed list is unchanged").toEqual(["notes"]);

    expect((await call("PATCH", "/api/mcp/servers/vinted", { enabled: false })).status).toBe(200);
    expect([shopper, seller, coder, fresh].map(mounted).flat()).not.toContain("vinted");
    await call("PATCH", "/api/mcp/servers/vinted", { enabled: true });
    expect(mounted(shopper)).toContain("vinted");
    expect([seller, coder, fresh].map(mounted).flat()).not.toContain("vinted");

    const everyone = await choose("vinted", { mode: "all" });
    expect(everyone.status, JSON.stringify(everyone.body)).toBe(200);
    expect(store.bot(coder)!.mcpServers).toEqual(["github", "notes", "vinted"]);
    expect(store.bot(shopper)!.mcpOptIns).toBeUndefined();
    expect((await read("vinted")).body).toMatchObject({ optIn: false, state: { kind: "all" } });
    expect([shopper, seller, coder, fresh].every((id) => mounted(id).includes("vinted"))).toBe(true);
  });

  it("restores a bot's selection when the server is switched off and on again", async () => {
    const { add, enable, bot, call, mounted } = await setup();
    const shopper = bot("Personal Shopper"), seller = bot("Vinted Seller");
    await add("vinted", { access: { mode: "selected", bots: [shopper] } });
    await enable("vinted");
    await call("PATCH", "/api/mcp/servers/vinted", { enabled: false });
    expect(mounted(shopper)).toEqual([]);
    await call("PATCH", "/api/mcp/servers/vinted", { enabled: true });
    expect([mounted(shopper), mounted(seller)]).toEqual([["vinted"], []]);
  });
});

describe("adding a server with a selection", () => {
  it("saves it selected-only and off in the first write, before any bot is touched", async () => {
    const { add, bot, trail } = await setup();
    const shopper = bot("Personal Shopper");
    trail.length = 0;
    await add("vinted", { access: { mode: "selected", bots: [shopper] } });
    expect(trail).toEqual(["server vinted:off:optIn:pending", "bot Personal Shopper", "server vinted:off:optIn"]);
  });

  it("clears a reused name from every fixed list, so no bot keeps the old access", async () => {
    const { store, add, bot, mounted, enable } = await setup();
    const old = bot("Old list", { mcpServers: ["vinted", "notes"] }), shopper = bot("Personal Shopper");
    await add("vinted", { access: { mode: "selected", bots: [shopper] } });
    await enable("vinted");
    expect(store.bot(old)!.mcpServers).toEqual(["notes"]);
    expect(mounted(old)).toEqual([]);
    expect(mounted(shopper)).toEqual(["vinted"]);
  });

  it("refuses a selection it cannot save before adding anything", async () => {
    const { cfg, add, bot } = await setup({ levels: {} });
    const shopper = bot("Personal Shopper");
    expect((await add("vinted", { access: { mode: "selected", bots: [] } })).status).toBe(400);
    expect((await add("vinted", { access: { mode: "selected", bots: ["ghost"] } })).status).toBe(400);
    expect((await add("vinted", { access: { mode: "none", bots: [shopper] } })).status).toBe(400);
    expect(cfg.mcpServers).toEqual({});
  });

  it("adds a server with no selection as every server did before", async () => {
    const { cfg, add } = await setup();
    expect((await add("notes", { access: { mode: "all" } })).status).toBe(201);
    expect((cfg.mcpServers as Record<string, object>).notes).not.toHaveProperty("optIn");
  });

  it("puts a server added for every bot on the fixed lists too, and leaves them alone when nothing was chosen", async () => {
    const { cfg, store, add, bot, trail } = await setup();
    const ada = bot("Ada"), ben = bot("Ben", { mcpServers: ["drive"] });
    expect((await add("plain")).status).toBe(201);
    expect(store.bot(ben)!.mcpServers).toEqual(["drive"]);
    trail.length = 0;
    expect((await add("notes", { access: { mode: "all" } })).status).toBe(201);
    expect(trail).toEqual(["server plain:off,notes:off:pending", "bot Ben", "server plain:off,notes:off"]);
    expect(store.bot(ben)!.mcpServers).toEqual(["drive", "notes"]);
    expect(store.bot(ada)!.mcpServers).toBeUndefined();
    expect((cfg.mcpServers as Record<string, object>).notes).not.toHaveProperty("optIn");
  });

  it("refuses to choose bots for a server that becomes each person's own, before adding it", async () => {
    const { cfg, store, add, bot, trail } = await setup({ startsPersonal: ["mine"] });
    const ada = bot("Ada");
    trail.length = 0;
    for (const access of [{ mode: "selected", bots: [ada] }, { mode: "none" }, { mode: "all" }]) {
      const refused = await add("mine", { access });
      expect(refused, access.mode).toMatchObject({ status: 409, body: { code: "refused", error: expect.stringContaining("Each person connects this one themselves") } });
    }
    expect([cfg.mcpServers, trail, store.bot(ada)!.mcpOptIns]).toEqual([{}, [], undefined]);
    expect((await add("mine")).status, "it is added for each person as before").toBe(201);
  });

  it("leaves a server off and selected-only when saving the bots fails, and says so", async () => {
    const { cfg, add, bot, faults } = await setup();
    const shopper = bot("Personal Shopper");
    faults.patch.add(1);
    const added = await add("vinted", { access: { mode: "selected", bots: [shopper] } });
    expect(added.status).toBe(500);
    expect(added.body).toMatchObject({ code: "not_saved", added: true, name: "vinted", written: [], notWritten: ["bot:" + shopper, "server"] });
    expect((cfg.mcpServers as Record<string, object>).vinted).toMatchObject({ enabled: false, optIn: true, accessPending: true });
  });
});

describe("reading and saving who can use a server", () => {
  async function trio() {
    const world = await setup();
    const a = world.bot("Ada"), b = world.bot("Ben"), c = world.bot("Cy", { mcpServers: ["notes"] });
    await world.add("notes", { env: { TOKEN: "secret-token-value" }, headers: undefined });
    await world.enable("notes");
    return { ...world, a, b, c };
  }

  it("describes each bot and never carries a command, address, header or environment value", async () => {
    const { read } = await trio();
    const view = await read("notes");
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ enabled: true, optIn: false, newBots: true, state: { kind: "all", bots: 3 } });
    const rows = view.body.bots.map((row: { name: string; inherits: boolean; status: string }) => [row.name, row.inherits, row.status]);
    expect(rows.sort()).toEqual([["Ada", true, "on"], ["Ben", true, "on"], ["Cy", false, "on"]]);
    const text = JSON.stringify(view.body);
    for (const leaked of ["secret-token-value", "npx", "notes-mcp", "TOKEN", "args", "command"]) expect(text).not.toContain(leaked);
  });

  it("refuses a change made against a stale read and writes nothing", async () => {
    const { call, read, store, a, b } = await trio();
    const first = await read("notes");
    store.patchBot(b, { mcpServers: [] });
    const stale = await call("POST", "/api/mcp/servers/notes/bots", { mode: "selected", bots: [a], fingerprint: first.body.fingerprint });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "stale", view: { state: { kind: "most" } } });
    expect(store.bot(a)!.mcpOptIns).toBeUndefined();
    expect((await read("notes")).body.optIn).toBe(false);
  });

  it("requires the fingerprint, and a bot list only with Selected bots", async () => {
    const { call, a } = await trio();
    expect((await call("POST", "/api/mcp/servers/notes/bots", { mode: "none" })).status).toBe(400);
    expect((await call("POST", "/api/mcp/servers/notes/bots", { mode: "all", bots: [a], fingerprint: "x" })).status).toBe(400);
    expect((await call("POST", "/api/mcp/servers/notes/bots", { mode: "selected", bots: [], fingerprint: "x" })).status).toBe(400);
    expect((await call("POST", "/api/mcp/servers/missing/bots", { mode: "none", fingerprint: "x" })).status).toBe(404);
  });

  it("does not write when the request changes nothing, and does not when run twice", async () => {
    const { choose, faults, a } = await trio();
    const first = await choose("notes", { mode: "selected", bots: [a] });
    expect(first.status).toBe(200);
    const writes = faults.persists;
    const again = await choose("notes", { mode: "selected", bots: [a] });
    expect(again.status).toBe(200);
    expect(again.body.written).toEqual([]);
    expect(faults.persists).toBe(writes);
  });

  it("clears every list and grant for No bots, keeps the server on, and the row reads No bots", async () => {
    const { choose, store, mounted, a, b, c } = await trio();
    await choose("notes", { mode: "selected", bots: [a] });
    const none = await choose("notes", { mode: "none" });
    expect(none.body).toMatchObject({ enabled: true, optIn: true, state: { kind: "none" } });
    expect(store.bot(a)!.mcpOptIns).toBeUndefined();
    expect(store.bot(c)!.mcpServers).toEqual([]);
    expect([a, b, c].map(mounted)).toEqual([[], [], []]);
  });

  it("refuses a server that belongs to a bot, a person or another computer, or that policy blocks", async () => {
    const blocked: string[] = [];
    const world = await setup({ personal: ["mine"], blocked });
    world.bot("Ada");
    for (const name of ["mine", "gated"]) await world.add(name);
    blocked.push("gated");
    for (const name of ["mine", "gated"]) {
      const attempt = await world.call("POST", `/api/mcp/servers/${name}/bots`, { mode: "none", fingerprint: (await world.read(name)).body.fingerprint });
      expect(attempt.status, name).toBe(409);
    }
  });

  it("says why each bot cannot be used yet, without changing who is selected", async () => {
    const { choose, read, call, a } = await trio();
    await choose("notes", { mode: "selected", bots: [a] });
    await call("PATCH", "/api/mcp/servers/notes", { enabled: false });
    const off = (await read("notes")).body;
    expect(off.bots.find((row: { id: string }) => row.id === a)).toMatchObject({ selected: true, status: "allowed", reason: "server-off" });
    expect(off).toMatchObject({ enabled: false, state: { kind: "selected", selected: 1 } });
  });

  it("keeps the new-bot template's list in charge of new bots", async () => {
    const { read } = await setup({ template: { mcpServers: ["notes"] } }).then(async (world) => { world.bot("Ada"); await world.add("notes"); return world; });
    expect((await read("notes")).body).toMatchObject({ newBots: true, templateDecides: true });
  });
});

describe("who may choose", () => {
  it("refuses a paired device and an ended session, and writes nothing", async () => {
    const world = await setup({ sessionLive: () => false });
    const a = world.bot("Ada");
    await world.add("notes");
    const fingerprint = (await world.read("notes")).body.fingerprint;
    const paired = await world.call("POST", "/api/mcp/servers/notes/bots", { mode: "none", fingerprint }, { "x-openmausbot-companion": "1" });
    expect(paired.status).toBe(403);
    expect(world.store.bot(a)!.mcpServers).toBeUndefined();
    expect(requiredScope("POST", "/api/mcp/servers/notes/bots")).toBe("admin");
    expect(requiredScope("GET", "/api/mcp/servers/notes/bots")).toBe("admin");
    expect(requiredScope("POST", "/api/mcp/servers/notes/bots/undo")).toBe("admin");
  });

  it("writes nothing when one of the bots to change is not editable", async () => {
    const levels: Options["levels"] = {};
    const world = await setup({ levels });
    const a = world.bot("Ada", { mcpServers: ["notes"] }), b = world.bot("Ben", { mcpServers: ["notes"] });
    await world.add("notes");
    levels[b] = "view";
    const before = world.trail.length;
    const refused = await world.choose("notes", { mode: "none" });
    expect(refused.status).toBe(403);
    expect(refused.body.bots).toEqual([b]);
    expect(world.trail.length).toBe(before);
    expect(world.store.bot(a)!.mcpServers).toEqual(["notes"]);
  });

  it("lets a local script narrow while a bot works but never widen", async () => {
    const world = await setup();
    const a = world.bot("Ada", { mcpServers: ["notes"] }), b = world.bot("Ben");
    await world.add("notes", { access: { mode: "selected", bots: [a] } });
    world.store.patchBot(b, { busy: true });
    const widened = await world.choose("notes", { mode: "selected", bots: [a, b] });
    expect(widened.status).toBe(409);
    expect(world.store.bot(b)!.mcpOptIns).toBeUndefined();
    const grant = await world.choose("notes", { mode: "all" });
    expect(grant.status, "removing the flag widens every bot on every server").toBe(409);
    const narrowed = await world.choose("notes", { mode: "none" });
    expect(narrowed.status).toBe(200);
    expect(world.store.bot(a)!.mcpServers).toEqual([]);
  });

  it("lets the desktop app, or a browser page the owner opened, widen while a bot works", async () => {
    const world = await setup();
    const a = world.bot("Ada", { busy: true });
    await world.add("notes", { access: { mode: "none" } });
    const widened = await world.choose("notes", { mode: "selected", bots: [a] }, { origin: "http://localhost:5199" });
    expect(widened.status, JSON.stringify(widened.body)).toBe(200);
    expect(world.store.bot(a)!.mcpOptIns).toEqual(["notes"]);
    const managed = await setup({ desktopManaged: true });
    const b = managed.bot("Ben", { busy: true });
    await managed.add("notes", { access: { mode: "none" } });
    expect((await managed.choose("notes", { mode: "selected", bots: [b] })).status).toBe(200);
  });
});

describe("an interrupted save", () => {
  async function moving() {
    const world = await setup();
    const a = world.bot("Ada"), b = world.bot("Ben", { mcpServers: ["notes"] }), c = world.bot("Cy");
    await world.add("notes");
    await world.enable("notes");
    return { ...world, a, b, c };
  }

  it("keeps the old access when the first write, the switch Off, fails", async () => {
    const { choose, faults, store, mounted, a, b } = await moving();
    faults.persist.add(faults.persists + 1);
    const failed = await choose("notes", { mode: "selected", bots: [a] });
    expect(failed.status).toBe(500);
    expect(failed.body).toMatchObject({ code: "not_saved", written: [] });
    expect(store.bot(b)!.mcpServers).toEqual(["notes"]);
    expect(mounted(a)).toEqual(["notes"]);
  });

  it("leaves the server Off for every bot after each write that can fail, and a fresh retry finishes", async () => {
    for (const failAt of [1, 2, 3]) {
      const { choose, faults, mounted, a, b, c, read, call, store } = await moving();
      const base = { persist: faults.persists, patch: faults.patches };
      if (failAt === 1) faults.patch.add(base.patch + 1);
      else if (failAt === 2) faults.patch.add(base.patch + 2);
      else faults.persist.add(base.persist + 2);
      const failed = await choose("notes", { mode: "selected", bots: [a] });
      expect(failed.status, `failure ${failAt}`).toBe(500);
      expect(failed.body.view.enabled).toBe(false);
      expect([a, b, c].map(mounted), `no bot mounts it after failure ${failAt}`).toEqual([[], [], []]);
      expect(await call("POST", "/api/mcp/servers/notes/test")).toMatchObject({ status: 409, body: { code: "access_pending" } });
      faults.persist.clear();
      faults.patch.clear();
      const stale = await call("POST", "/api/mcp/servers/notes/bots", { mode: "selected", bots: [a], fingerprint: "from-before" });
      expect(stale.status).toBe(409);
      const retried = await choose("notes", { mode: "selected", bots: [a] });
      expect(retried.status, JSON.stringify(retried.body)).toBe(200);
      expect((await read("notes")).body).toMatchObject({ enabled: false, optIn: true, state: { kind: "selected", selected: 1 } });
      expect(store.bot(b)!.mcpServers).toEqual([]);
      await call("PATCH", "/api/mcp/servers/notes", { enabled: true });
      expect([a, b, c].map(mounted), `chosen bots only, after switching it back on (${failAt})`).toEqual([["notes"], [], []]);
    }
  });

  it("restores the original switch as the final write when everything was saved", async () => {
    const { choose, trail, a } = await moving();
    trail.length = 0;
    const done = await choose("notes", { mode: "selected", bots: [a] });
    expect(done.body.written.at(0)).toBe("server");
    expect(done.body.written.at(-1)).toBe("server");
    expect(trail.at(0)).toBe("server notes:off:optIn:pending");
    expect(trail.at(-1)).toBe("server notes:on:optIn");
    expect(done.body.enabled).toBe(true);
  });
});

describe("undo", () => {
  it("can retry Undo when its first write fails", async () => {
    const { add, bot, call, choose, faults } = await setup();
    const ada = bot("Ada");
    await add("notes");
    const changed = await choose("notes", { mode: "selected", bots: [ada] });
    const token = { token: changed.body.undo };
    faults.persist.add(faults.persists + 1);
    expect(await call("POST", "/api/mcp/servers/notes/bots/undo", token)).toMatchObject({ status: 500, body: { code: "not_saved" } });
    expect((await call("POST", "/api/mcp/servers/notes/bots/undo", token)).status).toBe(200);
  });

  it("offers none for a save that only finished an unfinished one", async () => {
    const { add, enable, bot, choose, faults } = await setup();
    const ada = bot("Ada");
    await add("notes");
    await enable("notes");
    faults.persist.add(faults.persists + 2);
    expect(await choose("notes", { mode: "selected", bots: [ada] })).toMatchObject({ status: 500, body: { code: "partial" } });
    const finished = await choose("notes", { mode: "selected", bots: [ada] });
    expect(finished).toMatchObject({ status: 200, body: { pending: false, state: { kind: "selected", selected: 1 } } });
    expect(finished.body.undo).toBeUndefined();
  });

  it("ends with the next save, also one that brings the same selection back", async () => {
    const { add, enable, bot, call, choose, read } = await setup();
    const ada = bot("Ada");
    await add("notes");
    await enable("notes");
    const first = await choose("notes", { mode: "selected", bots: [ada] });
    await choose("notes", { mode: "none" });
    const last = await choose("notes", { mode: "selected", bots: [ada] });
    expect((await call("POST", "/api/mcp/servers/notes/bots/undo", { token: first.body.undo })).status).toBe(410);
    expect((await read("notes")).body.state).toMatchObject({ kind: "selected", selected: 1 });
    expect(await call("POST", "/api/mcp/servers/notes/bots/undo", { token: last.body.undo })).toMatchObject({ status: 200, body: { state: { kind: "none" } } });
  });

  it.each([
    ["a bot", ({ patches }: { patches: number }) => ({ patch: patches + 1 })],
    ["the last switch", ({ persists }: { persists: number }) => ({ persist: persists + 2 })],
  ])("keeps the server off when saving %s stops it, and goes on with the rest when pressed again", async (_what, failing) => {
    const { add, enable, bot, call, choose, read, store, mounted, faults } = await setup();
    const ada = bot("Ada"), ben = bot("Ben", { mcpServers: ["other"] });
    await add("notes");
    await enable("notes");
    const before = (await read("notes")).body.state;
    const token = (await choose("notes", { mode: "all" })).body.undo;
    expect(store.bot(ben)!.mcpServers).toEqual(["other", "notes"]);
    const undo = () => call("POST", "/api/mcp/servers/notes/bots/undo", { token });
    const at: { patch?: number; persist?: number } = failing(faults);
    if (at.patch) faults.patch.add(at.patch);
    if (at.persist) faults.persist.add(at.persist);
    expect(await undo()).toMatchObject({ status: 500, body: { code: "partial", undo: token, view: { enabled: false, pending: true } } });
    expect([ada, ben].map(mounted)).toEqual([[], []]);
    expect(await undo()).toMatchObject({ status: 200, body: { enabled: true, pending: false, optIn: false, state: before } });
    expect(store.bot(ben)!.mcpServers).toEqual(["other"]);
    expect(mounted(ada)).toEqual(["notes"]);
    expect((await undo()).status, "done once").toBe(410);
  });

  it("gives way to a new choice after it stopped part way", async () => {
    const { add, enable, bot, call, choose, faults } = await setup();
    const ada = bot("Ada");
    bot("Ben", { mcpServers: ["other"] });
    await add("notes");
    await enable("notes");
    const token = (await choose("notes", { mode: "all" })).body.undo;
    faults.patch.add(faults.patches + 1);
    expect((await call("POST", "/api/mcp/servers/notes/bots/undo", { token })).status).toBe(500);
    expect(await choose("notes", { mode: "selected", bots: [ada] })).toMatchObject({ status: 200, body: { pending: false, enabled: false } });
    expect((await call("POST", "/api/mcp/servers/notes/bots/undo", { token })).status).toBe(410);
  });

  it("puts back the legacy state: new bots inherit the server and a fixed list leaves it out", async () => {
    const { choose, store, call, read, bot, add, enable } = await setup();
    const a = bot("Ada"), b = bot("Ben", { mcpServers: ["other"] });
    await add("notes");
    await enable("notes");
    const before = (await read("notes")).body;
    const changed = await choose("notes", { mode: "selected", bots: [a] });
    expect(changed.body.undo).toBeTruthy();
    const undone = await call("POST", "/api/mcp/servers/notes/bots/undo", { token: changed.body.undo });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(undone.body).toMatchObject({ optIn: false, enabled: true, state: before.state });
    expect(store.bot(a)!.mcpOptIns).toBeUndefined();
    expect(store.bot(b)!.mcpServers).toEqual(["other"]);
    expect((await call("POST", "/api/mcp/servers/notes/bots/undo", { token: changed.body.undo })).status, "an undo works once").toBe(410);
  });

  it("leaves a newer state in place when anything changed since", async () => {
    const { choose, store, call, bot, add, enable } = await setup();
    const a = bot("Ada"), b = bot("Ben");
    await add("notes");
    await enable("notes");
    const changed = await choose("notes", { mode: "selected", bots: [a] });
    store.patchBot(b, { mcpOptIns: ["notes"] });
    const undone = await call("POST", "/api/mcp/servers/notes/bots/undo", { token: changed.body.undo });
    expect(undone.status).toBe(409);
    expect(undone.body.code).toBe("stale");
    expect(store.bot(a)!.mcpOptIns).toEqual(["notes"]);
  });

  it("applies the same authorization to the undo, and rejects an unknown token", async () => {
    const levels: Options["levels"] = {};
    const { choose, call, bot, add, enable } = await setup({ levels });
    const a = bot("Ada", { mcpServers: ["notes"] });
    await add("notes");
    await enable("notes");
    const changed = await choose("notes", { mode: "none" });
    levels[a] = "view";
    expect((await call("POST", "/api/mcp/servers/notes/bots/undo", { token: changed.body.undo })).status).toBe(403);
    expect((await call("POST", "/api/mcp/servers/notes/bots/undo", { token: "nope" })).status).toBe(410);
    expect((await call("POST", "/api/mcp/servers/notes/bots/undo", {})).status).toBe(400);
  });
});

describe("editing and removing a server", () => {
  it("requires a fresh access view after an endpoint changes", async () => {
    const { add, bot, call, choose, read, store } = await setup();
    const ada = bot("Ada");
    await add("notes", { url: "https://one.example.test/mcp", command: undefined, args: undefined });
    const { body: view } = await read("notes");
    expect((await call("PUT", "/api/mcp/servers/notes", { url: "https://two.example.test/mcp" })).status).toBe(200);
    const choice = { mode: "selected", bots: [ada] };
    const stale = await call("POST", "/api/mcp/servers/notes/bots", { ...choice, fingerprint: view.fingerprint });
    expect(stale).toMatchObject({ status: 409, body: { code: "stale" } });
    expect(store.bot(ada)!.mcpOptIns).toBeUndefined();
    expect((await choose("notes", choice)).status).toBe(200);
  });

  it("keeps the selection when its address or keys change in Plugins, and takes no flag from the editor", async () => {
    const { cfg, call, add, bot } = await setup();
    const a = bot("Ada");
    await add("hosted", { url: "https://example.test/mcp", command: undefined, args: undefined, access: { mode: "selected", bots: [a] } });
    expect((cfg.mcpServers as Record<string, { optIn?: true }>).hosted).toMatchObject({ optIn: true });
    const edited = await call("PUT", "/api/mcp/servers/hosted", { url: "https://other.example.test/mcp" });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect((cfg.mcpServers as Record<string, { optIn?: true; url?: string }>).hosted).toMatchObject({ optIn: true, url: "https://other.example.test/mcp" });
    const sent = await call("PUT", "/api/mcp/servers/hosted", { url: "https://other.example.test/mcp", optIn: undefined });
    expect(sent.status).toBe(200);
    const apps = await call("PATCH", "/api/mcp/servers/hosted", { apps: false });
    expect(apps.status).toBe(200);
    expect((cfg.mcpServers as Record<string, { optIn?: true }>).hosted?.optIn).toBe(true);
  });

  it("clears the name from every grant when the server is removed", async () => {
    const { store, call, add, bot } = await setup();
    const a = bot("Ada"), b = bot("Ben", { mcpOptIns: ["notes", "keep"] });
    await add("notes", { access: { mode: "selected", bots: [a] } });
    expect(store.bot(b)!.mcpOptIns).toEqual(["keep"]);
    store.patchBot(b, { mcpOptIns: ["notes", "keep"] });
    expect((await call("DELETE", "/api/mcp/servers/notes")).status).toBe(200);
    expect(store.bot(a)!.mcpOptIns).toBeUndefined();
    expect(store.bot(b)!.mcpOptIns).toEqual(["keep"]);
  });
});

describe("what a phone is told about a bot's servers", () => {
  it("counts a selected-only server as off for a bot nobody picked, so a first list made there leaves it out", async () => {
    const { add, enable, bot, call } = await setup();
    const picked = bot("Ada"), other = bot("Ben"), listed = bot("Cy", { mcpServers: ["notes"] });
    await add("notes");
    await enable("notes");
    await add("vinted", { access: { mode: "selected", bots: [picked] } });
    await enable("vinted");
    const servers = async (id: string) => (await call("GET", `/api/bots/${id}/mcp-servers`, undefined, { "x-openmausbot-companion": "1" })).body.servers
      .map((server: { name: string; enabled: boolean; on: boolean }) => [server.name, server.enabled, server.on]);
    expect(await servers(picked)).toEqual([["notes", true, true], ["vinted", true, true]]);
    expect(await servers(other)).toEqual([["notes", true, true], ["vinted", false, false]]);
    expect(await servers(listed), "with a list of its own the switch shows as it is").toEqual([["notes", true, true], ["vinted", true, false]]);
  });
});

describe("what else mounts a server agrees with the helper", () => {
  it("gives customMcpServers and the servers on another computer the same answer for a selected-only server", async () => {
    const world = await setup();
    const a = world.bot("Ada"), b = world.bot("Ben");
    await world.add("notes", { access: { mode: "selected", bots: [a] } });
    await world.enable("notes");
    (world.cfg.mcpServers as Record<string, Record<string, unknown>>).elsewhere = { command: "x", enabled: true, optIn: true, runsOn: { environmentId: "env-1", label: "A lab computer" } };
    expect(world.mounted(a)).toEqual(["notes"]);
    expect(world.mounted(b)).toEqual([]);
    expect(elsewhereServers(world.cfg, world.store.bot(a)!).map(([name]) => name)).toEqual([]);
    (world.cfg.mcpServers as Record<string, Record<string, unknown>>).elsewhere.optIn = true;
    world.store.patchBot(a, { mcpOptIns: ["notes", "elsewhere"] });
    expect(elsewhereServers(world.cfg, world.store.bot(a)!).map(([name]) => name)).toEqual(["elsewhere"]);
    expect(elsewhereServers(world.cfg, world.store.bot(b)!).map(([name]) => name)).toEqual([]);
  });
});

describe("saving and recovering a bot selection", () => {
  async function world(options: Options = {}) {
    const made = await setup(options);
    const a = made.bot("Ada"), b = made.bot("Ben", { mcpServers: ["notes"] }), c = made.bot("Cy");
    await made.add("notes");
    await made.enable("notes");
    return { ...made, a, b, c };
  }

  it("refuses to switch the server back on while a choice is unfinished, and saving the choice again clears that", async () => {
    const { choose, faults, call, read, a, cfg } = await world();
    faults.patch.add(faults.patches + 1);
    expect((await choose("notes", { mode: "selected", bots: [a] })).status).toBe(500);
    expect((cfg.mcpServers as Record<string, object>).notes).toMatchObject({ enabled: false, accessPending: true });
    const early = await call("PATCH", "/api/mcp/servers/notes", { enabled: true });
    expect(early).toMatchObject({ status: 409, body: { code: "access_pending" } });
    expect((await read("notes")).body).toMatchObject({ enabled: false, pending: true });
    faults.patch.clear();
    expect((await choose("notes", { mode: "selected", bots: [a] })).status).toBe(200);
    expect((cfg.mcpServers as Record<string, object>).notes).not.toHaveProperty("accessPending");
    expect((await call("PATCH", "/api/mcp/servers/notes", { enabled: true })).status).toBe(200);
  });

  it("cannot be set or cleared by editing the server in Plugins, and survives an edit", async () => {
    const { choose, faults, call, a, cfg } = await world();
    faults.patch.add(faults.patches + 1);
    await choose("notes", { mode: "selected", bots: [a] });
    const edited = await call("PUT", "/api/mcp/servers/notes", { command: "npx", args: ["notes-mcp", "--again"], optIn: false, accessPending: false });
    expect(edited.status).toBe(200);
    expect((cfg.mcpServers as Record<string, object>).notes).toMatchObject({ accessPending: true, optIn: true, args: ["notes-mcp", "--again"] });
    const plain = await world();
    const plainEdit = await plain.call("PUT", "/api/mcp/servers/notes", { command: "npx", args: ["notes-mcp", "--again"], optIn: true, accessPending: true });
    expect(plainEdit.status).toBe(200);
    expect((plain.cfg.mcpServers as Record<string, object>).notes).toMatchObject({ args: ["notes-mcp", "--again"] });
    expect((plain.cfg.mcpServers as Record<string, object>).notes).not.toHaveProperty("accessPending");
    expect((plain.cfg.mcpServers as Record<string, object>).notes).not.toHaveProperty("optIn");
  });

  it("stays a server bots can be chosen for while a choice is unfinished", async () => {
    const { choose, faults, call, a, cfg } = await world();
    faults.patch.add(faults.patches + 1);
    await choose("notes", { mode: "selected", bots: [a] });
    expect(await call("PUT", "/api/mcp/servers/notes", { command: "npx", args: ["notes-mcp"], bot: a })).toMatchObject({ status: 409, body: { code: "access_pending" } });
    expect((cfg.mcpServers as Record<string, object>).notes).not.toHaveProperty("bot");
    expect((await choose("notes", { mode: "selected", bots: [a] })).status).toBe(200);
  });

  it("says the save never began, with the switch as read back, when the first write fails", async () => {
    const { choose, faults, a } = await world();
    faults.persist.add(faults.persists + 1);
    const failed = await choose("notes", { mode: "selected", bots: [a] });
    expect(failed.body).toMatchObject({ code: "not_saved", written: [], view: { enabled: true, pending: false } });
    expect(failed.body.error).toMatch(/nothing was saved/i);
    expect(failed.body.error).toMatch(/still on/i);
  });

  it("says where a half-finished save stands, from what is saved", async () => {
    const { choose, faults, a } = await world();
    faults.patch.add(faults.patches + 2);
    const failed = await choose("notes", { mode: "selected", bots: [a] });
    expect(failed.body).toMatchObject({ code: "partial", view: { enabled: false, pending: true } });
    expect(failed.body.error).toMatch(/notes is off, and cannot be turned on/);
    expect(failed.body.written[0]).toBe("server");
  });

  it("checks the placed server before writing anything, so a restricted add whose placement makes it ineligible leaves no row", async () => {
    const placed = { ok: true as const, server: undefined as unknown as StoredMcpServer };
    const { add, bot, cfg, trail, store } = await setup({
      place: async (server) => ({ ok: true, server: { ...server, runsOn: { environmentId: "laptop", label: "Laptop" } } as StoredMcpServer }),
    });
    void placed;
    const a = bot("Ada");
    trail.length = 0;
    const refused = await add("vinted", { access: { mode: "selected", bots: [a] } });
    expect(refused.status).toBe(409);
    expect(cfg.mcpServers).toEqual({});
    expect(trail).toEqual([]);
    expect(store.bot(a)!.mcpOptIns).toBeUndefined();
  });

  it("rechecks the session after the placement was awaited, before the row is written", async () => {
    let live = true;
    const { add, bot, cfg, trail } = await setup({
      sessionLive: () => live, auth: { kind: "session", session: { id: "s1", email: "admin@example.test" }, scopes: ["admin"] } as unknown as RequestAuth,
      place: async (server) => { live = false; return { ok: true, server }; },
    });
    const a = bot("Ada");
    trail.length = 0;
    const refused = await add("vinted", { access: { mode: "selected", bots: [a] } });
    expect(refused.status).toBe(401);
    expect(cfg.mcpServers).toEqual({});
    expect(trail).toEqual([]);
  });

  it("when the row was saved and a later write fails, answers with the existing off server to recover on, and never turns it on", async () => {
    const { add, bot, faults, cfg, read, call } = await setup();
    const a = bot("Ada");
    faults.persist.add(faults.persists + 2);
    const failed = await add("vinted", { access: { mode: "selected", bots: [a] } });
    expect(failed.status).toBe(500);
    expect(failed.body).toMatchObject({ added: true, name: "vinted", view: { enabled: false, pending: true, optIn: true } });
    expect(cfg.mcpServers).toHaveProperty("vinted");
    expect((cfg.mcpServers as Record<string, { enabled: boolean }>).vinted!.enabled).toBe(false);
    faults.persist.clear();
    expect((await call("PATCH", "/api/mcp/servers/vinted", { enabled: true })).status).toBe(409);
    const recovered = await call("POST", "/api/mcp/servers/vinted/bots", { mode: "selected", bots: [a], fingerprint: (await read("vinted")).body.fingerprint });
    expect(recovered.status).toBe(200);
    expect((cfg.mcpServers as Record<string, object>).vinted).not.toHaveProperty("accessPending");
  });

  it("preserves grants if removal fails and clears leftovers before the name can be reused", async () => {
    const { choose, faults, call, bot, add, config, store, cfg } = await setup();
    const a = bot("Ada");
    await add("notes");
    await choose("notes", { mode: "selected", bots: [a] });
    const server = cfg.mcpServers!.notes as StoredMcpServer;
    faults.persist.add(faults.persists + 1);
    expect(() => config.remove("notes")).toThrow("disk full");
    expect(cfg.mcpServers).toHaveProperty("notes");
    expect(store.bot(a)!.mcpOptIns).toEqual(["notes"]);

    faults.patch.add(faults.patches + 1);
    expect((await call("DELETE", "/api/mcp/servers/notes")).status).toBe(200);
    expect(cfg.mcpServers).not.toHaveProperty("notes");
    expect(store.bot(a)!.mcpOptIns).toEqual(["notes"]);
    faults.patch.add(faults.patches + 1);
    expect(() => config.add("notes", server)).toThrow("The name cannot be reused");
    expect(cfg.mcpServers).not.toHaveProperty("notes");
    expect((await add("notes", { access: { mode: "none" } })).status).toBe(201);
    expect(store.bot(a)!.mcpOptIns).toBeUndefined();
  });
});

describe("hosted callers see and change only what they may", () => {
  async function hosted() {
    const levels: Record<string, "none" | "view" | "chat" | "edit"> = {};
    const made = await setup({ levels });
    const mine = made.bot("Mine"), theirs = made.bot("Private"), shared = made.bot("Shared");
    levels[theirs] = "none";
    levels[shared] = "view";
    await made.add("notes");
    return { ...made, levels, mine, theirs, shared };
  }

  it("leaves a bot the caller cannot see out of the rows, the counts and the list summary", async () => {
    const { read, call, mine, shared, theirs } = await hosted();
    const view = (await read("notes")).body;
    expect(view.bots.map((row: { id: string }) => row.id).sort()).toEqual([mine, shared].sort());
    expect(view.state).toEqual({ kind: "all", bots: 2 });
    expect(JSON.stringify(view)).not.toContain(theirs);
    const listed = (await call("GET", "/api/mcp/servers")).body.servers.find((server: { name: string }) => server.name === "notes");
    expect(listed.botAccess.state).toEqual({ kind: "all", bots: 2 });
  });

  it("refuses a change that would reach a bot the caller may only view, or cannot see, without naming the private one", async () => {
    const { choose, cfg, store, mine, shared, theirs, trail } = await hosted();
    trail.length = 0;
    const viewOnly = await choose("notes", { mode: "selected", bots: [mine] });
    expect(viewOnly.status).toBe(403);
    expect(viewOnly.body.error).not.toContain("Private");
    expect(viewOnly.body.error).not.toContain("Shared");
    expect(viewOnly.body.bots).toEqual([shared]);
    expect(JSON.stringify(viewOnly.body)).not.toContain(theirs);
    expect(trail).toEqual([]);
    expect((cfg.mcpServers as Record<string, object>).notes).not.toHaveProperty("optIn");
    expect(store.bot(mine)!.mcpOptIns).toBeUndefined();
  });

  it("authorizes a bot that gains the server only through the flag, with no change to its own record", async () => {
    const { choose, add, enable, store, cfg, levels, mine, shared, theirs } = await hosted();
    levels[shared] = "edit";
    levels[theirs] = "edit";
    expect((await add("vinted", { access: { mode: "selected", bots: [mine] } })).status).toBe(201);
    await enable("vinted");
    levels[shared] = "view";
    levels[theirs] = "edit";
    const viewOnly = await choose("vinted", { mode: "all" });
    expect(viewOnly.status).toBe(403);
    expect((cfg.mcpServers as Record<string, object>).vinted).toMatchObject({ optIn: true });
    expect(store.bot(shared)!.mcpOptIns).toBeUndefined();
    levels[shared] = "edit";
    levels[theirs] = "none";
    const hiddenOne = await choose("vinted", { mode: "all" });
    expect(hiddenOne.status).toBe(403);
    expect(JSON.stringify(hiddenOne.body)).not.toContain(theirs);
    expect((cfg.mcpServers as Record<string, object>).vinted).toMatchObject({ optIn: true });
  });
});

describe("removal and Undo use the current server and permissions", () => {
  async function changed(options: Options = {}) {
    const made = await setup(options);
    const a = made.bot("Ada"), b = made.bot("Ben");
    await made.add("notes");
    await made.enable("notes");
    const done = await made.choose("notes", { mode: "selected", bots: [a] });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    return { ...made, a, b, token: done.body.undo as string };
  }
  const undo = (call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>, token: string) =>
    call("POST", "/api/mcp/servers/notes/bots/undo", { token });

  it("ends an Undo when the server is removed from Plugins, and a server of the same name added later cannot be undone into", async () => {
    const { call, add, enable, choose, token, a, store } = await changed();
    expect((await call("DELETE", "/api/mcp/servers/notes")).status).toBe(200);
    await add("notes");
    await enable("notes");
    await choose("notes", { mode: "selected", bots: [a] });
    expect((await undo(call, token)).status).toBe(410);
    expect(store.bot(a)!.mcpOptIns).toEqual(["notes"]);
  });

  it("refuses an Undo of a server that was edited since, as a different server", async () => {
    const { call, token, cfg } = await changed();
    expect((await call("PUT", "/api/mcp/servers/notes", { command: "npx", args: ["other-mcp"] })).status).toBe(200);
    const refused = await undo(call, token);
    expect(refused).toMatchObject({ status: 409, body: { code: "stale" } });
    expect((cfg.mcpServers as Record<string, object>).notes).toMatchObject({ optIn: true });
  });

  it("refuses an Undo once the server is one bots can no longer be chosen for", async () => {
    const policy = new Set<string>();
    const { call, token, store, a } = await changed({ policy });
    policy.add("notes");
    const refused = await undo(call, token);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/can no longer be given/);
    expect(store.bot(a)!.mcpOptIns).toEqual(["notes"]);
  });

  it("refuses an Undo that would give or take the server from a bot the caller may no longer change, even with no write to its record", async () => {
    const levels: NonNullable<Options["levels"]> = {};
    const { call, b, token, store, cfg } = await changed({ levels });
    levels[b] = "view";
    const refused = await undo(call, token);
    expect(refused.status).toBe(403);
    expect(store.bot(b)!.mcpOptIns).toBeUndefined();
    expect((cfg.mcpServers as Record<string, object>).notes).toMatchObject({ optIn: true });
  });

  it("clears the grants and the Undo when a bot removes a server through the same removal path", async () => {
    const { config, token, call, a, store, cfg } = await changed();
    expect(config.remove("notes")).toMatchObject({ status: 200 });
    expect(cfg.mcpServers).not.toHaveProperty("notes");
    expect(store.bot(a)!.mcpOptIns).toBeUndefined();
    expect((await undo(call, token)).status).toBe(410);
  });
});

describe("receiving a restricted server after a move", () => {
  it("keeps a guarded replacement selected-only and refuses it while the destination is open", async () => {
    const { add, call, cfg, choose } = await setup();
    await add("notes", { url: "https://one.example.test/mcp", command: undefined, args: undefined });
    const replacement = { url: "https://two.example.test/mcp", requireSelectedOnly: true };
    expect(await call("PUT", "/api/mcp/servers/notes", replacement)).toMatchObject({ status: 409, body: { code: "mcp_access_changed" } });
    expect(cfg.mcpServers!.notes).toMatchObject({ url: "https://one.example.test/mcp" });
    expect((await choose("notes", { mode: "none" })).status).toBe(200);
    expect((await call("PUT", "/api/mcp/servers/notes", replacement)).status).toBe(200);
    expect(cfg.mcpServers!.notes).toMatchObject({ url: replacement.url, optIn: true });
  });

  it("takes a server sent with no bot chosen, selected-only and off with nobody holding it, and confirms it in the answer a move waits for", async () => {
    const { add, cfg, store, bot, enable, mounted } = await setup();
    const a = bot("Ada");
    const added = await add("vinted", { access: { mode: "none" } });
    expect(added.status).toBe(201);
    expect(added.body.access).toBeTruthy();
    expect((cfg.mcpServers as Record<string, object>).vinted).toMatchObject({ enabled: false, optIn: true });
    expect((cfg.mcpServers as Record<string, object>).vinted).not.toHaveProperty("accessPending");
    expect((await enable("vinted")).status).toBe(200);
    expect(mounted(a)).toEqual([]);
    expect(store.bot(a)!.mcpOptIns).toBeUndefined();
  });

  it("answers a repeat of the move on a server left unfinished with a refusal, and never switches it on through an edit", async () => {
    const { add, bot, faults, call, cfg } = await setup();
    const a = bot("Ada");
    faults.persist.add(faults.persists + 2);
    expect((await add("vinted", { access: { mode: "selected", bots: [a] } })).status).toBe(500);
    faults.persist.clear();
    const retried = await call("PUT", "/api/mcp/servers/vinted", { command: "npx", args: ["vinted-mcp"], enabled: true });
    expect(retried).toMatchObject({ status: 409, body: { code: "access_pending" } });
    expect((cfg.mcpServers as Record<string, { enabled: boolean }>).vinted!.enabled).toBe(false);
  });

  it("moves an ordinary server in exactly as before: shared, with no flag", async () => {
    const { add, cfg, enable, bot, mounted } = await setup();
    const a = bot("Ada");
    expect((await add("notes")).status).toBe(201);
    await enable("notes");
    expect((cfg.mcpServers as Record<string, object>).notes).not.toHaveProperty("optIn");
    expect(mounted(a)).toEqual(["notes"]);
  });
});
