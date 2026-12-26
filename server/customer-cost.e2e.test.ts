import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { createAdminClient, createPlatformClient, createSessionClient } from "../packages/mausbot-sdk/src/index.ts";
import { RUNS_KEPT } from "./platform/journal.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer, type RestartableServer } from "./testing/restartable-server.ts";
import { openSse } from "./testing/sse.ts";
import { tenantLicence } from "./testing/tenant-licence.ts";

const layer = existsSync(join(import.meta.dirname, "..", "enterprise", "server", "index.ts"));
const wait = { timeout: hostTimeout(40_000), interval: 120 };

function owner(url: string) {
  const call = async (method: string, path: string, body?: object) => {
    const res = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(res.ok, await res.clone().text()).toBe(true);
    return res.json() as Promise<any>;
  };
  return {
    call,
    pair: async (label: string, scopes: string[]) => (await call("POST", "/api/auth/pair", { label, code: (await call("POST", "/api/auth/pairing", { label, scopes })).code })).token as string,
    newBot: async (name: string) => (await runControlOmb(["new-bot", "--name", name, "--url", url]) as { bot: { id: string } }).bot.id,
    send: (bot: string, text: string) => runControlOmb(["send", "--bot", bot, "--text", text, "--url", url]),
  };
}

/** Customer "north" with its bot, which may hand work to two of the owner's own bots. */
async function northAndOwnBots(server: RestartableServer) {
  const { call, pair, newBot, send } = owner(server.url);
  const admin = createAdminClient({ endpoint: server.url, token: await pair("Billing job", ["admin", "client"]) });
  const today = new Date().toISOString().slice(0, 10);
  const { installation } = await admin.bots.provision({ id: "north001", name: "North help", tenant: "north", instructions: "Answer briefly." });
  const stock = await newBot("Stock"), own = await newBot("Own work");
  for (const bot of [stock, own]) await call("PATCH", `/api/bots/${bot}`, { visibility: "admins" });
  return {
    admin, stock, own, call, send,
    api: createPlatformClient({ endpoint: installation.endpoint, tenant: "north", token: installation.key }),
    file: (name: string) => join(server.dataDir, name),
    plan: (bots: object) => writeFileSync(server.planPath, JSON.stringify(bots)),
    handOnTo: (bot: string) => ({ arguments: { bot_ids: [bot], message: "NORTH: count the shelf.", reply: "none" } }),
    /** Each customer's turns and tokens. */
    used: async () => (await admin.usage.tenants({ from: today, to: today })).tenants.map(({ tenant, turns, inputTokens }) => [tenant, turns, inputTokens]),
    chatNorthOpened: async () => (await call("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === stock)
      .tasks.find((task: any) => task.openedBy?.botId === "north001")?.threadId as string | undefined,
  };
}

it.skipIf(!layer)("adds up what each customer costs, keeps a removed one's spend under its name, and shows none of it to a customer", async () => {
  const licence = tenantLicence(2);
  const answers = join(licence.dir, "answers");
  writeFileSync(answers, "");
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: answers }, undefined, undefined, undefined, licence);
  const { url } = fixture.info;
  const { pair, newBot, send } = owner(url);
  try {
    const admin = createAdminClient({ endpoint: url, token: await pair("Billing job", ["admin", "client"]) });
    const customer = async (id: string, tenant: string) => {
      const { installation } = await admin.bots.provision({ id, name: `${tenant} help`, tenant, instructions: "Answer briefly." });
      return { installation, api: createPlatformClient({ endpoint: installation.endpoint, tenant, token: installation.key }) };
    };
    const chat = async (api: ReturnType<typeof createPlatformClient>, key: string) => {
      const run = await api.send({ subject: "user-1", resource: "booking-1", message: "Can I still get a refund?" }, { idempotencyKey: key });
      await expect.poll(() => api.get(run.id), wait).toMatchObject({ status: "completed" });
      return run;
    };
    const north = await customer("north001", "north");
    const stock = await customer("north002", "north");
    const south = await customer("south001", "south");
    const asked = await chat(north.api, "north-1");
    await chat(north.api, "north-2");
    await chat(south.api, "south-1");
    await stock.api.setSenders([north.installation.id]);
    const handedOn = await north.api.delegate({ target: stock.installation.id, sourceRunId: asked.id, instruction: "Check the booking" }, { idempotencyKey: "handed-on" });
    await expect.poll(() => north.api.get(handedOn.id), wait).toMatchObject({ status: "completed" });
    const own = await newBot("Own work");
    await send(own, "Tidy my notes");
    await runControlOmb(["wait", "--bot", own, "--timeout", "30", "--url", url]);

    const today = new Date().toISOString().slice(0, 10);
    const days = { from: today, to: today };
    const spent = async () => (await admin.usage.tenants(days)).tenants.map(({ tenant, turns, costUsd }) => [tenant, turns, Number(costUsd?.toFixed(6))]);
    await expect.poll(spent, wait).toEqual([["north", 3, 0.03], ["south", 1, 0.01], [null, 1, 0.01]]);

    rmSync(answers);
    const cutOff = await south.api.send({ subject: "user-1", resource: "booking-1", message: "And by when?" }, { idempotencyKey: "south-2" });
    await expect.poll(() => south.api.get(cutOff.id), wait).toMatchObject({ status: "running" });
    await admin.bots.disable("south001", "south");
    writeFileSync(answers, "");
    await expect.poll(spent, wait).toEqual([["north", 3, 0.03], ["south", 2, 0.02], [null, 1, 0.01]]);
    await admin.bots.remove("south001");
    expect(await spent()).toEqual([["north", 3, 0.03], ["south", 2, 0.02], [null, 1, 0.01]]);

    const query = `from=${today}&to=${today}`;
    const insights = await (await fetch(`${url}/api/usage/insights?${query}&tz=UTC`)).json() as any;
    expect(insights.customers.map((entry: any) => [entry.label, entry.turns])).toEqual([["north", 3], ["south", 2], ["", 1]]);
    const csv = (await (await fetch(`${url}/api/usage.csv?${query}`)).text()).trim().split("\n").map((line) => line.split(",").at(-1));
    expect([csv[0], ...csv.slice(1).sort()]).toEqual(["customer", "", "north", "north", "north", "south", "south"]);

    const { token: session } = await north.api.createSession({ subject: "user-1", resource: "booking-1", permissions: ["read", "chat"] });
    expect((await createSessionClient({ endpoint: north.installation.endpoint, tenant: "north", token: session }).list()).runs).not.toHaveLength(0);
    const { key, workerKey, monitorKey } = north.installation;
    for (const token of [key, workerKey, monitorKey, session, await pair("Chat only", ["client"])]) {
      for (const path of [`/api/usage?${query}&groupBy=customer`, `/api/usage.csv?${query}`, `/api/usage/insights?${query}&tz=UTC`]) {
        const res = await fetch(url + path, { headers: { authorization: `Bearer ${token}` } });
        expect(res.status, path).toBe(403);
        expect(await res.text()).not.toContain("south");
      }
    }
  } finally {
    try { await fixture.close(); } finally { await removeTempDir(licence.dir); }
  }
}, hostTimeout(150_000));

