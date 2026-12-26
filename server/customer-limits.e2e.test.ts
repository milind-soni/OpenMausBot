// A usage limit of one SDK customer, set and met through the SDK on a real server: the customer's bots stop together with a
// clear answer, while the seller's own work and every other customer go on.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAdminClient, createPlatformClient, createSessionClient, type Run } from "../packages/mausbot-sdk/src/index.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { heldAi } from "./testing/held-ai.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";
import { tenantLicence } from "./testing/tenant-licence.ts";

const layer = existsSync(join(import.meta.dirname, "..", "enterprise", "server", "index.ts"));
const owner = randomBytes(32).toString("base64url");
const patient = { timeout: hostTimeout(30_000), interval: 50 };
const NONE = { dailyUsd: 0, monthlyUsd: 0, dailyTokens: 0, monthlyTokens: 0 };

const callsTo = (server: { url: string }) => async (method: string, path: string, body?: object) => {
  const response = await fetch(server.url + path, { method, headers: { origin: server.url, "content-type": "application/json", "x-openmausbot-desktop-owner": owner }, body: body && JSON.stringify(body) });
  const value = await response.json() as any;
  expect(response.ok, `${path}: ${JSON.stringify(value)}`).toBe(true);
  return value;
};
const pairWith = (api: ReturnType<typeof callsTo>) => async (scopes: string[]) =>
  (await api("POST", "/api/auth/pair", { label: "Seller", code: (await api("POST", "/api/auth/pairing", { label: "Seller", scopes })).code })).token as string;

