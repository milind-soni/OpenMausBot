import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { requiredScope } from "../request-auth.ts";
import { WebhookManager } from "../webhooks.ts";
import { dispatchRoutes } from "./table.ts";
import { createWebhookRoutes } from "./webhooks.ts";

const servers: Server[] = [];
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const made = mkdtempSync(join(tmpdir(), "omb-webhook-routes-"));
  folders.push(made);
  return made;
}
const manager = (file: string, barred?: (id: string) => boolean) => new WebhookManager({ file, barred, botState: (botId) => botId.startsWith("bot-") ? "ready" : "missing", enqueue: () => ({ id: "run-1" }), roomMember: () => ({ ok: true }),
  roomPost: async (trigger) => ({ posted: true, attachments: 0, threadId: `${trigger.groupId}-thread` }) });

async function serve(seen: (botId: string) => boolean = () => true, file = join(folder(), "webhooks.json"), seesRoom: (groupId: string) => boolean = () => true,
  team?: { person: string; lost: ReadonlySet<string> }) {
  const webhooks: WebhookManager = manager(file, team && ((id) => {
    const work = webhooks.work(id);
    return team.lost.has(work?.maker ?? "") || team.lost.has(`${work?.maker} on ${work?.botId}`);
  }));
  const routes = [createWebhookRoutes({ webhooks, ingress: () => ({ available: true, baseUrl: "http://127.0.0.1:8800" }), visible: () => ({ everything: false, bot: seen, group: seesRoom }),
    ...(team ? { maker: () => team.person } : {}) })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // As the server answers a refusal the manager throws: its status and message.
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody })
      .catch((error: { status?: number; message?: string }) => { json(res, error.status ?? 500, { error: error.message }); return true; });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { webhooks, file, call };
}

describe("whose a webhook is", () => {
  it("is whoever made it, and changing it leaves it theirs while they have the bot", async () => {
    const team = { person: "p_ada", lost: new Set<string>() };
    const { webhooks, call } = await serve(undefined, undefined, undefined, team);
    const { webhook } = (await call("POST", "/api/webhooks", { name: "Orders", prompt: "Look", botId: "bot-a" })).body;
    expect(webhook).not.toHaveProperty("maker");
    team.person = "p_ben";
    for (const patch of [{ name: "Orders, all" }, { prompt: "Look twice" }, { enabled: false }, { enabled: true }]) {
      const answer = await call("PATCH", `/api/webhooks/${webhook.id}`, patch);
      expect(answer).toMatchObject({ status: 200, body: { webhook: patch } });
      expect(answer.body.webhook).not.toHaveProperty("maker");
    }
    expect(webhooks.work(webhook.id)?.maker).toBe("p_ada");
    expect(JSON.stringify((await call("GET", "/api/webhooks")).body)).not.toContain("p_ada");
  });

  it("is taken over, once its maker lost the bot or it is nobody's, by writing its instructions, and only turning it on makes it nobody's", async () => {
    const team = { person: "p_ada", lost: new Set<string>() };
    const { webhooks, call } = await serve(undefined, undefined, undefined, team);
    const made = async (name: string) => (await call("POST", "/api/webhooks", { name, prompt: "Look", botId: "bot-a" })).body.webhook.id as string;
    const [on, renamed, written, both] = [await made("on"), await made("renamed"), await made("written"), await made("both")];
    const older = webhooks.create({ name: "older", prompt: "Look", botId: "bot-a" }).webhook.id;
    team.person = "p_ben";
    team.lost.add("p_ada");
    webhooks.endBarred();
    expect(webhooks.list().filter((hook) => hook.enabled).map((hook) => hook.name)).toEqual(["older"]);
    const whose = async (id: string, patch: unknown) => { await call("PATCH", `/api/webhooks/${id}`, patch); return webhooks.work(id)?.maker; };
    expect(await whose(on, { enabled: true })).toBeNull();
    expect(await whose(renamed, { name: "Renamed" })).toBe("p_ada");
    expect(await whose(written, { prompt: "Look twice" })).toBe("p_ben");
    expect(await whose(both, { enabled: true, prompt: "Look twice" })).toBe("p_ben");
    expect(await whose(older, { name: "Older" }), "nobody's until someone writes it").toBeNull();
    expect(await whose(older, { prompt: "Look twice" })).toBe("p_ben");
    webhooks.endBarred();
    expect(Object.fromEntries(webhooks.list().map((hook) => [hook.id, hook.enabled]))).toEqual({ [on]: true, [renamed]: false, [written]: false, [both]: true, [older]: true });
  });

  it("is taken over by the save that moves it to a bot its maker can't use", async () => {
    const team = { person: "p_ada", lost: new Set(["p_ada on bot-b"]) };
    const { webhooks, call } = await serve(undefined, undefined, undefined, team);
    const made = async (name: string) => (await call("POST", "/api/webhooks", { name, prompt: "Look", botId: "bot-a" })).body.webhook.id as string;
    const [written, on, moved, elsewhere] = [await made("written"), await made("on"), await made("moved"), await made("elsewhere")];
    team.person = "p_ben";
    const whose = async (id: string, patch: unknown) => { await call("PATCH", `/api/webhooks/${id}`, patch); return webhooks.work(id)?.maker; };
    expect(await whose(written, { botId: "bot-b", prompt: "Look twice", enabled: true })).toBe("p_ben");
    expect(await whose(on, { botId: "bot-b", enabled: true })).toBeNull();
    expect(await whose(moved, { botId: "bot-b" })).toBe("p_ada");
    expect(await whose(elsewhere, { botId: "bot-c", prompt: "Look twice" }), "she has that one").toBe("p_ada");
    webhooks.endBarred();
    expect(Object.fromEntries(webhooks.list().map((hook) => [hook.id, hook.enabled]))).toEqual({ [written]: true, [on]: true, [moved]: false, [elsewhere]: true });
  });

  it("is recorded nowhere off a team", async () => {
    const { file, call } = await serve();
    const { webhook } = (await call("POST", "/api/webhooks", { name: "Orders", prompt: "Look", botId: "bot-a" })).body;
    for (const patch of [{ prompt: "Look twice" }, { enabled: false }, { enabled: true }]) expect((await call("PATCH", `/api/webhooks/${webhook.id}`, patch)).status).toBe(200);
    expect(JSON.parse(readFileSync(file, "utf8")).webhooks[0]).not.toHaveProperty("maker");
  });
});