it("counts work for whoever sent it: into a chat a customer's bot opened, across a restart, and from a bot given to a customer meanwhile", async () => {
  const server = await launchRestartableServer({ scripted: true });
  try {
    const { admin, stock, own, send, file, plan, handOnTo, used, chatNorthOpened } = await northAndOwnBots(server);
    plan({
      north001: { script: [{ key: "ask", match: ["Is it in stock?"], steps: [handOnTo(stock)], reply: "Asked." }] },
      [stock]: { script: [{ key: "count", match: ["NORTH:"], reply: "Counted." }] },
    });
    await send("north001", "Is it in stock?");
    await expect.poll(used, wait).toEqual([["north", 2, 20]]);

    const opened = await chatNorthOpened();
    const postThere = (message: string) => ({ tool: "post_to_thread", arguments: { thread_id: opened, message, wake: true } });
    plan({
      [own]: { script: [
        { key: "tidy", match: ["Have it tidied."], steps: [postThere("TIDY: the shelf.")], reply: "Posted." },
        { key: "paint", match: ["Have it painted."], steps: [postThere("PAINT: the shelf.")], reply: "Posted." },
        { key: "slow", match: ["Take your time."], readyFile: file("slow.ready"), gateFile: file("slow.gate"), reply: "Done." },
        { key: "next", match: ["And once more."], reply: "Done." },
      ] },
      [stock]: { script: [
        { key: "tidy", match: ["TIDY:"], reply: "Tidied." },
        { key: "paint", match: ["PAINT:"], repeat: true, readyFile: file("paint.ready"), gateFile: file("paint.gate"), reply: "Painted." },
      ] },
    });
    await send(own, "Have it tidied.");
    await expect.poll(used, wait).toEqual([["north", 2, 20], [null, 2, 20]]);

    await send(own, "Have it painted.");
    await expect.poll(async () => existsSync(file("paint.ready")) && await used(), wait).toEqual([[null, 3, 30], ["north", 2, 20]]);
    await server.stop();
    writeFileSync(file("paint.gate"), "");
    await server.start();
    await expect.poll(used, wait).toEqual([[null, 4, 40], ["north", 2, 20]]);

    await send(own, "Take your time.");
    await expect.poll(() => existsSync(file("slow.ready")), wait).toBe(true);
    await admin.bots.install(own, "north");
    writeFileSync(file("slow.gate"), "");
    await expect.poll(used, wait).toEqual([[null, 5, 50], ["north", 2, 20]]);
    await send(own, "And once more.");
    await expect.poll(used, wait).toEqual([[null, 5, 50], ["north", 3, 30]]);
  } finally {
    await server.close();
  }
}, hostTimeout(180_000));

