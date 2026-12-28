// Several users of one embedded bot at once, on a real server whose AI is a stand-in the test answers for.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createAdminClient, createPlatformClient, createSessionClient, createWorkflowWorker, type Run } from "../packages/mausbot-sdk/src/index.ts";
import { heldAi } from "./testing/held-ai.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer, type RestartableServer } from "./testing/restartable-server.ts";

const PLACES = 3;
const owner = randomBytes(32).toString("base64url");
const patient = { timeout: hostTimeout(30_000), interval: 50 };

let ai: Awaited<ReturnType<typeof heldAi>>, server: RestartableServer, admin: ReturnType<typeof createAdminClient>;
const soon = (news: Promise<unknown>, ms: number) => Promise.race([news, new Promise(resolve => setTimeout(resolve, ms, "nothing yet"))]);

async function api(method: string, path: string, body?: object) {
  const response = await fetch(server.url + path, { method, headers: { origin: server.url, "content-type": "application/json", "x-openmausbot-desktop-owner": owner }, body: body && JSON.stringify(body) });
  const value = await response.json() as any;
  expect(response.ok, `${path}: ${JSON.stringify(value)}`).toBe(true);
  return value;
}

/** Has an app event wait for `botId`, whose places are all taken, and answers how to read its run. */
async function waitingEvent(botId: string, prompt: string) {
  const { credential } = await api("POST", "/api/webhooks", { name: "Orders", prompt, botId });
  const delivered = await fetch(credential.url, { method: "POST", body: "{}", headers: { authorization: `Bearer ${credential.secret}`, "content-type": "application/json", "idempotency-key": "order-1" } });
  expect(delivered.status).toBe(202);
  const run = async () => (await api("GET", "/api/routines?from=0")).runs.find((run: { botId: string }) => run.botId === botId);
  await expect.poll(async () => (await run())?.deferredAt, patient).toEqual(expect.any(Number));
  return run;
}

/** Sends an admin's test message, as the Customers page does, and answers how to read what became of it. */
async function adminTest(botId: string, message: string) {
  const { id } = await api("POST", "/api/customers/test", { customer: "north", botId, message });
  return async () => {
    const response = await fetch(server.url + "/api/customers/test/" + id, { headers: { origin: server.url, "x-openmausbot-desktop-owner": owner } });
    return [response.status, await response.json()];
  };
}

async function bot(name: string) {
  const id = `${name}-customer`;
  const { installation } = await admin.bots.provision({ id, name, tenant: "north", instructions: "Answer briefly.", modelSelection: { instanceId: "api", model: "stand-in" } });
  const client = createPlatformClient({ endpoint: installation.endpoint, tenant: "north", token: installation.key! });
  const chats = async () => (await api("GET", "/api/bots")).bots.find((candidate: { id: string }) => candidate.id === id).tasks.map((task: { threadId: string }) => task.threadId) as string[];
  const send = (user: string, key = user, parent?: { id: string; subject: string }) =>
    client.send({ subject: parent?.subject ?? user, resource: "order-18", message: `I am user ${name}${user}`, parentId: parent?.id }, { idempotencyKey: key });
  const status = (run: Run) => expect.poll(async () => (await client.get(run.id)).status, patient);
  /** Fills every place, and has one more message wait. */
  const fill = async () => {
    for (let at = 1; at <= PLACES; at++) expect((await send(`Busy${at}`)).status).toBe("running");
    await expect.poll(() => ai.users(), patient).toHaveLength(PLACES);
    const waiting = await send("Last");
    expect(waiting.status).toBe("starting");
    return waiting;
  };
  /** An open chat page of this user that has caught up: what it is told next, or nothing after 20 seconds. */
  const page = async (user: string) => {
    const { token } = await client.createSession({ subject: user, resource: "order-18", permissions: ["read"] });
    const reader = createSessionClient({ endpoint: installation.endpoint, tenant: "north", token });
    const cursor = (await reader.events()).events.at(-1)?.cursor;
    return { told: reader.events(cursor, { wait: 20 }).then(({ events }) => events.map(change => change.status)) };
  };
  const worker = createPlatformClient({ endpoint: installation.endpoint, tenant: "north", token: installation.workerKey! });
  return { id, installation: installation.id, endpoint: installation.endpoint, client, worker, chats, send, status, fill, page, asked: () => ai.asked.filter(user => user.startsWith(name)).map(user => user.slice(name.length)) };
}

