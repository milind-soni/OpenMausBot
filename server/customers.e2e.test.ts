// Settings → Customers on a real server: who may read and change its tenants, and one tenant from adding to removing it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import WebSocket from "ws";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { createPlatformClient } from "../packages/mausbot-sdk/src/index.ts";
import { EXTENSION_LINK_PATH, EXTENSION_LINK_TICKET_PATH, LINK_PROTOCOL } from "../shared/browser-link.ts";
import type { CustomerTest } from "../shared/customers.ts";
import { MIN_EXTENSION_VERSION } from "../shared/mausbot-protocol.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { tenantLicence } from "./testing/tenant-licence.ts";

const layer = existsSync(join(import.meta.dirname, "..", "enterprise", "server", "index.ts"));
const context = { subject: "staff-27", resource: "case-18" };
type Answer = { status: number; body: any; text: string };

async function setup(licence?: ReturnType<typeof tenantLicence>, mode = "happy", env: Record<string, string> = {}) {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: mode, ...env }, undefined, undefined, undefined, licence);
  const { url, dataDir } = fixture.info;
  const ask = async (method: string, path: string, headers: Record<string, string>, body?: object): Promise<Answer> => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : undefined };
  };
  const shell = { host: new URL(url).host };
  /** Signs a browser in with a code `asked` for. */
  const browser = async (asked: Record<string, string> = shell, scopes = ["admin", "client"]) => {
    const { body } = await ask("POST", "/api/auth/pairing", asked, { label: "Chrome", scopes });
    const response = await fetch(url + "/api/auth/pair", { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify({ code: body.code, label: "Chrome", cookie: true }) });
    expect(response.status).toBe(200);
    return { origin: url, cookie: response.headers.get("set-cookie")!.split(";")[0]! };
  };
  const script = async () => {
    const { body } = await ask("POST", "/api/auth/pairing", shell, { label: "Script", scopes: ["admin", "client"], tokenTtlMs: 3_600_000 });
    const { body: paired } = await ask("POST", "/api/auth/pair", shell, { code: body.code, label: "Script" });
    return { authorization: "Bearer " + paired.token };
  };
  const instanceId = (await ask("GET", "/api/bots?messages=0", shell)).body.bots[0].modelSelection.instanceId as string;
  const model = (await ask("GET", "/api/bots?messages=0", shell)).body.bots[0].modelSelection.model as string;
  const add = (who: Record<string, string>, customer: string) => ask("POST", "/api/customers", who, { customer, name: "Piper", instructions: "Be brief.", modelSelection: { instanceId, model } });
  const change = (who: Record<string, string>, body: object) => ask("POST", "/api/customers/change", who, body);
  return { url, dataDir, ask, shell, browser, script, add, change,
    list: async (who: Record<string, string>) => (await ask("GET", "/api/customers", who)).body,
    close: async () => { try { await fixture.close(); } finally { if (licence) await removeTempDir(licence.dir); } } };
}

/** Every file under `dir`, as text. */
function kept(dir: string): string {
  return readdirSync(dir).map((name) => {
    const path = join(dir, name);
    const info = statSync(path, { throwIfNoEntry: false });
    return !info ? "" : info.isDirectory() ? kept(path) : info.isFile() ? readFileSync(path, "latin1") : "";
  }).join("\n");
}

it("shows nothing on a server that serves no tenants, and refuses a change there", async () => {
  const s = await setup();
  try {
    const admin = await s.browser();
    expect(await s.list(admin)).toEqual({ shown: false });
    expect((await s.ask("GET", "/api/config", admin)).body).not.toHaveProperty("customers");
    expect(await s.add(admin, "north")).toMatchObject({ status: 404, body: { error: "not_used_here" } });
  } finally { await s.close(); }
}, hostTimeout(120_000));