it("counts what a shared bot does after a wait for the customer it waited for, also when the server restarts meanwhile", async () => {
  const server = await launchRestartableServer({ scripted: true });
  try {
    const { stock, own, call, send, file, plan, handOnTo, used, chatNorthOpened } = await northAndOwnBots(server);
    const untilDelivered = { tool: "wait_until", arguments: { label: "the delivery", kind: "file_exists", path: file("delivery.txt"), follow_up: "DELIVERY: have it put away." } };
    plan({
      north001: { script: [{ key: "ask", match: ["Is it in stock?"], steps: [handOnTo(stock)], reply: "Asked." }] },
      [stock]: { script: [
        { key: "count", match: ["NORTH:"], steps: [untilDelivered], reply: "Waiting for the delivery." },
        { key: "after", match: ["DELIVERY:"], steps: [handOnTo(own)], reply: "Counted." },
        { key: "mine", match: ["My own question."], reply: "Yours." },
      ] },
      [own]: { script: [{ key: "store", match: ["NORTH:"], reply: "Put away." }] },
    });
    await send("north001", "Is it in stock?");
    await expect.poll(used, wait).toEqual([["north", 2, 20]]);
    await server.stop();
    writeFileSync(file("delivery.txt"), "here");
    await server.start();
    await expect.poll(used, wait).toEqual([["north", 4, 40]]);

    await call("POST", `/api/bots/${stock}/messages`, { text: "My own question.", threadId: await chatNorthOpened() });
    await expect.poll(used, wait).toEqual([["north", 4, 40], [null, 1, 10]]);
  } finally {
    await server.close();
  }
}, hostTimeout(180_000));

it("counts a customer's last turn when its bot is deleted while it answers, and announces no finished work", async () => {
  const server = await launchRestartableServer({ scripted: true });
  try {
    const { admin, stock, call, send, file, plan, used } = await northAndOwnBots(server);
    const slowly = (name: string) => ({ script: [{ key: name, match: ["Is it in stock?"], progress: "I found two files so far.", readyFile: file(`${name}.ready`), gateFile: file(`${name}.gate`), reply: "Yes." }] });
    plan({ north001: slowly("north"), [stock]: slowly("stock") });
    for (const bot of ["north001", stock]) await send(bot, "Is it in stock?");
    await expect.poll(() => existsSync(file("north.ready")) && existsSync(file("stock.ready")), wait).toBe(true);
    const events = await openSse(`${server.url}/api/events`, { origin: server.url });
    await admin.bots.disable("north001", "north");
    await admin.bots.remove("north001");
    await call("DELETE", `/api/bots/${stock}`);
    await expect.poll(used, wait).toEqual([["north", 1, 0], [null, 1, 0]]);
    await events.until((frame) => frame.kind === "bot.deleted" && frame.botId === stock);
    expect(events.frames.filter((frame) => frame.kind === "notify")).toEqual([]);
    events.close();
  } finally {
    await server.close();
  }
}, hostTimeout(120_000));

