import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { createPlatformClient, createSessionClient } from "../packages/mausbot-sdk/src/index.ts";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const context = { subject: "staff-27", resource: "case-18" };
const request = { idempotencyKey: "case-18-message-1" };

async function setup(mode: "happy" | "hang") {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: mode });
  const { url } = fixture.info;
  const admin = async (path: string, body?: object, status = 200) => {
    const res = await fetch(url + path, { method: body ? "POST" : "GET", headers: { origin: url, "content-type": "application/json" },
      body: body && JSON.stringify(body) });
    const response = await res.json() as any;
    expect(res.status, response.error).toBe(status);
    return response;
  };
  try {
    const bots = async () => (await admin("/api/bots")).bots;
    const create = async (name: string) => {
      const { bot } = await admin("/api/bots", { name }, 201);
      const path = "/api/bots/" + bot.id + "/bot-api";
      const api = await admin(path, { enabled: true });
      const install = (action: string) => admin(path + "/platform", { action });
      const { key, endpoint } = await install("enable");
      expect(key).toMatch(/^omp_/);
      expect(await install("enable")).not.toHaveProperty("key");
      return { id: bot.id, endpoint, key, api, install, path, client: createPlatformClient({ endpoint, token: key }) };
    };
    return { fixture, admin, bots, create };
  } catch (error) { await fixture.close(); throw error; }
}

it("runs the public SDK against two isolated installations and resumes only a scoped conversation", async () => {
  const { fixture, admin, create, bots } = await setup("happy");
  try {
    const a = await create("Support");
    const b = await create("Inventory");
    const backend = a.client;
    const grant = await backend.createSession({ ...context, permissions: ["read", "chat", "cancel"] });
    for (const token of [a.key, grant.token]) {
      const response = await fetch(fixture.info.url + "/api/bots", { headers: { authorization: "Bearer " + token } });
      expect(response.status).toBe(403);
    }
    const user = createSessionClient({ endpoint: a.endpoint, token: grant.token });
    const another = async (overrides: Partial<typeof context>) => createSessionClient({ endpoint: a.endpoint,
      token: (await backend.createSession({ ...context, ...overrides, permissions: ["read", "chat", "cancel"] })).token });
    const send = () => user.send({ message: "Summarise my case" }, request);
    const [run, duplicate] = await Promise.all([send(), send()]);
    expect(duplicate.id).toBe(run.id);
    const poll = { timeout: hostTimeout(40_000), interval: 150 };
    await expect.poll(() => user.get(run.id), poll).toMatchObject({ status: "completed", reply: "hello from fake claude" });
    expect(await send()).toMatchObject({ id: run.id, status: "completed" });
    await expect(user.send({ message: "edited" }, request)).rejects.toMatchObject({ status: 409 });
    await expect(b.client.get(run.id)).rejects.toMatchObject({ status: 404 });
    await expect(createSessionClient({ endpoint: b.endpoint, token: grant.token }).get(run.id)).rejects.toMatchObject({ status: 401 });
    await expect(createPlatformClient({ endpoint: a.endpoint, token: a.api.key }).list()).rejects.toMatchObject({ status: 401 });
    for (const other of [await another({ resource: "another" }), await another({ subject: "stranger" })]) {
      expect(await other.list()).toEqual({ runs: [] });
      expect(await other.events()).toEqual({ events: [] });
      await expect(other.get(run.id)).rejects.toMatchObject({ status: 404 });
      await expect(other.send({ parentId: run.id, message: "read" }, request)).rejects.toMatchObject({ status: 404 });
    }
    const next = await user.send({ message: "Continue", parentId: run.id }, { idempotencyKey: "next" });
    await expect.poll(() => user.get(next.id), poll).toMatchObject({ status: "completed" });
    await expect(user.send({ message: "Fork", parentId: run.id }, { idempotencyKey: "fork" })).rejects.toMatchObject({ code: "not_latest" });
    const tasks = (await bots()).find((item: { id: string }) => item.id === a.id).tasks.filter((t: { botApi: boolean }) => t.botApi);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ approvalMode: "ask" });
    expect(tasks[0].botApiAsOwner).toBeFalsy();
    const dump = JSON.parse(readFileSync(join(fixture.info.dataDir, "fake-claude-dump.json"), "utf8"));
    expect(dump.argv).toContain("--restricted");
    expect(Object.keys(dump.mcpConfig?.mcpServers ?? {})).toEqual([]);
    const changes = (await user.events()).events;
    expect(changes.filter(change => change.status === "completed")).toHaveLength(2);
    expect((await user.events(changes.at(-1)!.cursor)).events).toEqual([]);
    expect(readFileSync(join(fixture.info.dataDir, "bot-api.json"), "utf8")).not.toContain(a.key);
    const handoff = await fetch(a.api.url, {
      method: "POST", headers: { authorization: "Bearer " + a.api.key, "content-type": "application/json" },
      body: JSON.stringify({ message: "Operator handoff", thread: tasks[0].threadId }),
    });
    expect(handoff.status).toBe(200);
    await expect(user.send({ parentId: next.id, message: "Continue" }, { idempotencyKey: "handoff" }))
      .rejects.toMatchObject({ code: "not_latest" });
    const rotated = await a.install("rotate");
    await expect(backend.list()).rejects.toMatchObject({ status: 401 });
    await expect(user.get(run.id)).rejects.toMatchObject({ status: 401 });
    const replacement = createPlatformClient({ endpoint: a.endpoint, token: rotated.key });
    expect(await replacement.get(run.id)).toMatchObject({ status: "completed" });
    await admin(a.path, { enabled: false });
    await expect(replacement.list()).rejects.toMatchObject({ status: 401 });
  } finally { await fixture.close(); }
}, hostTimeout(150_000));