beforeAll(async () => {
  ai = await heldAi();
  server = await launchRestartableServer({ env: { ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner }, configure(config) {
    config.instances.api = { driver: "openai-compat", displayName: "Stand-in", config: { url: ai.url, key: "sk-fixture", managedModels: ["stand-in"], localConcurrency: 16 } };
    config.threads = { maxConcurrentPerBot: PLACES };
  } });
  const { code } = await api("POST", "/api/auth/pairing", { label: "Seller", scopes: ["admin", "client"] });
  const { token } = await api("POST", "/api/auth/pair", { label: "Seller", code });
  admin = createAdminClient({ endpoint: server.url, token });
}, hostTimeout(60_000));

afterAll(async () => {
  await server?.close();
  await ai?.close();
});

it("answers twelve users who write at the same moment, never more at once than the bot has places", async () => {
  const shop = await bot("shop");
  const users = Array.from({ length: 12 }, (_, at) => `Ann${at + 10}`);
  const runs = await Promise.all(users.map(user => shop.send(user)));
  expect(runs.map(run => run.status).sort()).toEqual([...Array(PLACES).fill("running"), ...Array(users.length - PLACES).fill("starting")]);
  for (let left = users.length; left; left--) {
    await expect.poll(() => ai.waiting(), patient).toBe(Math.min(PLACES, left));
    ai.answer();
  }
  for (const run of runs) await shop.status(run).toBe("completed");
  expect(shop.asked().sort()).toEqual(users);
}, hostTimeout(90_000));

it("answers a user who came after an app event first, then starts the event's run", async () => {
  const stall = await bot("stall");
  for (let at = 1; at <= PLACES; at++) await stall.send(`Busy${at}`);
  await expect.poll(() => ai.waiting(), patient).toBe(PLACES);
  const eventRun = await waitingEvent(stall.id, "I am user stallEvent");
  const last = await stall.send("Last");
  expect(last.status).toBe("starting");
  for (const next of ["Last", "Event"]) {
    ai.answer();
    await expect.poll(() => stall.asked().at(-1), patient).toBe(next);
  }
  while (ai.waiting()) ai.answer();
  await stall.status(last).toBe("completed");
  await expect.poll(async () => (await eventRun()).status, patient).toBe("completed");
}, hostTimeout(90_000));

it("starts an app event's run after a restart that came while it and a customer waited", async () => {
  const mill = await bot("mill");
  const waiting = await mill.fill(), eventRun = await waitingEvent(mill.id, "I am user millEvent"), { deferredAt } = await eventRun();
  await server.stop();
  await server.start();
  expect(await mill.client.get(waiting.id)).toMatchObject({ status: "failed", failure: "busy" });
  expect(await eventRun()).toMatchObject({ deferredAt });
  await expect.poll(async () => { ai.answer(); return (await eventRun()).status; }, patient).toBe("completed");
  // The three answers the restart cut off are asked for again, some of them only after the event's run.
  const again = () => mill.asked().slice(PLACES).filter(user => user.startsWith("Busy")).sort();
  await expect.poll(() => { ai.answer(); return again(); }, patient).toEqual(["Busy1", "Busy2", "Busy3"]);
  await expect.poll(() => { ai.answer(); return ai.users(); }, patient).toEqual([]);
  expect(mill.asked().filter(user => user === "Event")).toHaveLength(1);
  expect(mill.asked()).not.toContain("Last");
}, hostTimeout(90_000));

it("starts neither an app event's run nor a customer's message once their bot is deleted, and serves the next bot", async () => {
  const barn = await bot("barn");
  await barn.fill();
  await waitingEvent(barn.id, "I am user barnEvent");
  await api("DELETE", `/api/bots/${barn.id}`);
  while (ai.waiting()) ai.answer();
  const next = await bot("next"), run = await next.send("Ann");
  await expect.poll(() => ai.waiting(), patient).toBe(1);
  ai.answer();
  await next.status(run).toBe("completed");
  expect(barn.asked().sort()).toEqual(["Busy1", "Busy2", "Busy3"]);
}, hostTimeout(90_000));