it("leaves out what the owner asks in a customer's chat after stopping the work there before it started", async () => {
  const server = await launchRestartableServer({ scripted: true, env: { ...process.env, OMB_TEST_MEMORY_GATE: "1" } });
  try {
    const { stock, own, call, send, file, plan, handOnTo, used, chatNorthOpened } = await northAndOwnBots(server);
    const roomForOneTurn = { totalBytes: 2 * 1024 ** 3, availableBytes: 900 * 1024 ** 2, swapFreeBytes: 0, oomKills: 0, fullStall10: 0 };
    writeFileSync(file("host-memory.json"), JSON.stringify(roomForOneTurn));
    plan({
      north001: { script: [{ key: "ask", match: ["Is it in stock?"], steps: [handOnTo(own), handOnTo(stock)], reply: "Asked." }] },
      [own]: { script: [{ key: "count", match: ["NORTH:"], readyFile: file("own.ready"), gateFile: file("own.gate"), reply: "Counted." }] },
      [stock]: { script: [{ key: "mine", match: ["My own question."], reply: "Yours." }] },
    });
    await send("north001", "Is it in stock?");
    await expect.poll(() => existsSync(file("own.ready")), wait).toBe(true);
    await expect.poll(chatNorthOpened, wait).toBeTruthy();
    const threadId = await chatNorthOpened();
    const chat = async () => JSON.stringify((await call("GET", `/api/threads/${threadId}/messages?limit=50`)).messages);
    await expect.poll(chat, wait).toContain("Waiting for memory");
    await call("POST", `/api/bots/${stock}/interrupt`, { threadId });
    await expect.poll(chat, wait).toContain("Stopped by user");
    writeFileSync(file("own.gate"), "");
    await call("POST", `/api/bots/${stock}/messages`, { text: "My own question.", threadId });
    await expect.poll(used, wait).toEqual([["north", 2, 20], [null, 1, 10]]);
  } finally {
    await server.close();
  }
}, hostTimeout(120_000));

it("counts the same for a customer whose oldest message makes room for a new one, and whose stored message goes while the bot answers it", async () => {
  const answers = mkdtempSync(join(tmpdir(), "omb-answers-")), go = join(answers, "go");
  writeFileSync(go, "");
  const server = await launchRestartableServer({ env: { ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: go } });
  try {
    const { admin, api, file } = await northAndOwnBots(server);
    const today = new Date().toISOString().slice(0, 10);
    const spent = async () => (await admin.usage.tenants({ from: today, to: today })).tenants.map(({ tenant, turns, costUsd }) => [tenant, turns, Number(costUsd?.toFixed(6))]);
    const ask = (message: string, idempotencyKey: string) => api.send({ subject: "user-1", resource: "booking-1", message }, { idempotencyKey });
    const store = (change: string, ...values: string[]) => {
      const db = new DatabaseSync(file("platform-v1/runs.db"), { timeout: 5_000 });
      try { db.exec("PRAGMA foreign_keys=ON"); return db.prepare(change).run(...values).changes; } finally { db.close(); }
    };
    const first = await ask("Is it in stock?", "first");
    await expect.poll(() => api.get(first.id), wait).toMatchObject({ status: "completed" });
    await expect.poll(spent, wait).toEqual([["north", 1, 0.01]]);

    await server.stop();
    store("UPDATE runs SET updated=updated-2*86400000");
    store(`WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM copies WHERE n<${RUNS_KEPT - 1})
      INSERT INTO runs SELECT id||n,installation,subject,resource,request||n,digest,state,updated,NULL,data FROM runs,copies`);
    rmSync(go);
    await server.start();
    const second = await ask("How many?", "second");
    await expect.poll(() => api.get(second.id), wait).toMatchObject({ status: "running" });
    await expect(api.get(first.id)).rejects.toMatchObject({ status: 404 });
    expect(await spent()).toEqual([["north", 1, 0.01]]);

    expect(store("DELETE FROM runs WHERE id=?", second.id)).toBe(1);
    writeFileSync(go, "");
    await expect.poll(spent, wait).toEqual([["north", 2, 0.02]]);
    await expect(api.get(second.id)).rejects.toMatchObject({ status: 404 });
  } finally {
    try { await server.close(); } finally { await removeTempDir(answers); }
  }
}, hostTimeout(120_000));
