import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createPlatformClient } from "../packages/mausbot-sdk/src/index.ts";
import { BotApiManager } from "./bot-api.ts";
import { licenseState, loadEnterpriseLayer } from "./enterprise.ts";
import { registerTenantSources, tenantAllowance, tenantsInUse } from "./license-tenants.ts";
import { PlatformError } from "./platform/actions.ts";
import { createPlatformHost } from "./platform/host.ts";
import { backupPlatform, readPlatformBackup } from "./platform/snapshot.ts";
import { licenseForSettings } from "./routes/license.ts";
import { removeTempDir } from "./testing/cleanup.ts";

// Core alone: no file here imports enterprise/, so this runs with the folder deleted too. A stand-in layer (the folder shape
// core loads) says what a licence allows; enterprise/server/tenants.test.ts runs the real one.
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  await loadEnterpriseLayer({ dir: join(tmpdir(), "omb-enterprise-absent"), licenseKey: undefined });
  registerTenantSources(null);
});

const DAY = 24 * 60 * 60_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => removeTempDir(dir));
  return dir;
};

/** A server whose layer accepts a licence with these claims; `files: false` reads OMB_LICENSE_KEY alone (a desktop or a
 * Cloud home); `allowance: false` is a layer from before tenants. */
async function licensed(claims: { tenants?: number; expiresAt?: string | null } = {}, options: { files?: boolean; allowance?: boolean } = {}) {
  const layer = temp("omb-tenants-layer-"), data = temp("omb-tenants-data-");
  mkdirSync(join(layer, "server"));
  const said = { customer: "Acme", features: [], expiresAt: claims.expiresAt === undefined ? day(30) : claims.expiresAt,
    ...(claims.tenants !== undefined ? { tenants: claims.tenants } : {}) };
  writeFileSync(join(layer, "server", "index.js"), `export function register() { return ${JSON.stringify(said)}; }\n` +
    (options.allowance === false ? "" : "export function allowedTenants(layer) { return layer.tenants ?? null; }\n"));
  const key = "omb1.eyJjbGFpbXMiOnRydWV9.c2lnbmF0dXJl";
  if (options.files === false) return loadEnterpriseLayer({ dir: layer, licenseKey: key });
  writeFileSync(join(data, "license.key"), key);
  return loadEnterpriseLayer({ dir: layer, dataDir: data, licenseKey: undefined });
}

/** A platform host over its own data folder, as bot-api-host.ts makes one, with an endpoint for its door. */
async function server(home = temp("omb-tenants-home-")) {
  const file = join(home, "bot-api.json");
  const make = () => {
    const manager = new BotApiManager({ file });
    const host = createPlatformHost({ home, manager, available: () => true, placeFree: () => true, places: () => 3, dispatch: async () => {},
      current: () => true, inspect: () => ({ status: "completed" }), cancel: async () => {} });
    registerTenantSources({ held: host.tenants });
    return { manager, host };
  };
  let made = make();
  const http = createServer((req, res) => { void made.host.door(req, res, new URL(req.url!, "http://localhost")); });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => { made.host.close(); http.close(() => resolve()); }));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  return {
    home,
    get host() { return made.host; }, get manager() { return made.manager; },
    endpoint: (bot: string) => "http://127.0.0.1:" + address.port + "/hooks/platform/v1/" + bot,
    install(bot: string, tenant?: string, minter = "admin") {
      if (!made.manager.enabled(bot)) made.manager.enable(bot);
      return made.host.configure(bot, "enable", minter, tenant);
    },
    restart() { made.host.close(); made = make(); },
  };
}

function refusal(run: () => unknown) {
  try { run(); } catch (error) {
    if (error instanceof PlatformError) return { status: error.status, error: error.message, ...error.detail };
    throw error;
  }
  throw new Error("not refused");
}

describe("tenants a server may hold", () => {
  it("is one with no licence, the enterprise layer absent, a licence without the claim, a layer from before it, or a licence past its grace", async () => {
    expect(tenantAllowance()).toEqual({ limit: 1, licensed: false });
    expect(licenseState().tenants).toBeNull();
    await licensed();
    expect(tenantAllowance()).toEqual({ limit: 1, licensed: false });
    await licensed({ tenants: 5 }, { allowance: false });
    expect(tenantAllowance()).toEqual({ limit: 1, licensed: false });
    await licensed({ tenants: 5, expiresAt: day(-30) });
    expect(tenantAllowance()).toEqual({ limit: 1, licensed: false });
    expect(licenseState()).toMatchObject({ valid: false, tenants: 5 });
  });

  it("is the licence's number while it is in force, grace included, wherever the licence is read", async () => {
    await licensed({ tenants: 25 });
    expect(tenantAllowance()).toEqual({ limit: 25, licensed: true });
    expect(licenseState()).toMatchObject({ valid: true, tenants: 25 });
    await licensed({ tenants: 4, expiresAt: day(-3) });
    expect(tenantAllowance()).toEqual({ limit: 4, licensed: true });
    await licensed({ tenants: 3 }, { files: false });
    expect(tenantAllowance()).toEqual({ limit: 3, licensed: true });
  });
});