it("takes changes only from a browser signed in with a link made on the server", async () => {
  const licence = layer ? tenantLicence(3) : undefined;
  const s = await setup(licence);
  try {
    const { bot } = (await s.ask("POST", "/api/bots", s.shell, { name: "First" })).body;
    await s.ask("POST", `/api/bots/${bot.id}/bot-api`, s.shell, { enabled: true });
    expect((await s.ask("POST", `/api/bots/${bot.id}/bot-api/platform`, s.shell, { action: "enable", tenant: "first" })).status).toBe(200);
    expect((await s.ask("GET", "/api/config", await s.browser())).body.customers).toBe(true);
    expect((await s.ask("GET", "/api/config", await s.browser(s.shell, ["client"]))).body, "a member hears nothing of it").not.toHaveProperty("customers");
    const admin = await s.browser(), token = await s.script();
    const changes = [["POST", "/api/customers", { customer: "north", name: "Piper", modelSelection: { instanceId: "claude", model: "sonnet" } }],
      ["POST", "/api/customers/change", { action: "keys", customer: "first", botId: bot.id }],
      ["POST", "/api/customers/change", { action: "pause", customer: "first" }],
      ["POST", "/api/customers/change", { action: "remove", customer: "first", confirm: "first" }],
      ["POST", "/api/customers/test", { customer: "first", botId: bot.id, message: "Hello" }]] as const;
    const refused = async (who: Record<string, string>, error?: string) => {
      for (const [method, path, body] of changes) {
        const answer = await s.ask(method, path, who, body);
        expect(answer.status, `${path} ${answer.text}`).toBe(403);
        if (error) expect(answer.body.error).toBe(error);
        expect(answer.text).not.toMatch(/om(?:p|w|mon)_/);
      }
    };
    const member = await s.browser(s.shell, ["client"]);
    await refused(member);
    expect((await s.ask("GET", "/api/customers", member)).status).toBe(403);
    await refused(token, "confirm_on_server");
    await refused({ origin: s.url, cookie: admin.cookie.split("=")[0] + "=" + token.authorization.slice(7) }, "confirm_on_server");
    await refused({ ...admin, origin: "https://elsewhere.example" });
    await refused(s.shell, "confirm_on_server");
    await refused({ ...s.shell, origin: s.url }, "confirm_on_server");
    const outside = { "x-forwarded-for": "203.0.113.9", "x-forwarded-host": new URL(s.url).host, "x-forwarded-proto": "http" };
    await refused(await s.browser({ ...token, ...outside }), "confirm_on_server");
    await refused(await s.browser({ ...admin, ...outside }), "confirm_on_server");
    expect(await s.list(token)).toMatchObject({ shown: true, locked: "confirm_on_server", command: expect.stringMatching(/pair --port \d+$/), customers: [{ id: "first", bots: [{ state: "on" }] }] });
    expect(await s.list(admin)).toMatchObject({ shown: true, locked: null, sandboxOff: true });
    // The installation route still answers only on the server itself, whoever asks.
    expect(await s.ask("POST", `/api/bots/${bot.id}/bot-api/platform`, { ...admin, ...outside }, { action: "rotate", tenant: "first" })).toMatchObject({ status: 403, body: { error: "admin_origin_required" } });
  } finally { await s.close(); }
}, hostTimeout(120_000));