it("lets twelve messages wait for three places, and more once the bot has shown that it answers quickly", async () => {
  const dock = await bot("dock");
  const crowd = (first: number, count: number) => Promise.all(Array.from({ length: count }, (_, at) => dock.send(`Ann${first + at}`)));
  const allAnswered = (runs: Run[]) => expect.poll(async () => {
    ai.answer();
    return (await Promise.all(runs.map(run => dock.client.get(run.id)))).every(run => run.status === "completed");
  }, patient).toBe(true);
  const runs = await crowd(0, PLACES + 12);
  await expect(dock.send("Zoe")).rejects.toMatchObject({ status: 429, code: "busy" });
  await allAnswered(runs);
  await allAnswered([...await crowd(20, PLACES + 12), await dock.send("Zoe")]);
}, hostTimeout(120_000));

it("tells every page of a user at once when their answer ends, also where another bot gave it, and leaves other pages waiting", async () => {
  const hall = await bot("hall"), store = await bot("store");
  await store.client.setSenders([hall.installation]);
  /** Answers the only question the AI has, with two pages of Ann open at the bot she asked, and two pages it has nothing for. */
  const told = async (run: Run) => {
    expect(run.status).toBe("running");
    await expect.poll(() => ai.waiting(), patient).toBe(1);
    const pages = [await hall.page("Ann"), await hall.page("Ann")], others = [await hall.page("Bob"), await store.page("Ann")];
    ai.answer();
    const answer = await soon(Promise.all(pages.map(page => page.told)), 10_000);
    expect(await soon(Promise.race(others.map(page => page.told)), 500)).toBe("nothing yet");
    return answer;
  };
  const first = await hall.send("Ann");
  expect(await told(first)).toEqual([["completed"], ["completed"]]);
  const relayed = await hall.client.delegate({ target: store.installation, sourceRunId: first.id, instruction: "I am user storeRelay" }, { idempotencyKey: "relay" });
  expect(await told(relayed)).toEqual([["completed"], ["completed"]]);
  expect(await hall.client.get(relayed.id)).toMatchObject({ status: "completed", reply: "Hello" });
}, hostTimeout(90_000));

it("keeps a message waiting while the server is held for an update, and starts it once the update is called off", async () => {
  const yard = await bot("yard");
  await expect.poll(() => api("POST", "/api/updates/hold", { by: "update-all" }), patient).toMatchObject({ held: true });
  const waiting = await yard.send("Ann");
  await new Promise(resolve => setTimeout(resolve, 700));
  expect(await yard.client.get(waiting.id)).toMatchObject({ status: "starting" });
  await api("DELETE", "/api/updates/hold", { by: "update-all" });
  await expect.poll(() => ai.waiting(), patient).toBe(1);
  ai.answer();
  await yard.status(waiting).toBe("completed");
}, hostTimeout(90_000));

it("starts a waiting message after a change of AI keys cut off the answers before it", async () => {
  const desk = await bot("desk");
  const waiting = await desk.fill();
  await api("PATCH", "/api/config", { openaiCompat: { key: "sk-fixture-new" } });
  await expect.poll(() => desk.asked(), patient).toContain("Last");
  ai.answer();
  await desk.status(waiting).toBe("completed");
}, hostTimeout(90_000));

it("ends a waiting message with a reached cap's own code, and leaves no empty chat behind", async () => {
  const till = await bot("till");
  const first = await till.send("First");
  await expect.poll(() => ai.waiting(), patient).toBe(1);
  ai.answer();
  await till.status(first).toBe("completed");
  const waiting = await till.fill(), chats = await till.chats();
  await api("PUT", "/api/usage/caps", { bots: { [till.id]: { dailyTokens: 1 } } });
  ai.answer();
  await till.status(waiting).toBe("failed");
  expect(await till.client.get(waiting.id)).toMatchObject({ failure: "spend_cap" });
  expect(await till.chats()).toEqual(chats);
  expect(till.asked()).not.toContain("Last");
  while (ai.waiting()) ai.answer();
}, hostTimeout(90_000));