describe("a webhook's address for the person", () => {
  it("is an admin route that reads the kept address without replacing it, so a setup the bot made keeps working", async () => {
    expect(requiredScope("GET", "/api/webhooks/hook-1/address")).toBe("admin");
    const { webhooks, call } = await serve();
    const created = webhooks.create({ name: "Watcher", prompt: "Summarize it", botId: "bot-a" });
    const read = await call("GET", `/api/webhooks/${created.webhook.id}/address`);
    expect(read).toMatchObject({ status: 200, body: { credential: { url: `http://127.0.0.1:8800/hooks/${created.webhook.endpointId}/${created.secret}`, secret: created.secret } } });
    expect(read.body.webhook).not.toHaveProperty("sealedSecret");
    expect(webhooks.authorize(created.webhook.endpointId, created.secret)).toBe(true);
    // Replace address is the only way to a new one.
    const rotated = await call("POST", `/api/webhooks/${created.webhook.id}/rotate`);
    expect((await call("GET", `/api/webhooks/${created.webhook.id}/address`)).body.credential.secret).toBe(rotated.body.credential.secret);
    expect(webhooks.authorize(created.webhook.endpointId, created.secret)).toBe(false);
  });

  it("answers as for a missing id when the viewer cannot see the bot, and never mints one from before addresses were kept", async () => {
    const hidden = await serve((botId) => botId !== "bot-hidden");
    const theirs = hidden.webhooks.create({ name: "Hidden", prompt: "", botId: "bot-hidden" });
    expect(await hidden.call("GET", `/api/webhooks/${theirs.webhook.id}/address`)).toEqual({ status: 404, body: { error: "no such webhook" } });
    expect((await hidden.call("GET", "/api/webhooks")).body.webhooks).toEqual([]);
    for (const [method, suffix] of [["POST", "/test"], ["POST", "/rotate"], ["PATCH", ""], ["DELETE", ""]] as const) {
      expect(await hidden.call(method, `/api/webhooks/${theirs.webhook.id}${suffix}`, method === "PATCH" ? { name: "Mine" } : {})).toEqual({ status: 404, body: { error: "no such webhook" } });
    }
    expect(hidden.webhooks.list()).toEqual([expect.objectContaining({ id: theirs.webhook.id, name: "Hidden" })]);
    expect(hidden.webhooks.authorize(theirs.webhook.endpointId, theirs.secret)).toBe(true);
    // Into a bot this viewer cannot see: answered as for a bot that does not exist, and nothing is made.
    expect(await hidden.call("POST", "/api/webhooks", { name: "Into theirs", prompt: "", botId: "bot-hidden" })).toEqual(await hidden.call("POST", "/api/webhooks", { name: "Into theirs", prompt: "", botId: "gone-1" }));
    expect(await hidden.call("POST", "/api/webhooks", { name: "Into theirs", prompt: "", botId: "bot-hidden" })).toEqual({ status: 400, body: { error: "That MAUS no longer exists" } });
    expect(hidden.webhooks.list().map((hook) => hook.botId)).toEqual(["bot-hidden"]);
    expect((await hidden.call("POST", "/api/webhooks", { name: "Mine", prompt: "", botId: "bot-a" })).status).toBe(201);

    const file = join(folder(), "webhooks.json");
    const old = manager(file).create({ name: "Old", prompt: "", botId: "bot-a" });
    const disk = JSON.parse(readFileSync(file, "utf8"));
    delete disk.webhooks[0].sealedSecret;
    writeFileSync(file, JSON.stringify(disk));
    const legacy = await serve(() => true, file);
    expect(await legacy.call("GET", `/api/webhooks/${old.webhook.id}/address`)).toEqual({ status: 404, body: { error: "this address was made before addresses were kept", kept: false } });
    // The address a person copied before still works: reading never replaced it.
    expect(legacy.webhooks.authorize(old.webhook.endpointId, old.secret)).toBe(true);
    expect(legacy.webhooks.currentSecret(old.webhook.id, false)?.secret).toBeNull();
  });

  it("shows a room webhook, and what it posted, only to someone who sees the room as well as the bot", async () => {
    const member = await serve(() => true, undefined, (groupId) => groupId !== "room-private");
    member.webhooks.create({ name: "Open room", prompt: "", botId: "bot-a", delivery: "post", groupId: "room-open" });
    const closed = member.webhooks.create({ name: "Closed room", prompt: "", botId: "bot-a", delivery: "post", groupId: "room-private" });
    await member.webhooks.receive(closed.webhook.endpointId, closed.secret, { payload: { text: "The salary review moved to Friday" } });
    const listed = (await member.call("GET", "/api/webhooks")).body;
    expect(listed.webhooks.map((hook: { name: string }) => hook.name)).toEqual(["Open room"]);
    expect(listed.attempts).toEqual([]);
    expect(await member.call("GET", `/api/webhooks/${closed.webhook.id}/address`)).toEqual({ status: 404, body: { error: "no such webhook" } });
  });

  it("refuses to re-point a webhook at a bot or a room the viewer cannot see", async () => {
    const mixed = await serve((botId) => botId !== "bot-hidden", undefined, (groupId) => groupId !== "room-private");
    const mine = mixed.webhooks.create({ name: "Mine", prompt: "", botId: "bot-a" });
    // A target this viewer can see still moves.
    expect((await mixed.call("PATCH", `/api/webhooks/${mine.webhook.id}`, { botId: "bot-b" })).status).toBe(200);
    expect(await mixed.call("PATCH", `/api/webhooks/${mine.webhook.id}`, { botId: "bot-hidden" })).toEqual({ status: 404, body: { error: "no such webhook" } });
    expect(await mixed.call("PATCH", `/api/webhooks/${mine.webhook.id}`, { delivery: "post", groupId: "room-private" })).toEqual({ status: 404, body: { error: "no such webhook" } });
    expect(mixed.webhooks.list()).toEqual([expect.objectContaining({ id: mine.webhook.id, botId: "bot-b" })]);

    // Padding cannot slip a hidden id past the check: the manager trims before it stores, and so does the check.
    expect(await mixed.call("PATCH", `/api/webhooks/${mine.webhook.id}`, { botId: "  bot-hidden  " })).toEqual({ status: 404, body: { error: "no such webhook" } });
    expect((await mixed.call("PATCH", `/api/webhooks/${mine.webhook.id}`, { botId: "  bot-b  " })).status).toBe(200);
    expect(mixed.webhooks.list()).toEqual([expect.objectContaining({ id: mine.webhook.id, botId: "bot-b" })]);
  });
});