it.skipIf(!layer)("adds, tests, stops, reopens and removes a tenant, and shows its keys once", async () => {
  const s = await setup(tenantLicence(2));
  try {
    const admin = await s.browser();
    expect(await s.list(admin)).toMatchObject({ shown: true, locked: null, used: 0, limit: 2, licensed: true, customers: [] });
    const added = await s.add(admin, "north");
    expect(added, added.text).toMatchObject({ status: 201, body: { view: { used: 1, customers: [{ id: "north", bots: [{ name: "Piper", state: "on", answers: 0 }] }] } } });
    const [keys] = added.body.keys;
    expect(Object.keys(keys).sort()).toEqual(["botId", "endpoint", "id", "key", "monitorKey", "tenant", "workerKey"]);
    const profile = (await s.ask("GET", "/api/bots?messages=0", s.shell)).body.bots.find((one: any) => one.id === keys.botId);
    expect(profile).toMatchObject({ name: "Piper", soul: "Be brief.", approvalMode: "ask", computer: "off", browser: false, visibility: "admins" });
    expect(await s.add(admin, "north")).toMatchObject({ status: 409, body: { error: "customer_exists" } });
    expect((await s.add(admin, "south")).status).toBe(201);
    const bots = async () => (await s.ask("GET", "/api/bots?messages=0", s.shell)).body.bots.length;
    const before = await bots();
    expect(await s.add(admin, "east")).toMatchObject({ status: 409, body: { error: "tenant_limit", limit: 2, used: 2 } });
    expect(await bots(), "the bot made for the refused tenant goes again").toBe(before);
    for (const wrong of [{ customer: "a b" }, { name: "Pi\u0007per" }, { name: "x".repeat(101) }]) {
      expect(await s.ask("POST", "/api/customers", admin, { customer: "west", name: "Piper", modelSelection: { instanceId: "x", model: "y" }, ...wrong })).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    }
    const broken = await fetch(s.url + "/api/customers", { method: "POST", headers: { ...admin, "content-type": "application/json" }, body: "{" });
    expect([broken.status, await broken.json()]).toEqual([400, { error: "invalid_request" }]);

    const client = createPlatformClient({ endpoint: keys.endpoint, token: keys.key, tenant: "north" });
    const run = await client.send({ ...context, message: "Hello" }, { idempotencyKey: "first" });
    await expect.poll(() => client.get(run.id), { timeout: hostTimeout(20_000), interval: 100 }).toMatchObject({ status: "completed" });
    const north = async () => (await s.list(admin)).customers.find((one: any) => one.id === "north").bots[0];
    expect(await north()).toMatchObject({ answers: 1, failures: 0, lastActivityAt: expect.any(Number) });

    const test = await s.ask("POST", "/api/customers/test", admin, { customer: "north", botId: keys.botId, message: "Are you there?" });
    expect(test.status, test.text).toBe(202);
    const result = async () => (await s.ask("GET", "/api/customers/test/" + test.body.id, admin)).body as CustomerTest;
    await expect.poll(result, { timeout: hostTimeout(20_000), interval: 100 }).toMatchObject({ status: "answered", reply: expect.stringContaining("hello from fake claude") });
    expect((await client.list()).runs, "a test is not the tenant's").toHaveLength(1);
    expect(await north()).toMatchObject({ answers: 1 });

    expect(await s.change(admin, { action: "pause", customer: "north" })).toMatchObject({ status: 200, body: { keys: [] } });
    expect(await north()).toMatchObject({ state: "off", answers: 1 });
    await expect(client.list()).rejects.toMatchObject({ status: 403 });
    expect(await s.ask("POST", "/api/customers/test", admin, { customer: "north", botId: keys.botId, message: "Hi" })).toMatchObject({ status: 409, body: { error: "customer_off" } });
    const { bot: later } = (await s.ask("POST", "/api/bots", s.shell, { name: "Later" })).body;
    await s.ask("POST", `/api/bots/${later.id}/bot-api`, s.shell, { enabled: true });
    const issued = await s.ask("POST", `/api/bots/${later.id}/bot-api/platform`, s.shell, { action: "enable", tenant: "north" });
    expect(issued.body).toMatchObject({ paused: true });
    await expect(createPlatformClient({ endpoint: issued.body.endpoint, token: issued.body.key, tenant: "north" }).list(), "a bot added for a stopped customer").rejects.toMatchObject({ status: 403, code: "paused" });
    await s.ask("POST", `/api/bots/${later.id}/bot-api/platform`, s.shell, { action: "disable", tenant: "north" });
    await s.ask("DELETE", `/api/bots/${later.id}`, s.shell);
    expect(await s.change(admin, { action: "resume", customer: "north" })).toMatchObject({ status: 200, body: { keys: [], failed: [] } });
    expect((await client.list()).runs).toHaveLength(1);

    const replaced = await s.change(admin, { action: "keys", customer: "north", botId: keys.botId });
    expect(replaced.body.keys).toMatchObject([{ id: keys.id, botId: keys.botId, tenant: "north", key: expect.not.stringMatching(keys.key) }]);
    await expect(client.list()).rejects.toMatchObject({ status: 401 });
    const renewed = createPlatformClient({ endpoint: keys.endpoint, token: replaced.body.keys[0].key, tenant: "north" });
    expect((await renewed.list()).runs).toHaveLength(1);

    await s.ask("POST", `/api/bots/${keys.botId}/bot-api/platform`, s.shell, { action: "pause", tenant: "north" });
    expect(await s.change(admin, { action: "remove", customer: "north", confirm: "nort" })).toMatchObject({ status: 400, body: { error: "confirm_mismatch" } });
    expect(await s.change(admin, { action: "remove", customer: "north", confirm: "north" })).toMatchObject({ status: 200, body: { view: { used: 1 } } });
    await expect(renewed.list()).rejects.toMatchObject({ status: 401 });
    expect(await bots(), "its bot and chats stay").toBe(before);
    expect(await s.change(admin, { action: "resume", customer: "north" })).toMatchObject({ status: 404, body: { error: "no_such_customer" } });

    await expect.poll(() => kept(join(s.dataDir, "admin-activity")).match(/bot-api\.platform\.[a-z]+/g) ?? [], { timeout: hostTimeout(5_000) }).toEqual(["bot-api.platform.enable", "bot-api.platform.enable", "bot-api.platform.test", "bot-api.platform.pause", "bot-api.platform.enable", "bot-api.platform.disable", "bot-api.platform.resume",
      "bot-api.platform.rotate", "bot-api.platform.pause", "bot-api.platform.disable"]);
    const everything = kept(s.dataDir) + JSON.stringify(await s.list(admin));
    for (const issued of [keys, replaced.body.keys[0]]) for (const name of ["key", "workerKey", "monitorKey"]) expect(everything).not.toContain(issued[name]);
  } finally { await s.close(); }
}, hostTimeout(180_000));