describe("installing tenants on the embedded platform", () => {
  it("without a licence: the first tenant and more bots for it work; a second tenant is refused", async () => {
    const s = await server();
    expect(tenantsInUse()).toBe(0);
    expect(s.install("north-1", "north").key).toBeDefined();
    expect(s.install("north-2", "north").key).toBeDefined();
    expect(tenantsInUse()).toBe(1);
    expect(refusal(() => s.install("south-1", "south"))).toEqual({ status: 409, error: "tenant_licence_required", limit: 1, used: 1 });
    expect(s.manager.platform("south-1")).toBeUndefined();
    expect(tenantsInUse()).toBe(1);
    // Installations without a tenant are one tenant together, so they need the place too.
    expect(refusal(() => s.install("legacy-1"))).toEqual({ status: 409, error: "tenant_licence_required", limit: 1, used: 1 });
    expect(s.manager.platform("legacy-1")).toBeUndefined();
  });

  it("without a licence: installations without a tenant are the one tenant, as many as wanted, and a named one is refused", async () => {
    const s = await server();
    for (const bot of ["legacy-1", "legacy-2", "legacy-3"]) expect(s.install(bot).key).toBeDefined();
    expect(tenantsInUse()).toBe(1);
    expect(refusal(() => s.install("north-1", "north"))).toEqual({ status: 409, error: "tenant_licence_required", limit: 1, used: 1 });
    // The last one gone, the place is free for a named tenant.
    for (const bot of ["legacy-1", "legacy-2", "legacy-3"]) s.host.configure(bot, "disable", "admin");
    expect(tenantsInUse()).toBe(0);
    expect(s.install("north-1", "north").key).toBeDefined();
  });

  it("keeps a server that already mixes both working over the allowance, and adds only to what it has", async () => {
    await licensed({ tenants: 2 });
    const s = await server();
    s.install("north-1", "north");
    s.install("legacy-1");
    expect(tenantsInUse()).toBe(2);
    expect(refusal(() => s.install("south-1", "south"))).toEqual({ status: 409, error: "tenant_limit", limit: 2, used: 2 });
    await licensed({ tenants: 2, expiresAt: day(-30) });
    expect(s.install("legacy-2").key).toBeDefined();
    expect(s.install("north-2", "north").key).toBeDefined();
    expect(s.host.configure("legacy-1", "rotate", "admin").key).toBeDefined();
    expect(refusal(() => s.install("south-1", "south"))).toEqual({ status: 409, error: "tenant_licence_required", limit: 1, used: 2 });
  });

  it("lets a paying server at its number re-enable a tenant it just disabled, but not once another took the place", async () => {
    await licensed({ tenants: 3 });
    const s = await server();
    for (const tenant of ["north", "south", "east"]) s.install(tenant + "-1", tenant);
    s.host.configure("east-1", "disable", "admin", "east");
    expect(s.install("east-1", "east").key).toBeDefined();
    s.host.configure("east-1", "disable", "admin", "east");
    s.install("west-1", "west");
    expect(refusal(() => s.install("east-1", "east"))).toEqual({ status: 409, error: "tenant_limit", limit: 3, used: 3 });
  });

  it("with a licence for 25: 25 tenants work and the 26th is refused", async () => {
    await licensed({ tenants: 25 });
    const s = await server();
    for (let at = 0; at < 25; at++) s.install("bot-" + at, "tenant-" + at);
    expect(tenantsInUse()).toBe(25);
    expect(refusal(() => s.install("bot-25", "tenant-25"))).toEqual({ status: 409, error: "tenant_limit", limit: 25, used: 25 });
    expect(s.install("bot-26", "tenant-7").key).toBeDefined();
  });

  it("over the allowance, keeps every tenant working: more bots, sessions, rotate, recover, disable, restart", async () => {
    await licensed({ tenants: 2 });
    const s = await server();
    const north = s.install("north-1", "north");
    s.install("south-1", "south", "leaver");
    // The licence lapses: one tenant is allowed and two are here.
    await licensed({ tenants: 2, expiresAt: day(-30) });
    expect(tenantAllowance().limit).toBe(1);
    expect(refusal(() => s.install("east-1", "east"))).toEqual({ status: 409, error: "tenant_licence_required", limit: 1, used: 2 });
    expect(s.install("north-2", "north").key).toBeDefined();
    expect(s.install("south-2", "south").key).toBeDefined();
    const client = createPlatformClient({ endpoint: s.endpoint("north-1"), token: north.key!, tenant: "north" });
    expect((await client.createSession({ subject: "u1", resource: "r1", permissions: ["read"], ttlSeconds: 30 })).token).toBeTruthy();
    expect(s.host.configure("north-1", "rotate", "admin", "north").key).toBeDefined();
    // A held installation still counts for its tenant, and recovers.
    s.manager.revokeMintedBy("leaver");
    expect(s.manager.platform("south-1")?.held).toBe(true);
    expect(tenantsInUse()).toBe(2);
    expect(refusal(() => s.install("east-1", "east"))).toMatchObject({ error: "tenant_licence_required", used: 2 });
    expect(s.host.configure("south-1", "recover", "admin", "south").key).toBeDefined();
    s.restart();
    expect(tenantsInUse()).toBe(2);
    expect(refusal(() => s.install("east-1", "east"))).toMatchObject({ used: 2 });
    expect(s.host.configure("north-2", "disable", "admin", "north").key).toBeUndefined();
    expect(tenantsInUse()).toBe(2);
  });

  it("counts a tenant whose installation is on hold after the bot's key owner left", async () => {
    const s = await server();
    s.manager.enable("north-1", "keyowner");
    s.host.configure("north-1", "enable", "admin", "north");
    s.manager.revokeMintedBy("keyowner");
    expect(s.manager.platform("north-1")?.held).toBe(true);
    expect(tenantsInUse()).toBe(1);
    expect(refusal(() => s.install("south-1", "south"))).toEqual({ status: 409, error: "tenant_licence_required", limit: 1, used: 1 });
  });

  it("frees a tenant's place when its last installation goes", async () => {
    const s = await server();
    s.install("north-1", "north");
    s.install("north-2", "north");
    s.host.configure("north-1", "disable", "admin", "north");
    expect(refusal(() => s.install("south-1", "south"))).toMatchObject({ used: 1 });
    s.manager.removeForBot("north-2");
    expect(tenantsInUse()).toBe(0);
    expect(s.install("south-1", "south").key).toBeDefined();
    // The bot keeps its tenant binding: it may come back only as north, and then north needs a place too.
    expect(refusal(() => s.install("north-1", "south"))).toMatchObject({ error: "tenant_mismatch" });
    expect(refusal(() => s.install("north-1", "north"))).toEqual({ status: 409, error: "tenant_licence_required", limit: 1, used: 1 });
  });

  it("restores a journal with more tenants than the server allows, and recovers them all", async () => {
    await licensed({ tenants: 3 });
    const s = await server();
    for (const tenant of ["north", "south", "east"]) s.install(tenant + "-1", tenant);
    const dir = temp("omb-tenants-backup-");
    const key = join(dir, "key"), archive = join(dir, "snapshot");
    writeFileSync(key, randomBytes(32), { mode: 0o600 });
    expect(await backupPlatform(s.home, key, archive)).toMatchObject({ installations: 3 });
    await loadEnterpriseLayer({ dir: join(tmpdir(), "omb-enterprise-absent"), licenseKey: undefined });
    s.host.close();
    rmSync(join(s.home, "platform-v1"), { recursive: true });
    await readPlatformBackup(key, archive, s.home);
    s.restart();
    expect(tenantsInUse()).toBe(3);
    for (const tenant of ["north", "south", "east"]) expect(s.host.configure(tenant + "-1", "recover", "admin", tenant).key).toBeDefined();
    expect(s.install("north-2", "north").key).toBeDefined();
    expect(refusal(() => s.install("west-1", "west"))).toEqual({ status: 409, error: "tenant_licence_required", limit: 1, used: 3 });
  });

  it("reports tenants and tenants in use beside seats on the licence route", async () => {
    await licensed({ tenants: 25 });
    const s = await server();
    s.install("north-1", "north");
    expect(licenseForSettings(licenseState())).toMatchObject({ valid: true, tenants: 25, tenantsUsed: 1 });
    registerTenantSources(null);
    expect(licenseForSettings(licenseState())).toMatchObject({ tenantsUsed: null });
  });
});