it.skipIf(!layer)("stops one customer at its limit, on all its bots and with its own code, while everyone else goes on", async () => {
  const ai = await heldAi(), licence = tenantLicence(2);
  const server = await launchRestartableServer({ env: { ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner }, enterprise: licence, configure(config) {
    config.instances.api = { driver: "openai-compat", displayName: "Stand-in", config: { url: ai.url, key: "sk-fixture", managedModels: ["stand-in"], localConcurrency: 16 } };
    config.threads = { maxConcurrentPerBot: 1 };
  } });
  try {
    const api = callsTo(server), pair = pairWith(api);
    const admin = createAdminClient({ endpoint: server.url, token: await pair(["admin", "client"]) });
    const modelSelection = { instanceId: "api", model: "stand-in" };
    const bot = async (name: string, tenant: string) => {
      const { installation } = await admin.bots.provision({ id: `${name}-customer`, name, tenant, instructions: "Answer briefly.", modelSelection });
      const client = createPlatformClient({ endpoint: installation.endpoint, tenant, token: installation.key });
      const send = (user: string) => client.send({ subject: user, resource: "order-18", message: `I am user ${user}` }, { idempotencyKey: user });
      /** The run once it has ended. */
      const ended = async (run: Run) => {
        await expect.poll(async () => (await client.get(run.id)).status, patient).toMatch(/completed|failed/);
        return client.get(run.id);
      };
      const answered = async (user: string) => {
        const run = await send(user);
        await expect.poll(() => ai.asked, patient).toContain(user);
        ai.answer(user);
        expect(await ended(run), user).toMatchObject({ status: "completed", reply: "Hello" });
      };
      return { id: `${name}-customer`, installation, client, send, ended, answered };
    };
    const refused = { status: "failed", failure: "usage_limit" };
    const desk = await bot("desk", "north"), store = await bot("store", "north"), shop = await bot("shop", "south");

    await expect(admin.usage.setLimits("nroth", { monthlyTokens: 200 })).rejects.toMatchObject({ status: 404, code: "unknown_tenant" });
    await expect(admin.usage.setLimits("north", { monthlyTokens: 0 })).rejects.toMatchObject({ status: 400, code: "invalid_limits" });
    expect(await admin.usage.limits()).toEqual([]);
    expect(await admin.usage.setLimits("north", { monthlyTokens: 200 })).toEqual({ tenant: "north", limits: { monthlyTokens: 200 }, used: NONE, reached: false });
    // The app's own caps are saved whole; the customers' stay.
    await api("PUT", "/api/usage/caps", { stops: "everything", server: { monthlyTokens: 1_000_000 } });

    await desk.answered("Ann");
    const [last, late, other, behind] = [await desk.send("Bob"), await desk.send("Cid"), await store.send("Dan"), await store.send("Dee")];
    expect([last.status, late.status, other.status, behind.status]).toEqual(["running", "starting", "running", "starting"]);
    await expect.poll(() => ai.asked, patient).toEqual(["Ann", "Bob", "Dan"]);
    // Bob's answer reaches the limit: Cid, who waited behind it, is told so. So are Dee and Eli, whose bot still has no free
    // place: Dan's answer, already being written, is finished.
    ai.answer("Bob");
    expect(await desk.ended(last)).toMatchObject({ status: "completed" });
    expect(await desk.ended(late)).toMatchObject(refused);
    expect(await store.ended(behind)).toMatchObject(refused);
    expect(await store.send("Eli")).toMatchObject(refused);
    ai.answer("Dan");
    expect(await store.ended(other)).toMatchObject({ status: "completed" });

    for (const { send } of [desk, store]) expect(await send("Eve")).toMatchObject(refused);
    const { token: session } = await store.client.createSession({ subject: "Fay", resource: "order-18", permissions: ["read", "chat"] });
    const page = createSessionClient({ endpoint: store.installation.endpoint, tenant: "north", token: session });
    const asked = await page.send({ message: "I am user Fay" }, { idempotencyKey: "Fay" });
    expect(asked).toMatchObject(refused);
    expect(await page.get(asked.id)).toEqual(asked);

    await shop.answered("Gus");
    // The seller's own message to the customer's bot, which counts for the customer, and work for the seller's own bot.
    await api("POST", `/api/bots/${desk.id}/messages`, { text: "I am user Seller", sendId: "seller-0123456789abcdef" });
    await expect.poll(() => ai.asked, patient).toContain("Seller");
    ai.answer("Seller");
    await expect.poll(async () => (await admin.usage.limits())[0], patient).toMatchObject({ used: { monthlyTokens: 440 }, reached: true });
    const own = await admin.bots.create({ name: "Own work", modelSelection });
    const { url, key } = await api("POST", `/api/bots/${own.id}/bot-api`, { enabled: true });
    const call = fetch(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ message: "I am user Hal" }) });
    await expect.poll(() => ai.asked, patient).toContain("Hal");
    ai.answer("Hal");
    expect(await (await call).json()).toMatchObject({ reply: "Hello" });
    for (const stopped of ["Cid", "Dee", "Eli", "Eve", "Fay"]) expect(ai.asked).not.toContain(stopped);

    const now = new Date();
    expect(await admin.usage.limits()).toEqual([{ tenant: "north", limits: { monthlyTokens: 200 }, used: { ...NONE, dailyTokens: expect.any(Number), monthlyTokens: 440 }, reached: true, resetsAt: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) }]);
    const told = async () => (await api("GET", "/api/notifications")).notifications.filter((notice: any) => notice.title === "Usage cap reached").map((notice: any) => notice.body);
    expect(await told()).toEqual([expect.stringMatching(/^Unattended work is skipped until .+: north’s monthly usage cap \(200 tokens\) is reached\. Your own messages still run\.$/)]);
    const logged = readFileSync(server.logPath, "utf8").split("\n").filter((line) => line.startsWith("usage cap"));
    expect(logged).toEqual([expect.stringMatching(/^usage cap reached: customer:month:tokens \(bot desk-customer\) 220 tokens of 200 tokens; unattended work waits until /)]);
    expect(JSON.stringify(await api("GET", "/api/config"))).not.toContain("customerCaps");
    const { workerKey, monitorKey } = desk.installation;
    for (const token of [desk.installation.key, workerKey, monitorKey, session, await pair(["client"])]) {
      for (const method of ["GET", "PUT"]) {
        const res = await fetch(`${server.url}/api/usage/caps/customers`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(method === "PUT" ? { body: JSON.stringify({ tenant: "north", limits: null }) } : {}) });
        expect(res.status).toBe(403);
        expect(await res.text()).not.toMatch(/north|200/);
      }
    }

    expect(await admin.usage.setLimits("north", { monthlyTokens: 500, dailyTokens: 5_000 })).toMatchObject({ limits: { monthlyTokens: 500, dailyTokens: 5_000 }, reached: false });
    await desk.answered("Ida");
    await expect.poll(told, { ...patient, message: "the seller is told with the answer that reaches the limit, before anyone is refused" }).toContainEqual(expect.stringContaining("(500 tokens) is reached."));
    const kept = { tenant: "north", limits: { monthlyTokens: 500, dailyTokens: 5_000 }, used: { monthlyTokens: 550 }, reached: true };
    expect(await admin.usage.limits()).toMatchObject([kept]);
    await server.stop();
    await server.start();
    expect(await admin.usage.limits()).toMatchObject([kept]);
    expect(await store.send("Jan")).toMatchObject(refused);

    // A customer that was removed keeps its limit and what it used, also when it comes back.
    for (const { id } of [desk, store]) {
      await admin.bots.disable(id, "north");
      await admin.bots.remove(id);
    }
    const again = await bot("again", "north");
    expect(await again.send("Kim")).toMatchObject(refused);
    expect(await admin.usage.setLimits("north", null)).toBeNull();
    expect(await admin.usage.limits()).toEqual([]);
    await again.answered("Lea");
  } finally {
    try { await server.close(); } finally { await ai.close(); await removeTempDir(licence.dir); }
  }
}, hostTimeout(180_000));