it("keeps a stopped tenant stopped through a hold, new keys and a new bot, and can remove it", async () => {
  const s = await setup();
  try {
    const install = async (name: string) => {
      const { bot } = (await s.ask("POST", "/api/bots", s.shell, { name })).body;
      await s.ask("POST", `/api/bots/${bot.id}/bot-api`, s.shell, { enabled: true });
      return (await s.ask("POST", `/api/bots/${bot.id}/bot-api/platform`, s.shell, { action: "enable", tenant: "north" })).body as { id: string; key: string; endpoint: string; paused?: true };
    };
    const botOf = ({ endpoint }: { endpoint: string }) => endpoint.slice(endpoint.lastIndexOf("/") + 1);
    const works = (issued: { key: string; endpoint: string }) => createPlatformClient({ endpoint: issued.endpoint, token: issued.key, tenant: "north" }).list();
    const first = await install("First");
    const admin = await s.browser();
    const states = async () => (await s.list(admin)).customers.map(({ id, bots }: any) => [id, ...bots.map((bot: any) => bot.state + (bot.paused ? " stopped" : ""))]);
    // As a restored backup leaves it.
    const db = new DatabaseSync(join(s.dataDir, "platform-v1", "runs.db"));
    const hold = (id: string) => db.prepare("UPDATE protection SET held=1 WHERE installation=?").run(id);
    try {
      hold(first.id);
      expect(await states()).toEqual([["north", "hold"]]);
      expect(await s.change(admin, { action: "pause", customer: "north" })).toMatchObject({ status: 200, body: { failed: [] } });
      expect(await states()).toEqual([["north", "hold stopped"]]);
      const { body } = await s.change(admin, { action: "keys", customer: "north", botId: botOf(first) });
      await expect(works(body.keys[0])).rejects.toMatchObject({ status: 403, code: "paused" });
      const second = await install("Second");
      expect(second).toMatchObject({ paused: true });
      expect(await states()).toEqual([["north", "off stopped", "off stopped"]]);

      hold(second.id);
      const again = await s.change(admin, { action: "resume", customer: "north" });
      expect(again.body).toMatchObject({ failed: [], keys: [{ botId: botOf(second) }] });
      expect(await states()).toEqual([["north", "on", "on"]]);
      await Promise.all([works(body.keys[0]), works(again.body.keys[0])]);

      hold(second.id);
      expect(await s.change(admin, { action: "remove", customer: "north", confirm: "north" })).toMatchObject({ status: 200, body: { failed: [], view: { shown: false } } });
      // Its bots stay, so the same person's next customer starts afresh.
      await s.ask("POST", `/api/bots/${botOf(first)}/bot-api`, s.shell, { enabled: true });
      expect((await s.ask("POST", `/api/bots/${botOf(first)}/bot-api/platform`, s.shell, { action: "enable", tenant: "north" })).body).not.toHaveProperty("paused");
      await s.change(admin, { action: "pause", customer: "north" });
      await s.ask("DELETE", `/api/bots/${botOf(first)}`, s.shell);
      expect(await s.list(admin), "a customer whose last bot was deleted is gone").toEqual({ shown: false });
    } finally { db.close(); }
    await expect.poll(() => kept(join(s.dataDir, "admin-activity")).match(/bot-api\.platform\.[a-z]+/g)?.map((action) => action.slice(17)) ?? [], { timeout: hostTimeout(5_000) })
      .toEqual(["enable", "pause", "recover", "enable", "recover", "resume", "resume", "disable", "disable", "enable", "pause"]);
  } finally { await s.close(); }
}, hostTimeout(120_000));