it("ends a waiting message when the team writes in its conversation meanwhile, and serves the next user", async () => {
  const lane = await bot("lane");
  const before = await lane.chats();
  const first = await lane.send("Ann");
  await expect.poll(() => ai.waiting(), patient).toBe(1);
  ai.answer();
  await lane.status(first).toBe("completed");
  const [chat] = (await lane.chats()).filter(thread => !before.includes(thread));
  for (let at = 1; at <= PLACES; at++) await lane.send(`Busy${at}`);
  await expect.poll(() => ai.waiting(), patient).toBe(PLACES);
  const next = await lane.send("AnnAgain", "AnnAgain", first), last = await lane.send("Last");
  expect([next.status, last.status]).toEqual(["starting", "starting"]);
  await api("POST", `/api/bots/${lane.id}/messages`, { text: "I am user laneTeam, and this is for us only", threadId: chat });
  await expect.poll(async () => { ai.answer(); return (await lane.client.get(last.id)).status; }, patient).toBe("completed");
  await lane.status(next).toBe("cancelled");
  while (ai.waiting()) ai.answer();
  expect(lane.asked()).toContain("Team");
  expect(lane.asked()).not.toContain("AnnAgain");
}, hostTimeout(90_000));

it("has an admin's test message wait its turn behind the customer's, and shows it to no backend", async () => {
  const wing = await bot("wing");
  const waiting = await wing.fill(), test = await adminTest(wing.id, "I am user wingAdmin");
  expect(await test()).toEqual([200, { status: "running" }]);
  ai.answer();
  await expect.poll(() => wing.asked(), patient).toContain("Last");
  expect(wing.asked()).not.toContain("Admin");
  ai.answer();
  await expect.poll(() => wing.asked(), patient).toContain("Admin");
  expect(await test()).toEqual([200, { status: "running" }]);
  while (ai.waiting()) ai.answer();
  await expect.poll(test, patient).toEqual([200, { status: "answered", reply: "Hello" }]);
  await wing.status(waiting).toBe("completed");
  expect((await wing.client.list()).runs).toHaveLength(PLACES + 1);
}, hostTimeout(90_000));

it("ends a customer's waiting messages when an admin stops it, and starts none of them once it is turned on again", async () => {
  const pier = await bot("pier");
  const waiting = await pier.fill(), test = await adminTest(pier.id, "I am user pierAdmin");
  const change = (action: string) => api("POST", "/api/customers/change", { action, customer: "north" });
  await change("pause");
  expect(await test()).toEqual([409, { error: "customer_off" }]);
  await expect(pier.client.get(waiting.id)).rejects.toMatchObject({ status: 403, code: "paused" });
  await expect.poll(() => { ai.answer(); return ai.waiting(); }, patient).toBe(0);
  await change("resume");
  expect(await pier.client.get(waiting.id)).toMatchObject({ status: "cancelled" });
  const next = await pier.send("Next");
  await expect.poll(() => ai.waiting(), patient).toBe(1);
  ai.answer();
  await pier.status(next).toBe("completed");
  expect(pier.asked().sort()).toEqual(["Busy1", "Busy2", "Busy3", "Next"]);
}, hostTimeout(90_000));

it("keeps a backend's watch and a worker going when the server restarts", async () => {
  const port = await bot("port");
  const stop = new AbortController(), told: string[] = [], shipped: string[] = [];
  const watching = (async () => {
    for await (const { status } of port.client.watch(0, { signal: stop.signal })) told.push(status);
  })().catch((error: unknown) => error);
  const working = createWorkflowWorker({ tenant: "north", installation: port.installation, client: port.worker, handlers: new Map([["ship", {
    authorize: async () => true,
    async execute({ resource }) {
      shipped.push(resource);
      return { outcome: "completed" as const, receipt: resource };
    },
  }]]) }).run(stop.signal, () => {}).catch((error: unknown) => error);
  const approve = async (resource: string) => {
    const scope = { subject: "Ann", resource }, action = { name: "ship", version: "v1", input: {} };
    const { id } = await port.client.propose({ ...scope, action, expiresAt: Date.now() + 3_600_000 }, { idempotencyKey: resource });
    const { token } = await port.client.createSession({ ...scope, permissions: ["read", "decide"] });
    await createSessionClient({ endpoint: port.endpoint, tenant: "north", token }).decide(id, "approve", action.version);
  };
  await approve("before");
  await expect.poll(() => shipped, patient).toEqual(["before"]);
  await server.stop();
  await server.start();
  await approve("after");
  await expect.poll(() => shipped, patient).toEqual(["before", "after"]);
  await expect.poll(() => told.filter(status => status === "completed").length, patient).toBe(2);
  stop.abort();
  expect(await working).toBeUndefined();
  expect(await watching).toMatchObject({ name: "AbortError" });
}, hostTimeout(90_000));