it("lets work a customer's bot has begun come back at the limit, and lets it hand nothing more to the seller's own bots", async () => {
  const server = await launchRestartableServer({ scripted: true, env: { ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner } });
  try {
    const api = callsTo(server), admin = createAdminClient({ endpoint: server.url, token: await pairWith(api)(["admin", "client"]) });
    await admin.bots.provision({ id: "north001", name: "North help", tenant: "north", instructions: "Answer briefly." });
    const stock = (await admin.bots.create({ name: "Stock" })).id;
    const gate = join(server.dataDir, "counted");
    const handOn = (message: string, expectError?: true) => [{ tool: "coordinate_bots", arguments: { bot_ids: [stock], message }, expectError }];
    writeFileSync(server.planPath, JSON.stringify({
      north001: { script: [
        { key: "run", match: ["Check the shelf."], steps: handOn("COUNT the shelf."), reply: "Asked." },
        { key: "back", match: ["42 boxes"], steps: handOn("PAINT the shelf.", true), reply: "42 boxes." },
        { key: "mine", match: ["Have it swept."], steps: handOn("SWEEP the shelf."), reply: "Asked for you." },
        { key: "swept", match: ["Swept."], reply: "All swept." },
      ] },
      [stock]: { script: [
        { key: "count", match: ["COUNT"], reply: "42 boxes.", gateFile: gate },
        { key: "sweep", match: ["SWEEP"], reply: "Swept." },
      ] },
    }));
    await admin.usage.setLimits("north", { monthlyTokens: 1 });
    const { webhook, credential } = await api("POST", "/api/webhooks", { name: "Shelf", prompt: "Check the shelf.", botId: "north001" });
    const deliver = async (key: string) => fetch(credential.url, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ shelf: "A" }) });
    expect((await deliver("shelf-1")).status).toBeLessThan(300);
    const status = async () => (await api("GET", "/api/routines")).runs.find((run: any) => run.webhookId === webhook.id)?.status;
    await expect.poll(status, patient).toBe("waiting");
    await expect.poll(async () => (await admin.usage.limits())[0]?.reached, patient).toBe(true);
    writeFileSync(gate, "");
    await expect.poll(status, { timeout: hostTimeout(60_000) }).toBe("completed");

    const evidence = () => readFileSync(`${server.planPath}.evidence.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(evidence().map(({ planKey }) => planKey)).toEqual(["run", "count", "back"]);
    const said = JSON.stringify(evidence().at(-1).evidence);
    expect(said).toContain("Nothing was handed to @Stock: the usage cap of the customer this work is for is reached, and nobody is waiting on this work.");
    expect(said).not.toContain("1 tokens");
    const later = await deliver("shelf-2");
    expect([later.status, (await later.json() as any).error]).toEqual([429, expect.stringContaining("North help's limit is reached.")]);

    // The seller's own message still gets its work done, by their other bots too.
    await api("POST", "/api/bots/north001/messages", { text: "Have it swept.", sendId: "seller-0123456789abcdef" });
    await expect.poll(() => evidence().map(({ planKey }) => planKey), patient).toEqual(["run", "count", "back", "mine", "sweep", "swept"]);
  } finally {
    await server.close();
  }
}, hostTimeout(180_000));