it("stops a change whose sender signs out before its body arrives", async () => {
  const s = await setup();
  try {
    const { bot } = (await s.ask("POST", "/api/bots", s.shell, { name: "First" })).body;
    await s.ask("POST", `/api/bots/${bot.id}/bot-api`, s.shell, { enabled: true });
    await s.ask("POST", `/api/bots/${bot.id}/bot-api/platform`, s.shell, { action: "enable", tenant: "north" });
    const admin = await s.browser();
    const body = JSON.stringify({ action: "keys", customer: "north", botId: bot.id });
    let sent!: ReturnType<typeof request>;
    const answered = new Promise<{ status?: number; text: string }>((resolve, reject) => {
      sent = request(s.url + "/api/customers/change", { method: "POST", headers: { ...admin, "content-type": "application/json", "content-length": body.length, expect: "100-continue" } }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (part) => { text += part; }).on("end", () => resolve({ status: response.statusCode, text }));
      }).on("error", reject);
    });
    // The server has the request, and waits for the rest of its body.
    await new Promise<void>((resolve) => { sent.on("continue", () => { sent.write(body.slice(0, 10), () => resolve()); }); });
    const { sessions } = (await s.ask("GET", "/api/auth/sessions", s.shell)).body;
    for (const one of sessions) await s.ask("DELETE", "/api/auth/sessions/" + one.id, s.shell);
    sent.end(body.slice(10));
    const { status, text } = await answered;
    expect([status, JSON.parse(text)]).toEqual([401, { error: "session_ended" }]);
    expect(kept(join(s.dataDir, "admin-activity"))).not.toContain("bot-api.platform.rotate");
  } finally { await s.close(); }
}, hostTimeout(120_000));

it("lets one tenant in without a licence and says what a second needs", async () => {
  const s = await setup();
  try {
    const { bot } = (await s.ask("POST", "/api/bots", s.shell, { name: "First" })).body;
    await s.ask("POST", `/api/bots/${bot.id}/bot-api`, s.shell, { enabled: true });
    await s.ask("POST", `/api/bots/${bot.id}/bot-api/platform`, s.shell, { action: "enable", tenant: "first" });
    const admin = await s.browser();
    expect(await s.list(admin)).toMatchObject({ shown: true, licensed: false, used: 1, limit: 1 });
    expect(await s.add(admin, "north")).toMatchObject({ status: 409, body: { error: "tenant_licence_required", limit: 1, used: 1 } });
    expect((await s.change(admin, { action: "pause", customer: "first" })).status).toBe(200);
  } finally { await s.close(); }
}, hostTimeout(120_000));

it.skipIf(!layer)("keeps every tenant manageable after the licence has expired, and adds none", async () => {
  const s = await setup(tenantLicence(5, "2026-02-01"));
  try {
    const { bot } = (await s.ask("POST", "/api/bots", s.shell, { name: "First" })).body;
    await s.ask("POST", `/api/bots/${bot.id}/bot-api`, s.shell, { enabled: true });
    await s.ask("POST", `/api/bots/${bot.id}/bot-api/platform`, s.shell, { action: "enable", tenant: "first" });
    const admin = await s.browser();
    expect(await s.list(admin)).toMatchObject({ shown: true, licensed: false, used: 1, limit: 1 });
    expect(await s.add(admin, "north")).toMatchObject({ status: 409, body: { error: "tenant_licence_required" } });
    expect((await s.change(admin, { action: "keys", customer: "first", botId: bot.id })).body.keys).toHaveLength(1);
  } finally { await s.close(); }
}, hostTimeout(120_000));