it("goes on with an answer that a restart cut off: its run stays running, and its page hears at once when it ends", async () => {
  const quay = await bot("quay");
  const run = await quay.send("Ann"), dropped = await quay.send("Bob");
  await expect.poll(() => ai.waiting(), patient).toBe(2);
  await server.stop();
  await expect.poll(() => ai.waiting(), patient).toBe(0);
  await server.start();
  expect(await quay.client.cancel(dropped.id)).toMatchObject({ status: "cancelled" });
  const read = new Set<string>();
  await expect.poll(async () => {
    read.add((await quay.client.get(run.id)).status);
    return ai.waiting();
  }, { ...patient, interval: 10 }).toBe(1);
  expect([...read]).toEqual(["running"]);
  const page = await quay.page("Ann");
  ai.answer();
  expect(await soon(page.told, 10_000)).toEqual(["completed"]);
  expect(await quay.client.get(run.id)).toMatchObject({ reply: "Hello" });
  expect(ai.waiting()).toBe(0);
  expect((await quay.client.get(dropped.id)).status).toBe("cancelled");
}, hostTimeout(90_000));

it("says after a restart that a waiting message never started, and never sends it to the AI", async () => {
  const gate = await bot("gate");
  const waiting = await gate.fill();
  await server.stop();
  await server.start();
  expect(await gate.send("Last")).toMatchObject({ id: waiting.id, status: "failed", failure: "busy" });
  const again = await gate.send("Last", "again");
  // The answers the restart cut off are carried on as well, and take their places back.
  await expect.poll(async () => { ai.answer(); return (await gate.client.get(again.id)).status; }, patient).toBe("completed");
  expect(gate.asked().filter(user => user === "Last")).toHaveLength(1);
}, hostTimeout(90_000));

it("wakes whoever waits for an answer the server carried on after a restart, whether it is given, fails or is stopped", async () => {
  const ends = {
    given: { status: "completed", end: async (user: string) => ai.call(user).answer() },
    refused: { status: "failed", end: async (user: string) => ai.call(user).fail() },
    stopped: { status: "failed", end: async (_user: string, botId: string, threadId: string) => { await api("POST", `/api/bots/${botId}/interrupt`, { threadId }); } },
  };
  const other = await bot("other");
  const cut = await Promise.all(Object.entries(ends).map(async ([name, end]) => {
    const own = await bot(name), before = await own.chats(), run = await own.send("Ann");
    const [threadId] = (await own.chats()).filter(thread => !before.includes(thread));
    return { ...own, ...end, name, run, threadId: threadId! };
  }));
  const held = () => ai.users().filter(user => cut.some(({ name }) => user === `${name}Ann`)).length;
  await expect.poll(held, patient).toBe(cut.length);
  await server.stop();
  await expect.poll(held, patient).toBe(0);
  await server.start();
  await expect.poll(held, patient).toBe(cut.length);

  // Nothing happens at the other bot, so a wait there runs out: whoever is answered after it was not woken either.
  const answered: string[] = [], stop = new AbortController();
  const unwoken = other.client.events(0, { wait: 20, signal: stop.signal }).then(() => answered.push("other"), () => undefined);
  for (const { client, run, status, name, id, threadId, end } of cut) {
    expect(await client.get(run.id)).toMatchObject({ status: "running" });
    const { events } = await client.events();
    const waiting = client.events(events.at(-1)!.cursor, { wait: 20 }).then(page => { answered.push(name); return page.events; });
    await api("GET", "/api/health");
    await end(`${name}Ann`, id, threadId);
    expect(await waiting).toMatchObject([{ runId: run.id, status }]);
  }
  expect(answered).toEqual(Object.keys(ends));
  stop.abort();
  await unwoken;
  expect(await cut[0]!.client.get(cut[0]!.run.id)).toMatchObject({ status: "completed", reply: "Hello" });
}, hostTimeout(120_000));