describe("installations only the journal holds", () => {
  it("a bot-api.json older than the journal: counted, recover adopts it, bot deletion frees it", async () => {
    const s = await server();
    s.manager.enable("north-1");
    const before = readFileSync(join(s.home, "bot-api.json"), "utf8");
    s.host.configure("north-1", "enable", "admin", "north");
    s.host.close();
    writeFileSync(join(s.home, "bot-api.json"), before);
    s.restart();
    expect(s.manager.platform("north-1")).toBeUndefined();
    expect(tenantsInUse()).toBe(1);
    expect(refusal(() => s.install("south-1", "south"))).toMatchObject({ error: "tenant_licence_required", used: 1 });
    expect(s.host.configure("north-1", "recover", "admin", "north").key).toBeDefined();
    s.host.forget("north-1");
    s.manager.removeForBot("north-1");
    expect(tenantsInUse()).toBe(0);
    expect(s.install("south-1", "south").key).toBeDefined();
  });

  it("Bot API switched off: held in the journal only, still counted, freed when the bot goes", async () => {
    const s = await server();
    s.install("north-1", "north");
    s.manager.disable("north-1");
    expect(s.manager.platform("north-1")).toBeUndefined();
    expect(tenantsInUse()).toBe(1);
    expect(refusal(() => s.install("south-1", "south"))).toMatchObject({ used: 1 });
    s.host.forget("north-1");
    expect(tenantsInUse()).toBe(0);
    expect(s.install("south-1", "south").key).toBeDefined();
  });
});