it("says plainly why a test message failed", async () => {
  const s = await setup(undefined, "not-logged-in");
  try {
    const { bot } = (await s.ask("POST", "/api/bots", s.shell, { name: "First" })).body;
    await s.ask("POST", `/api/bots/${bot.id}/bot-api`, s.shell, { enabled: true });
    await s.ask("POST", `/api/bots/${bot.id}/bot-api/platform`, s.shell, { action: "enable", tenant: "first" });
    const admin = await s.browser();
    const { body } = await s.ask("POST", "/api/customers/test", admin, { customer: "first", botId: bot.id, message: "Hello" });
    const result = async () => (await s.ask("GET", "/api/customers/test/" + body.id, admin)).body;
    await expect.poll(async () => (await result()).status, { timeout: hostTimeout(30_000), interval: 100 }).toBe("failed");
    expect(await result()).toEqual({ status: "failed", reason: "engine_auth" });
  } finally { await s.close(); }
}, hostTimeout(120_000));

it("takes no change while a bot's tab in someone's Chrome stands on this server's own page", async () => {
  const id = "abcdefghijklmnopabcdefghijklmnop", extension = { origin: "chrome-extension://" + id }, installation = "mbx_AAAAAAAAAAAAAAAAAAAAAA";
  const s = await setup(undefined, "happy", { OMB_EXTENSION_IDS: id });
  let link: WebSocket | undefined;
  try {
    const { bot } = (await s.ask("POST", "/api/bots", s.shell, { name: "First" })).body;
    await s.ask("POST", `/api/bots/${bot.id}/bot-api`, s.shell, { enabled: true });
    await s.ask("POST", `/api/bots/${bot.id}/bot-api/platform`, s.shell, { action: "enable", tenant: "first" });
    const admin = await s.browser();
    const { code } = (await s.ask("POST", "/api/auth/pairing", s.shell, { label: "MausBot", scopes: ["admin", "client"] })).body;
    const { token } = (await s.ask("POST", "/api/auth/pair", extension, { code, label: "MausBot", installation })).body;
    const asked = await s.ask("POST", EXTENSION_LINK_TICKET_PATH, { authorization: "Bearer " + token }, { installation });
    expect(asked.status, asked.text).toBe(201);
    link = new WebSocket(s.url.replace("http", "ws") + EXTENSION_LINK_PATH + "?ticket=" + asked.body.ticket, { headers: extension });
    const frames: string[] = [];
    link.on("message", (data) => frames.push(JSON.parse(String(data)).t));
    await new Promise((resolve, reject) => { link!.once("open", resolve); link!.once("error", reject); });
    const say = async (frame: object, answer: string) => {
      const heard = frames.length;
      link!.send(JSON.stringify({ v: 1, ...frame }));
      await expect.poll(() => frames.slice(heard)).toContain(answer);
    };
    await say({ t: "hello", protocol: LINK_PROTOCOL, extensionVersion: MIN_EXTENSION_VERSION, chromeVersion: "141.0.0.0", installation, capabilities: [] }, "welcome");
    /** A bot's tab is at `url`, as this server has heard once it answers the ping after it. */
    const tabAt = async (event: string, url: string) => {
      link!.send(JSON.stringify({ v: 1, t: "event", event, grant: "tg_AAAAAAAAAAAAAAAA", botId: bot.id, via: "open", url, title: "" }));
      await say({ t: "ping", at: 1 }, "pong");
    };
    await tabAt("tab.granted", "https://example.com/");
    expect((await s.change(admin, { action: "pause", customer: "first" })).status).toBe(200);
    await tabAt("tab.navigated", s.url + "/?settings=customers");
    const refused = await s.change(admin, { action: "keys", customer: "first", botId: bot.id });
    expect(refused).toMatchObject({ status: 409, body: { error: "bot_on_page" } });
    await tabAt("tab.navigated", "https://example.com/");
    expect(await s.change(admin, { action: "resume", customer: "first" }), "a moment later").toMatchObject({ status: 409, body: { error: "bot_on_page" } });
    expect(await s.list(admin)).toMatchObject({ locked: null, customers: [{ id: "first", bots: [{ state: "off" }] }] });
  } finally { link?.terminate(); await s.close(); }
}, hostTimeout(120_000));