it("cancels an active confined turn from a session and refuses a revoked session", async () => {
  const { fixture, create } = await setup("hang");
  try {
    const { endpoint, client } = await create("Help");
    const grant = await client.createSession({ ...context, permissions: ["read", "cancel"] });
    const user = createSessionClient({ endpoint, token: grant.token });
    await expect(user.send({ message: "denied" }, request)).rejects.toMatchObject({ status: 403 });
    const run = await client.send({ ...context, message: "Hold this turn" }, request);
    expect(run.status).toBe("running");
    expect(await user.cancel(run.id)).toMatchObject({ status: "cancelled" });
    expect(await client.get(run.id)).toMatchObject({ status: "cancelled" });
    await client.revokeSession(grant.id);
    await expect(user.list()).rejects.toMatchObject({ status: 401 });
  } finally { await fixture.close(); }
}, hostTimeout(120_000));

it("limits a Team Cloud installation to admins and accepts the installation key only at the receiver", async () => {
  const fixture = await launchCloudSendFixture({
    onePasswordToken: "ops_fake-platform",
    team: { id: "team-platform", name: "Platform", engine: "" },
  });
  try {
    const team = fixture.team!;
    const admin = (await team.pair({ email: "admin@platform.test", role: "admin" })).token!;
    const member = (await team.pair({ email: "member@platform.test", role: "member" })).token!;
    const bot = (await team.as(admin, "POST", "/api/bots", { name: "Support" })).body.bot;
    const path = "/api/bots/" + bot.id + "/bot-api";
    expect((await team.as(admin, "POST", path, { enabled: true })).status).toBe(200);
    const install = (token: string, action: string) => team.as(token, "POST", path + "/platform", { action });
    expect((await install(member, "enable")).status).toBe(403);
    const enabled = await install(admin, "enable");
    expect(enabled.status).toBe(200);
    const key = enabled.body.key;
    expect((await install(member, "rotate")).status).toBe(403);
    expect(typeof key === "string" && key.startsWith("omp_")).toBe(true);
    const denied = await team.as(key, "GET", "/api/bots");
    expect(denied.status).toBe(403);
    expect(denied.body).not.toHaveProperty("bots");
    const receiver = new URL(team.base);
    receiver.port = String(Number(receiver.port) + 1);
    const endpoint = receiver.origin + "/hooks/platform/v1/" + bot.id;
    const client = createPlatformClient({ endpoint, token: key });
    const grant = await client.createSession({ ...context, permissions: ["read"] });
    expect(await createSessionClient({ endpoint, token: grant.token }).list()).toEqual({ runs: [] });
    expect((await install(admin, "disable")).status).toBe(200);
    await expect(client.list()).rejects.toMatchObject({ status: 401 });
  } finally { await fixture.close?.(); }
}, hostTimeout(180_000));
