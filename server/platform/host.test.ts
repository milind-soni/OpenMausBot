import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createMonitorClient, createPlatformClient, createSessionClient, MausBotError, type Permission, type Run } from "../../packages/mausbot-sdk/src/index.ts";
import { createWorkflowWorker, mcpAction, type Handler, type StepContext } from "../../packages/mausbot-sdk/src/index.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { BotApiManager } from "../bot-api.ts";
import { randomBytes } from "node:crypto";
import { backupPlatform, readPlatformBackup } from "./snapshot.ts";
import { createPlatformHost, SESSIONS_PER_BOT } from "./host.ts";
import { WATCHERS_PER_BOT, WATCH_RETRY_S } from "./watchers.ts";
import { removeTempDir } from "../testing/cleanup.ts";

// A flushed commit waits for the disk, and on a busy Windows runner that wait is most of a test that makes hundreds.
const journals = vi.hoisted(() => ({ flush: true }));
vi.mock("node:sqlite", async (importOriginal) => {
  const sqlite = await importOriginal<typeof import("node:sqlite")>();
  return { ...sqlite, DatabaseSync: class extends sqlite.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof sqlite.DatabaseSync>) {
      super(...args);
      if (!journals.flush) this.exec("PRAGMA synchronous=OFF");
    }
  } };
});

const scope = { subject: "u42", resource: "order-77" };
const action = { name: "order.note", version: "rev3", input: { note: "ready", count: 2 } };
const key = (idempotencyKey: string) => ({ idempotencyKey });
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { journals.flush = true; for (const close of cleanup.splice(0)) await close(); });

async function fixture(tenant?: string, keyMinter?: string) {
  const home = mkdtempSync(join(tmpdir(), "omb-platform-"));
  const file = join(home, "bot-api.json");
  let clock = Date.now(), available = true;
  const dispatch = vi.fn(async (_bot: string, _message: string, _thread: string | undefined, _bind: (thread: string, message: string) => void): Promise<void> => {
    throw new Error("secret upstream failure");
  });
  const inspect = vi.fn((): ReturnType<Parameters<typeof createPlatformHost>[0]["inspect"]> => ({ status: "completed" }));
  let manager = new BotApiManager({ file });
  const create = () => createPlatformHost({ home, manager, available: () => available, now: () => clock, placeFree: () => true, places: () => 3,
    dispatch, current: () => true, inspect, cancel: async () => {} });
  let host = create();
  manager.enable("bot", keyMinter);
  const installed = host.configure("bot", "enable", "admin", tenant);
  const token = installed.key!;
  let started!: () => void, waits = 0;
  const watching = new Promise<void>(resolve => { started = resolve; });
  const http = createServer((req, res) => {
    void host.door(req, res, new URL(req.url!, "http://localhost"));
    if (req.url?.includes("wait=20")) {
      waits++;
      started();
    }
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    await new Promise<void>(resolve => http.close(() => resolve()));
    host.close();
    await removeTempDir(home);
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const endpoint = "http://127.0.0.1:" + address.port + "/hooks/platform/v1/bot";
  const client = createPlatformClient({ endpoint, token, tenant });
  const worker = createPlatformClient({ endpoint, token: installed.workerKey ?? token, tenant });
  async function session(permissions: Permission[] = ["read", "decide"]) {
    const grant = await client.createSession({ ...scope, permissions, ttlSeconds: 30 });
    return { grant, user: createSessionClient({ endpoint, token: grant.token, tenant }) };
  }
  return { endpoint, token, client, session, watching, waits: () => waits, get host() { return host; }, get manager() { return manager; }, dispatch, inspect,
    installed, worker, home, file,
    proposal: { ...scope, action, expiresAt: clock + 86_400_000 },
    async restore(key: string, archive: string) {
      host.close();
      rmSync(join(home, "platform-v1"), { recursive: true });
      await readPlatformBackup(key, archive, home);
      manager = new BotApiManager({ file });
      host = create();
    },
    restart(loseJournal = false) {
      host.close();
      if (loseJournal) rmSync(join(home, "platform-v1"), { recursive: true });
      manager = new BotApiManager({ file });
      host = create();
    },
    tick(ms: number) { clock += ms; }, pause() { available = false; },
  };
}

it("recovers an event wait, deduplicates deliveries, serializes claims and reconciles a lost response", async () => {
  const f = await fixture();
  const { client } = f;
  const draft = { ...f.proposal, wait: { event: "order.ready" } };
  const waiting = await client.propose(draft, key("order-77-step1"));
  expect(waiting.status).toBe("waiting");
  const old = await f.session();
  f.restart();
  await expect(old.user.get(waiting.id)).rejects.toMatchObject({ status: 401 });
  const { user } = await f.session();
  expect(await client.propose({ ...draft, action: { ...action, input: { count: 2, note: "ready" } } }, key("order-77-step1"))).toEqual(waiting);
  await expect(client.propose({ ...draft, action: { ...action, version: "rev4" } }, key("order-77-step1"))).rejects.toMatchObject({ status: 409 });
  await expect(user.decide(waiting.id, "approve", "rev3")).rejects.toMatchObject({ code: "not_in_review" });
  const event = { runId: waiting.id, event: "order.ready" };
  await expect(client.publish({ ...event, event: "wrong" }, key("event1"))).rejects.toMatchObject({ code: "unexpected_event" });
  const signal = () => client.publish(event, key("event1"));
  expect(await Promise.all([signal(), signal()])).toMatchObject([{ status: "review" }, { status: "review" }]);
  await expect(user.decide(waiting.id, "approve", "old")).rejects.toMatchObject({ code: "stale_version" });
  await expect(client.claim(waiting.id, "rev3", key("worker1"))).rejects.toMatchObject({ code: "not_approved" });
  expect(await user.decide(waiting.id, "approve", "rev3")).toMatchObject({ status: "approved", action });
  await expect(user.decide(waiting.id, "reject", "rev3")).rejects.toMatchObject({ status: 409 });
  await expect(client.claim(waiting.id, "rev4", key("worker1"))).rejects.toMatchObject({ code: "stale_version" });
  const claim = () => client.claim(waiting.id, "rev3", key("worker1"));
  const claims = await Promise.all([claim(), claim(), claim()]);
  expect(claims.filter(item => item.acquired)).toHaveLength(1);
  f.restart();
  expect(await claim()).toMatchObject({ acquired: false, run: { status: "executing" } });
  await expect(client.claim(waiting.id, "rev3", key("worker2"))).rejects.toMatchObject({ status: 409 });
  await expect(client.cancel(waiting.id)).rejects.toMatchObject({ status: 409 });
  const finish = () => client.finish(waiting.id, "completed", "task-27", key("worker1"));
  await expect(client.finish(waiting.id, "failed", "wrong", key("other"))).rejects.toMatchObject({ code: "wrong_claim" });
  expect(await finish()).toEqual(await finish());
  expect(await signal()).toMatchObject({ status: "completed", receipt: "task-27" });
  expect((await client.events()).events.map(e => e.status)).toEqual(["waiting", "review", "approved", "executing", "completed"]);
  expect(f.dispatch).not.toHaveBeenCalled();
});

it("tells the backend and its worker about approved work at once while chat pages hold every place of the bot", async () => {
  const f = await fixture("north");
  const run = await f.client.propose(f.proposal, key("note"));
  const { user: reviewer } = await f.session();
  const { cursor } = await f.worker.work();
  const pages = await Promise.all(Array.from({ length: Math.ceil(WATCHERS_PER_BOT / 100) }, () =>
    f.client.createSession({ subject: "visitor", resource: "chat", permissions: ["read"] })));
  const leave = new AbortController();
  const ask = (index: number, wait: number) => fetch(`${f.endpoint}/events?wait=${wait}`, { signal: leave.signal,
    headers: { authorization: `Bearer ${pages[index % pages.length]!.token}`, "x-omb-tenant": "north" } });
  const open: Promise<unknown>[] = [];
  while (open.length < WATCHERS_PER_BOT) {
    // An operating system drops part of a burst of new connections and takes it seconds later.
    for (let some = 0; some < 64; some++) open.push(ask(open.length, 20).catch(() => "left"));
    await vi.waitFor(() => expect(f.waits()).toBe(open.length), { timeout: 10_000, interval: 5 });
  }
  const refused = await ask(0, 20);
  expect([refused.status, refused.headers.get("retry-after"), await refused.json()]).toEqual([429, String(WATCH_RETRY_S), { error: "watch_limit" }]);
  expect(await (await ask(0, 0)).json()).toEqual({ events: [] });

  const told = Promise.all([f.worker.work({ after: cursor, wait: 20 }), f.client.events(cursor, { wait: 20 })]);
  await vi.waitFor(() => expect(f.waits()).toBe(open.length + 3), { interval: 5 });
  await reviewer.decide(run.id, "approve", "rev3");
  expect(await told).toMatchObject([{ runs: [{ id: run.id, status: "approved" }] }, { events: [{ runId: run.id, status: "approved" }] }]);
  leave.abort();
  expect(new Set(await Promise.all(open))).toEqual(new Set(["left"]));
}, 30_000);

it("keeps so many sessions of a bot, and opens another once one is revoked", async () => {
  const f = await fixture("north");
  const open = () => f.client.createSession({ ...scope, permissions: ["read"] });
  const { id } = await open();
  for (let made = 1; made < SESSIONS_PER_BOT;) made += (await Promise.all(Array.from({ length: Math.min(64, SESSIONS_PER_BOT - made) }, open))).length;
  await expect(open()).rejects.toMatchObject({ status: 429, code: "session_limit" });
  await f.client.revokeSession(id);
  expect(await open()).toMatchObject({ ...scope, permissions: ["read"] });
}, 30_000);

it("opens sessions at a quiet bot while four busy ones hold as many as they get", async () => {
  const f = await fixture("north");
  const open = (client: typeof f.client) => client.createSession({ ...scope, permissions: ["read"] });
  for (const bot of ["busy-1", "busy-2", "busy-3", "busy-4"]) {
    f.manager.enable(bot);
    const client = createPlatformClient({ endpoint: f.endpoint.replace(/bot$/, bot), tenant: "north", token: f.host.configure(bot, "enable", "admin", "north").key! });
    for (let refused = false; !refused;) refused = (await Promise.allSettled(Array.from({ length: 64 }, () => open(client)))).some(made => made.status === "rejected");
  }
  expect(await open(f.client)).toMatchObject(scope);
}, 60_000);

it("advances scheduled reviews, expires unused approvals and enforces the live session and entitlement", async () => {
  const f = await fixture();
  const { client } = f;
  const until = f.proposal.expiresAt - 86_400_000 + 1000;
  const run = await client.propose({ ...f.proposal, wait: { until } }, key("timer"));
  const { user } = await f.session();
  f.tick(999);
  expect((await user.get(run.id)).status).toBe("waiting");
  f.tick(1);
  expect((await user.list()).runs[0]?.status).toBe("review");
  await user.decide(run.id, "approve", "rev3");
  f.tick(29_000);
  await expect(user.get(run.id)).rejects.toMatchObject({ status: 401 });
  f.tick(86_400_000);
  await expect(client.claim(run.id, "rev3", key("late"))).rejects.toMatchObject({ status: 409 });
  expect((await client.get(run.id)).status).toBe("expired");
  f.pause();
  await expect(client.list()).rejects.toMatchObject({ status: 403 });
  expect(f.dispatch).not.toHaveBeenCalled();
});

it("rejects privilege escalation, invalid payloads, cross-scope access and owner keys", async () => {
  const f = await fixture();
  const { client } = f;
  const run = await client.propose(f.proposal, key("review"));
  const { user, grant } = await f.session(["read"]);
  const elevated = createPlatformClient({ endpoint: f.endpoint, token: grant.token });
  await expect(elevated.propose(f.proposal, key("denied"))).rejects.toMatchObject({ status: 403 });
  await expect(elevated.createSession({ ...scope, permissions: ["read", "decide"] })).rejects.toMatchObject({ status: 403 });
  await expect(user.decide(run.id, "approve", "rev3")).rejects.toMatchObject({ status: 403 });
  await expect(user.cancel(run.id)).rejects.toMatchObject({ status: 403 });
  const raw = async (body: string, token = f.token, type = "application/json") => fetch(f.endpoint + "/runs", {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": type, "idempotency-key": "request" }, body,
  });
  expect((await raw("{")).status).toBe(400);
  expect((await raw("{}", f.token, "text/plain")).status).toBe(415);
  expect((await raw("x".repeat(100_000))).status).toBe(413);
  expect((await raw(JSON.stringify({ ...scope, message: "hello", thread: "private" }))).status).toBe(400);
  const editor = await f.session(["read", "chat"]);
  expect((await raw(JSON.stringify({ ...scope, message: "hello" }), editor.grant.token)).status).toBe(400);
  await expect(createSessionClient({ endpoint: f.endpoint, token: f.token }).decide(run.id, "approve", "rev3")).rejects.toMatchObject({ code: "reviewer_required" });
  expect((await (await f.session()).user.decide(run.id, "reject", "rev3")).status).toBe("rejected");
  f.manager.setActsAsOwner("bot", true);
  f.manager.setActsAsOwner("bot", false);
  await expect(client.list()).rejects.toMatchObject({ status: 401 });
  await expect(editor.user.list()).rejects.toMatchObject({ status: 401 });
});

it("wakes a waiting subscriber on a committed change and rechecks revocation", async () => {
  const f = await fixture();
  const { user } = await f.session();
  const changes = user.watch();
  const next = changes.next();
  await f.watching;
  const run = await f.client.propose(f.proposal, key("new"));
  expect((await next).value).toMatchObject({ runId: run.id, status: "review" });
  await changes.return(undefined);
  const second = await fixture();
  const { grant, user: reader } = await second.session();
  const pending = reader.events(0, { wait: 20 });
  await second.watching;
  await second.client.revokeSession(grant.id);
  await expect(pending).rejects.toMatchObject({ status: 401 });
});

it("tells who waits that the server stops, not that their key is wrong", async () => {
  const f = await fixture("north");
  const { cursor } = await f.worker.work();
  const { user } = await f.session();
  const waiting = [f.client.events(0, { wait: 20 }), user.events(0, { wait: 20 }), f.worker.work({ after: cursor, wait: 20 })]
    .map(request => request.catch((error: unknown) => error));
  await vi.waitFor(() => expect(f.waits()).toBe(3), { interval: 5 });
  f.host.close();
  for (const answer of [...await Promise.all(waiting), await f.client.list().catch((error: unknown) => error)]) {
    expect(answer).toMatchObject({ status: 503, code: "unavailable" });
  }
});

it.each([
  ["the teammate who provisioned the installation", "admin", undefined],
  ["the teammate who made the bot's Bot API key", "alice", "alice"],
])("holds the installation and keeps executing steps when %s leaves", async (_who, leaving, keyMinter) => {
  const f = await approved(1, keyMinter);
  const lost = f.workerFor({ authorize: async () => true, execute: async () => { throw new Error("response lost"); } });
  expect((await lost.tick()).results[0]?.state).toBe("uncertain");
  expect(() => f.host.configure("bot", "disable", "admin", "north")).toThrow("reconcile_before_disable");
  const { user } = await f.session();
  expect(f.manager.revokeMintedBy(leaving)).toEqual(keyMinter ? ["bot"] : []);
  for (const client of [f.client, f.worker, user]) await expect(client.list()).rejects.toMatchObject({ status: 401 });
  for (const action of ["enable", "rotate", "disable"] as const) {
    expect(() => f.host.configure("bot", action, "admin", "north")).toThrow("recovery_required");
  }
  f.restart();
  await expect(f.client.list()).rejects.toMatchObject({ status: 401 });
  const fresh = f.host.configure("bot", "recover", "owner", "north");
  expect(fresh.id).toBe(f.installed.id);
  const worker = createPlatformClient({ endpoint: f.endpoint, token: fresh.workerKey!, tenant: "north" });
  expect((await worker.work()).runs).toMatchObject([{ id: f.job.id, status: "executing" }]);
  expect(await createPlatformClient({ endpoint: f.endpoint, token: fresh.key!, tenant: "north" }).get(f.job.id))
    .toMatchObject({ status: "executing" });
});

it.each(["New key", "Acts as me"])("holds a legacy installation and keeps an executing step after %s", async (change) => {
  const f = await fixture();
  const run = await f.client.propose(f.proposal, key("kept"));
  const { user } = await f.session();
  await user.decide(run.id, "approve", action.version);
  await f.client.claim(run.id, action.version, key("kept-step"));
  if (change === "New key") f.manager.enable("bot");
  else {
    f.manager.setActsAsOwner("bot", true);
    expect(() => f.host.configure("bot", "recover")).toThrow();
    f.manager.setActsAsOwner("bot", false);
  }
  for (const client of [f.client, user]) await expect(client.list()).rejects.toMatchObject({ status: 401 });
  expect(() => f.host.configure("bot", "rotate")).toThrow("recovery_required");
  expect(() => f.host.configure("bot", "disable")).toThrow("recovery_required");
  const fresh = f.host.configure("bot", "recover", "owner");
  expect(fresh.id).toBe(f.installed.id);
  await expect(f.client.list()).rejects.toMatchObject({ status: 401 });
  expect(await createPlatformClient({ endpoint: f.endpoint, token: fresh.key! }).get(run.id)).toMatchObject({ status: "executing" });
});

it("deletes an installation's history only on explicit disable or bot deletion", async () => {
  const f = await fixture();
  const run = await f.client.propose(f.proposal, key("gone"));
  f.manager.setActsAsOwner("bot", true);
  f.manager.removeForBot("bot");
  f.manager.enable("bot");
  const next = f.host.configure("bot", "enable");
  expect(next.id).not.toBe(f.installed.id);
  await expect(createPlatformClient({ endpoint: f.endpoint, token: next.key! }).get(run.id)).rejects.toMatchObject({ status: 404 });
});

function journalRows(home: string) {
  const db = new DatabaseSync(join(home, "platform-v1", "runs.db"));
  try {
    return Object.fromEntries(["installations", "runs", "changes", "protection"]
      .map(table => [table, Number(db.prepare("SELECT count(*) n FROM " + table).get()!.n)]));
  } finally { db.close(); }
}

it("holds a legacy installation with its executing step when the Bot API is switched off, until recover", async () => {
  const f = await fixture();
  const run = await f.client.propose(f.proposal, key("off"));
  const { user } = await f.session();
  await user.decide(run.id, "approve", action.version);
  await f.client.claim(run.id, action.version, key("off-step"));
  expect(() => f.host.configure("bot", "disable")).toThrow("reconcile_before_disable");
  const before = journalRows(f.home);
  expect(f.manager.disable("bot")).toBe(true);
  expect(journalRows(f.home)).toEqual(before);
  for (const client of [f.client, user]) await expect(client.list()).rejects.toMatchObject({ status: 401 });
  f.restart();
  expect(journalRows(f.home)).toEqual(before);
  await expect(f.client.list()).rejects.toMatchObject({ status: 401 });
  // Switched on again: a new Bot API key, and the installation's old credentials stay refused.
  f.manager.enable("bot");
  expect(f.manager.platform("bot")).toBeUndefined();
  await expect(f.client.list()).rejects.toMatchObject({ status: 401 });
  for (const change of ["enable", "rotate", "disable"] as const) expect(() => f.host.configure("bot", change)).toThrow("recovery_required");
  expect(() => f.host.configure("bot", "recover", "owner", "north")).toThrow("tenant_mismatch");
  const fresh = f.host.configure("bot", "recover", "owner");
  expect(fresh.id).toBe(f.installed.id);
  expect(journalRows(f.home)).toMatchObject({ installations: 1, runs: before.runs });
  await expect(f.client.list()).rejects.toMatchObject({ status: 401 });
  expect(await createPlatformClient({ endpoint: f.endpoint, token: fresh.key! }).get(run.id)).toMatchObject({ status: "executing" });
});

it("recovers a journal row that bot-api.json no longer names, instead of failing every enable", async () => {
  const f = await fixture();
  await f.client.propose(f.proposal, key("older"));
  const stored = JSON.parse(readFileSync(f.file, "utf8"));
  delete stored.bots[0].platform;
  writeFileSync(f.file, JSON.stringify(stored));
  f.restart();
  expect(() => f.host.configure("bot", "enable")).toThrow("recovery_required");
  const fresh = f.host.configure("bot", "recover", "owner");
  expect(fresh.id).toBe(f.installed.id);
  expect((await createPlatformClient({ endpoint: f.endpoint, token: fresh.key! }).list()).runs).toHaveLength(1);
});

it("deletes a held installation's journal with its bot", async () => {
  const f = await fixture();
  await f.client.propose(f.proposal, key("bot-gone"));
  f.manager.disable("bot");
  f.host.forget("bot");
  expect(journalRows(f.home)).toMatchObject({ installations: 0, runs: 0 });
});

it("backs up and restores a switched-off installation, which recover then reopens", async () => {
  const f = await fixture();
  const run = await f.client.propose(f.proposal, key("off-backup"));
  f.manager.disable("bot");
  const store = scratch();
  expect(await backupPlatform(f.home, store.key, store.archive)).toMatchObject({ installations: 1, runs: 1 });
  await f.restore(store.key, store.archive);
  f.manager.enable("bot");
  const fresh = f.host.configure("bot", "recover", "owner");
  expect(fresh.id).toBe(f.installed.id);
  expect(await createPlatformClient({ endpoint: f.endpoint, token: fresh.key! }).get(run.id)).toMatchObject({ id: run.id });
});

it("still refuses a backup naming an installation bot-api.json does not, unless held without a tenant", async () => {
  const bound = await fixture("north");
  bound.manager.disable("bot");
  await expect(backupPlatform(bound.home, scratch().key, scratch().archive)).rejects.toThrow("Installation count mismatch");
  const older = await fixture();
  const stored = JSON.parse(readFileSync(older.file, "utf8"));
  delete stored.bots[0].platform;
  writeFileSync(older.file, JSON.stringify(stored));
  await expect(backupPlatform(older.home, scratch().key, scratch().archive)).rejects.toThrow("Installation count mismatch");
});

it("opens no journal to forget a deleted bot on a server that has none", async () => {
  const home = mkdtempSync(join(tmpdir(), "omb-platform-"));
  const host = createPlatformHost({ home, manager: new BotApiManager({ file: join(home, "bot-api.json") }), available: () => true,
    placeFree: () => true, places: () => 3, dispatch: async () => {}, current: () => true, inspect: () => ({ status: "completed" }), cancel: async () => {} });
  host.forget("bot");
  host.close();
  expect(existsSync(join(home, "platform-v1"))).toBe(false);
  await removeTempDir(home);
});

it("refuses to recover over a journal that holds another installation for the bot, and still allows disable", async () => {
  const f = await fixture("north");
  await f.client.propose(f.proposal, key("theirs"));
  const stored = JSON.parse(readFileSync(f.file, "utf8"));
  stored.bots[0].platform.id = "00000000-0000-4000-8000-000000000001";
  writeFileSync(f.file, JSON.stringify(stored));
  f.restart();
  await expect(f.client.list()).rejects.toMatchObject({ status: 503, code: "missing_journal" });
  for (const action of ["enable", "rotate", "recover"] as const) {
    expect(() => f.host.configure("bot", action, "admin", "north")).toThrow("missing_journal");
  }
  f.host.configure("bot", "disable", "admin", "north");
  const fresh = f.host.configure("bot", "enable", "admin", "north");
  expect((await createPlatformClient({ endpoint: f.endpoint, token: fresh.key!, tenant: "north" }).list()).runs).toEqual([]);
});

it("recovers an installation whose workspace moved without its journal", async () => {
  const f = await fixture("north");
  await f.client.propose(f.proposal, key("before"));
  f.restart(true);
  await expect(f.client.list()).rejects.toMatchObject({ status: 503, code: "missing_journal" });
  for (const action of ["enable", "rotate"] as const) {
    expect(() => f.host.configure("bot", action, "admin", "north")).toThrow("missing_journal");
  }
  expect(() => f.host.configure("bot", "recover", "admin", "south")).toThrow();
  const fresh = f.host.configure("bot", "recover", "admin", "north");
  expect(fresh.id).toBe(f.installed.id);
  expect(() => f.host.configure("bot", "recover", "admin", "north")).toThrow("not_restored");
  await expect(f.client.list()).rejects.toMatchObject({ status: 401 });
  f.restart();
  const recovered = createPlatformClient({ endpoint: f.endpoint, token: fresh.key!, tenant: "north" });
  expect((await recovered.list()).runs).toEqual([]);
  expect((await recovered.propose(f.proposal, key("after"))).id).toBeTruthy();
  expect(() => f.host.configure("bot", "disable", "admin", "south")).toThrow();
  f.host.configure("bot", "disable", "admin", "north");
  expect(() => f.host.configure("bot", "enable", "admin", "south")).toThrow("tenant_mismatch");
});

it("replays 100 unique jobs without an AI turn and resumes from a change cursor", async () => {
  journals.flush = false;
  const f = await fixture();
  const { client } = f;
  const ids = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const request = () => client.propose({ ...f.proposal, resource: "ticket-" + i }, key("delivery"));
    const run = await request();
    ids.add(run.id);
    expect((await request()).id).toBe(run.id);
    await client.cancel(run.id);
  }
  expect(ids.size).toBe(100);
  const first = await client.events();
  expect(first.events).toHaveLength(100);
  const cursor = first.events.at(-1)!.cursor;
  const page = await client.events(cursor);
  expect(page.events).toHaveLength(100);
  const changes = client.watch(cursor);
  expect((await changes.next()).value).toEqual(page.events[0]);
  await changes.return(undefined);
  expect(f.dispatch).not.toHaveBeenCalled();
}, 90_000);

it("keeps an interrupted dispatch terminal on replay and does not disclose its underlying error", async () => {
  const f = await fixture();
  const send = () => f.client.send({ ...scope, message: "hello" }, key("recover"));
  const run = await send();
  expect(run).toMatchObject({ status: "failed", failure: "internal" });
  expect(JSON.stringify(run)).not.toContain("secret");
  f.restart();
  expect(await send()).toEqual(run);
  expect(f.dispatch).toHaveBeenCalledTimes(1);
});

it("tells the backend key why a chat run failed, keeps it for a replay, and tells a session nothing", async () => {
  const f = await fixture("north");
  f.dispatch.mockImplementation(async (_bot, _message, _thread, bind) => bind("t", "m"));
  f.inspect.mockReturnValue({ status: "running" });
  const run = await f.client.send({ ...scope, message: "hello" }, key("why"));
  expect(run).not.toHaveProperty("failure");
  const { user } = await f.session(["read", "chat"]);
  f.inspect.mockReturnValue({ status: "failed", failure: "engine_auth" });
  // The session reads it first, so the failure is recorded on its request; it still hears only the status.
  const plain = await user.get(run.id);
  expect(plain.status).toBe("failed");
  expect(plain).not.toHaveProperty("failure");
  // The cause is read once: what the thread says later never changes a run that has ended.
  f.inspect.mockReturnValue({ status: "failed", failure: "timeout" });
  f.restart();
  // An older client reads the same run as before, with one field more.
  const told = { ...plain, failure: "engine_auth" };
  expect(await f.client.get(run.id)).toEqual(told);
  expect((await f.client.list()).runs).toEqual([told]);
  expect(await f.client.send({ ...scope, message: "hello" }, key("why"))).toEqual(told);
  expect((await f.client.events()).events.at(-1)).toEqual({ cursor: expect.any(Number), runId: run.id, status: "failed", at: plain.updatedAt });
  const { user: later } = await f.session(["read", "chat"]);
  expect((await later.list()).runs).toEqual([plain]);
  const own = await later.send({ message: "again" }, key("own"));
  expect(own.status).toBe("failed");
  expect(own).not.toHaveProperty("failure");
  expect(await f.client.get(own.id)).toMatchObject({ failure: "timeout" });
});

it("reads a failed run an older server recorded, which has no reason, as before", async () => {
  const f = await fixture();
  const { failure, ...before } = await f.client.send({ ...scope, message: "hello" }, key("old")) as Extract<Run, { kind: "message" }>;
  expect(failure).toBe("internal");
  const journal = new DatabaseSync(join(f.home, "platform-v1", "runs.db"));
  journal.exec("UPDATE runs SET data=json_remove(data,'$.failure')");
  journal.close();
  expect(await f.client.get(before.id)).toEqual(before);
});

it("reads a failed run from a server that sends no reason, and one with a code this SDK does not name", async () => {
  const old = { ...scope, id: "run-1", kind: "message", status: "failed", createdAt: 1, updatedAt: 2 };
  const read = async (answer: object) => {
    const client = createPlatformClient({ endpoint: "https://maus.example.test/hooks/platform/v1/bot", token: "omp_x", fetch: async () => Response.json(answer) });
    const run = await client.get("run-1");
    return run.kind === "message" ? run.failure : "not a chat run";
  };
  expect(await read(old)).toBeUndefined();
  expect(await read({ ...old, failure: "a_later_code" })).toBe("a_later_code");
});

it("fails closed after a restore without the platform journal instead of replaying a write", async () => {
  const f = await fixture();
  const submit = () => f.client.propose(f.proposal, key("submission"));
  await submit();
  f.restart(true);
  await expect(submit()).rejects.toMatchObject({ status: 503, code: "missing_journal" });
});

it("bounds proposal sizes and keeps a cancelled wait terminal on delivery", async () => {
  const f = await fixture();
  const input = Object.fromEntries(Array.from({ length: 5 }, (_, i) => ["field" + i, "x".repeat(4000)]));
  await expect(f.client.propose({ ...f.proposal, action: { ...action, input } }, key("large")))
    .rejects.toMatchObject({ status: 400 });
  const job = await f.client.propose({ ...f.proposal, wait: { event: "ready" } }, key("job"));
  expect(await f.client.cancel(job.id)).toMatchObject({ status: "cancelled" });
  await expect(f.client.publish({ runId: job.id, event: "ready" }, key("late"))).rejects.toMatchObject({ status: 409 });
  expect(await f.client.cancel(job.id)).toMatchObject({ status: "cancelled" });
});

it("rejects unsafe transport, credentials in URLs and invalid SDK paths", async () => {
  for (const endpoint of ["http://example.org", "https://a:b@example.org", "https://example.org/?token=123"]) {
    expect(() => createPlatformClient({ endpoint, token: "fixture" })).toThrow();
  }
  const mock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store" });
    return new Response("private error", { status: 500 });
  });
  const client = createPlatformClient({ endpoint: "https://example.org", token: "fixture", fetch: mock });
  expect(() => client.get("../admin")).toThrow();
  expect(() => client.events(-1)).toThrow();
  await expect(client.list()).rejects.toBeInstanceOf(MausBotError);
  expect(mock).toHaveBeenCalledTimes(1);
});

it("says what to do about a refusal in the error's message, and keeps status and code as they are", async () => {
  const f = await fixture("north");
  const refusal = (connection: Partial<Parameters<typeof createPlatformClient>[0]>) =>
    createPlatformClient({ endpoint: f.endpoint, token: f.token, tenant: "north", ...connection }).list().then(() => null, (error: unknown) => error);
  expect(await refusal({ token: "omp_wrong" })).toMatchObject({ status: 401, code: "unauthorized",
    message: "MausBot 401 (unauthorized): the key or session token is wrong, was replaced or has ended, or the bot was deleted or turned off. Check the endpoint and that the bot still exists, then use the current key or open a new session" });
  expect(await refusal({ tenant: "south" })).toMatchObject({ status: 403, code: "tenant_mismatch",
    message: "MausBot 403 (tenant_mismatch): this key was issued for another tenant. Send the tenant that came with it" });
  const answered = (code: string, status: number) => refusal({ fetch: async () => Response.json({ error: code, message: "private words" }, { status }) });
  for (const status of [403, 503]) {
    expect(await answered("unavailable", status)).toMatchObject({ status, code: "unavailable", message: expect.stringMatching(/^MausBot \d+ \(unavailable\): the bot can't take calls now\. Its AI must be Claude, Codex or one with an API key\. If the server has just started/) });
  }
  // A wrong bot id and an installation that was turned off have no key to compare with: the same answer as a wrong key.
  expect(await refusal({ endpoint: f.endpoint + "-gone" })).toMatchObject({ status: 401, code: "unauthorized", message: expect.stringContaining("Check the endpoint and that the bot still exists") });
  f.host.configure("bot", "disable", "admin", "north");
  expect(await refusal({})).toMatchObject({ status: 401, code: "unauthorized" });
  // A code without a sentence, even one that is a name every object has, stays the bare code.
  expect(await answered("not_latest", 409)).toMatchObject({ message: "MausBot 409 (not_latest)" });
  expect(await answered("constructor", 400)).toMatchObject({ message: "MausBot 400 (constructor)" });
});

async function approved(steps = 1, keyMinter?: string) {
  const f = await fixture("north", keyMinter);
  const job = await f.client.propose({ ...f.proposal,
    nextSteps: steps > 1 ? Array.from({ length: steps - 1 }, (_, i) => ({ ...action, version: "rev" + (4 + i) })) : undefined,
  }, key("proposal"));
  const { user } = await f.session();
  await user.decide(job.id, "approve", "rev3");
  const worker = (handler: Handler, timeoutMs?: number) => createWorkflowWorker({
    client: f.worker, installation: f.installed.id!, tenant: "north", timeoutMs, handlers: new Map([[action.name, handler]]),
  });
  // Not a spread: that would copy the current host once and keep using it after a restart closed it.
  return Object.assign(f, { workerFor: worker, job, user });
}

it("runs approved steps through the MCP SDK exactly once under competing workers and restarts", async () => {
  const f = await approved(3);
  const server = new McpServer({ name: "orders", version: "1" });
  const client = new Client({ name: "fixture", version: "1" });
  const writes: string[] = [];
  server.registerTool("add_note", { inputSchema: {
    order: z.literal(scope.resource), note: z.literal("ready"), version: z.string(), request: z.string(),
  } }, async args => {
    writes.push(args.request);
    return { content: [{ type: "text", text: "ok" }], structuredContent: { receipt: args.version } };
  });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  cleanup.push(async () => { await client.close(); await server.close(); });
  const handler = mcpAction({
    client, tool: "add_note",
    authorize: async ctx => ctx.tenant === "north" && ctx.subject === scope.subject &&
      ctx.resource === scope.resource && ctx.action.version === "rev" + (3 + writes.length),
    arguments: ctx => ({ order: ctx.resource, note: ctx.action.input.note, version: ctx.action.version, request: ctx.idempotencyKey }),
    receipt: result => z.object({ receipt: z.string() }).parse(result.structuredContent).receipt,
  });
  await expect(f.client.claim(f.job.id, "rev3", key("manual"))).rejects.toMatchObject({ status: 403 });
  await expect(f.user.cancel(f.job.id)).rejects.toMatchObject({ status: 403 });
  await expect(f.worker.createSession({ ...scope, permissions: ["read"] })).rejects.toMatchObject({ status: 403 });
  await expect(f.worker.list()).rejects.toMatchObject({ status: 403 });
  for (let step = 0; step < 3; step++) {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let consumers = 0;
    const competitor = () => f.workerFor({ ...handler, async authorize(ctx) {
      if (++consumers === 2) release();
      await barrier;
      return handler.authorize(ctx);
    } }).tick();
    const both = await Promise.all([competitor(), competitor()]);
    expect(both.flatMap(page => page.results).filter(row => row.state === "completed")).toHaveLength(1);
    expect(writes).toHaveLength(step + 1);
    f.restart();
  }
  expect(writes).toEqual([0, 1, 2].map(index => f.job.id + ":" + index));
  expect(await f.client.get(f.job.id)).toMatchObject({ status: "completed", receipts: ["rev3", "rev4", "rev5"] });
  expect((await f.worker.work()).runs).toEqual([]);
  expect(f.dispatch).not.toHaveBeenCalled();
}, 30_000);

it("recovers a lost MCP response by receipt lookup and never reissues the tool call", async () => {
  const f = await approved(2);
  const receipts = new Map<string, string>();
  const execute = vi.fn(async (ctx: StepContext) => {
    receipts.set(ctx.idempotencyKey, "confirmed");
    throw new Error("response lost");
  });
  const handler = { authorize: async () => true, execute };
  expect((await f.workerFor(handler).tick()).results[0]?.state).toBe("uncertain");
  f.restart();
  expect((await f.workerFor(handler).tick()).results[0]?.state).toBe("uncertain");
  expect(() => f.host.configure("bot", "disable", "admin", "north")).toThrow("reconcile_before_disable");
  const resumed = f.workerFor({ ...handler, lookup: async ctx => ({ outcome: "completed", receipt: receipts.get(ctx.idempotencyKey)! }) });
  expect((await resumed.tick()).results[0]?.state).toBe("completed");
  expect(execute).toHaveBeenCalledTimes(1);
  expect((await f.worker.claim(f.job.id, "rev3", key(f.job.id + ":0"))).acquired).toBe(false);
  await expect(f.worker.claim(f.job.id, "rev4", key("stale"))).rejects.toMatchObject({ code: "stale_step" });
  expect(await f.client.get(f.job.id)).toMatchObject({ status: "approved", receipts: ["confirmed"] });
  f.tick(86_400_001);
  expect((await resumed.tick()).results).toEqual([]);
  expect(await f.client.get(f.job.id)).toMatchObject({ status: "expired" });
});

it("refuses unregistered, wrong-tenant and unauthorized actions and stops on known failure", async () => {
  const f = await approved(2);
  const execute = vi.fn(async () => ({ outcome: "failed" as const, receipt: "version_conflict" }));
  const wrong = createWorkflowWorker({ installation: "other", tenant: "north", client: f.worker, handlers: new Map() });
  await expect(wrong.tick()).rejects.toThrow("Worker installation mismatch");
  const empty = createWorkflowWorker({ installation: f.installed.id!, tenant: "north", client: f.worker, handlers: new Map() });
  expect((await empty.tick()).results[0]?.state).toBe("unhandled");
  expect((await f.workerFor({ authorize: async () => false, execute }).tick()).results[0]?.state).toBe("blocked");
  expect(execute).not.toHaveBeenCalled();
  const real = f.workerFor({ authorize: async () => true, execute });
  expect((await real.tick()).results[0]?.state).toBe("failed");
  expect((await real.tick()).results).toEqual([]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await f.client.get(f.job.id)).toMatchObject({ status: "failed", receipt: "version_conflict" });
});

it("limits MCP timeouts, leaves uncertain outcomes for reconciliation and never retries a write", async () => {
  const f = await approved();
  const callTool = vi.fn(() => new Promise<never>(() => {}));
  const handler = mcpAction({ client: { callTool }, tool: "fixed", arguments: () => ({}),
    authorize: async () => true, receipt: () => "unreachable" });
  // The step budget also covers the claim round trip, which a slow runner can spend most of a short budget on.
  const worker = f.workerFor(handler, 2_000);
  expect((await worker.tick()).results[0]?.state).toBe("uncertain");
  expect((await worker.tick()).results[0]?.state).toBe("uncertain");
  expect(callTool).toHaveBeenCalledTimes(1);
  expect(await f.client.get(f.job.id)).toMatchObject({ status: "executing" });
});

it("persists tenant binding after disabling, restarts, and administrative credential changes", async () => {
  const f = await fixture("north");
  await expect(createPlatformClient({ endpoint: f.endpoint, token: f.token }).list()).rejects.toMatchObject({ status: 403 });
  expect(() => f.host.configure("bot", "rotate", "admin", "south")).toThrow();
  f.host.configure("bot", "disable", "admin", "north");
  f.restart();
  expect(() => f.host.configure("bot", "enable", "admin", "south")).toThrow();
  expect(() => f.host.configure("bot", "enable", "admin")).toThrow();
  const fresh = f.host.configure("bot", "enable", "admin", "north");
  expect(fresh.id).not.toEqual(f.installed.id);
  await expect(f.worker.work()).rejects.toMatchObject({ status: 401 });
});

it("drains more than one list page after restart, wakes for new approvals and shuts down cleanly", async () => {
  const f = await fixture("north");
  const submit = (index: number) => f.client.propose(f.proposal, key("batch-" + index));
  const first = await f.session();
  for (let i = 0; i < 32; i++) {
    const job = await submit(i);
    await first.user.decide(job.id, "approve", action.version);
  }
  f.restart();
  expect((await f.client.list()).runs).toHaveLength(25);
  const writes = new Set<string>();
  const worker = createWorkflowWorker({
    tenant: "north", installation: f.installed.id!, client: f.worker,
    handlers: new Map([[action.name, {
      authorize: async () => true,
      execute: async ctx => {
        if (writes.has(ctx.idempotencyKey)) throw new Error("duplicate");
        writes.add(ctx.idempotencyKey);
        return { outcome: "completed" as const, receipt: "done" };
      },
    }]]),
  });
  const controller = new AbortController();
  const pending = worker.run(controller.signal, result => {
    expect(result.state).toBe("completed");
    if (writes.size === 33) controller.abort();
  });
  try {
    await f.watching;
    expect(writes.size).toBe(32);
    const next = await submit(32);
    await (await f.session()).user.decide(next.id, "approve", action.version);
    await pending;
    expect(await f.client.get(next.id)).toMatchObject({ status: "completed" });
    expect(writes.size).toBe(33);
    expect(f.dispatch).not.toHaveBeenCalled();
  } finally { controller.abort(); }
}, 60_000);

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "omb-snapshot-"));
  cleanup.push(() => removeTempDir(dir));
  const key = join(dir, "key"), archive = join(dir, "snapshot");
  writeFileSync(key, randomBytes(32), { mode: 0o600 });
  return { dir, key, archive };
}

it("reports anonymous tenant health, worker liveness, pressure and backup age with a read-only credential", async () => {
  const f = await approved();
  const monitor = f.installed.monitorKey!;
  const health = async (token = monitor, tenant = "north") => {
    const res = await fetch(f.endpoint + "/health", { headers: { authorization: "Bearer " + token, "x-omb-tenant": tenant } });
    return { status: res.status, body: await res.json() as { alerts: string[] } };
  };
  expect(await health()).toMatchObject({ status: 200, body: { status: "degraded", alerts: ["backup_due", "worker_offline"],
    counts: { approved: 1 }, pending: 1, backupAgeMs: null } });
  const reader = createPlatformClient({ endpoint: f.endpoint, tenant: "north", token: monitor });
  await expect(reader.list()).rejects.toMatchObject({ status: 403 });
  await expect(reader.work()).rejects.toMatchObject({ status: 403 });
  await expect(reader.createSession({ ...scope, permissions: ["read"] })).rejects.toMatchObject({ status: 403 });
  expect((await health(monitor, "south")).status).toBe(403);
  expect((await health((await f.session()).grant.token)).status).toBe(403);
  expect((await health(f.installed.workerKey)).status).toBe(403);
  const storage = scratch();
  await backupPlatform(f.home, storage.key, storage.archive);
  await f.worker.work();
  const healthy = await health();
  expect(healthy.body).toMatchObject({ status: "ok", alerts: [], workerIdleMs: 0 });
  for (const value of [monitor, f.job.id, scope.subject, scope.resource, "north", action.name]) {
    expect(JSON.stringify(healthy.body)).not.toContain(value);
  }
  f.tick(301_000);
  expect((await health()).body.alerts).toEqual(["worker_offline", "approval_backlog"]);
  await f.worker.claim(f.job.id, action.version, key("step"));
  f.tick(301_000);
  expect((await health()).body.alerts).toContain("reconciliation_due");
  await f.worker.finish(f.job.id, "failed", "declined", key("step"));
  expect((await health()).body.alerts).toEqual(["recent_failures"]);
  f.tick(86_400_000);
  expect((await health()).body.alerts).toEqual(["backup_due"]);
  f.host.configure("bot", "rotate", "admin", "north");
  expect((await health()).status).toBe(401);
});

it("limits a monitoring client without taking down worker access or revocation", async () => {
  const f = await fixture("north");
  const read = () => fetch(f.endpoint + "/health", { headers: {
    authorization: "Bearer " + f.installed.monitorKey, "x-omb-tenant": "north",
  } });
  for (let i = 0; i < 60; i++) expect((await read()).status).toBe(200);
  const denied = await read();
  expect(denied.status).toBe(429);
  expect(denied.headers.get("retry-after")).toBe("60");
  expect((await f.worker.work()).runs).toEqual([]);
  f.tick(60_000);
  expect((await read()).status).toBe(200);
});

it("releases a continuation refused before admission and keeps its failed request idempotent", async () => {
  const f = await fixture();
  const bind = async (_bot: string, _message: string, _thread: string | undefined, accepted: (thread: string, id: string) => void) => accepted("t", "m");
  f.dispatch.mockImplementationOnce(bind);
  const parent = await f.client.send({ ...scope, message: "start" }, key("start"));
  const child = { ...scope, message: "continue", parentId: parent.id };
  const refused = await f.client.send(child, key("refused"));
  expect(refused.status).toBe("failed");
  f.dispatch.mockImplementationOnce(bind);
  expect(await f.client.send(child, key("next"))).toMatchObject({ status: "completed" });
  expect(await f.client.send(child, key("refused"))).toEqual(refused);
  expect(f.dispatch).toHaveBeenCalledTimes(3);
});

it("rolls back failed rotations and keeps a failed journal deletion retryable across restart", async () => {
  const f = await fixture("north");
  const db = new DatabaseSync(join(f.home, "platform-v1", "runs.db"));
  try {
    db.exec("CREATE TRIGGER reject_rotation BEFORE UPDATE ON protection BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    expect(() => f.host.configure("bot", "rotate", "admin", "north")).toThrow("blocked");
    f.restart();
    expect((await f.client.list()).runs).toEqual([]);
    db.exec("CREATE TRIGGER reject_removal BEFORE DELETE ON installations BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    expect(() => f.host.configure("bot", "disable", "admin", "north")).toThrow("blocked");
    f.restart();
    db.exec("DROP TRIGGER reject_removal");
    f.host.configure("bot", "disable", "admin", "north");
    expect(db.prepare("SELECT * FROM installations").all()).toHaveLength(0);
  } finally { db.close(); }
});

it("keeps polling during a long handler without executing the step twice", async () => {
  const f = await approved();
  const work = vi.spyOn(f.worker, "work");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const execute = vi.fn(async () => {
      await vi.advanceTimersByTimeAsync(130_000);
      return { outcome: "completed" as const, receipt: "once" };
    });
    const worker = f.workerFor({ authorize: async () => true, execute }, 180_000);
    expect((await worker.tick()).results[0]?.state).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(work).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it("requires rotation after enrollment without activation", async () => {
  const f = await fixture("north");
  const db = new DatabaseSync(join(f.home, "platform-v1", "runs.db"));
  try { db.exec("DELETE FROM protection"); } finally { db.close(); }
  expect(() => f.host.configure("bot", "enable", "admin", "north")).toThrow("credential_mismatch");
  expect(f.host.configure("bot", "rotate", "admin", "north").key).toBeTruthy();
});

it("keeps removing a departing minter retryable after a failed write", async () => {
  const f = await fixture("north");
  vi.spyOn(f.manager as unknown as { save(): void }, "save").mockImplementationOnce(() => { throw new Error("full"); });
  expect(() => f.manager.revokeMintedBy("admin")).toThrow("full");
  expect(f.manager.platform("bot")?.held).toBe(true);
  f.manager.revokeMintedBy("admin");
  f.restart();
  expect(f.manager.platform("bot")?.held).toBe(true);
});

it.each(["disable", "removeForBot"] as const)("retries %s after a settings write fails", async method => {
  const f = await fixture();
  vi.spyOn(f.manager as unknown as { save(): void }, "save").mockImplementationOnce(() => { throw new Error("full"); });
  expect(() => f.manager[method]("bot")).toThrow("full");
  expect(f.manager.platform("bot")?.id).toBe(f.installed.id);
  f.manager[method]("bot");
  f.restart();
  expect(f.manager.enabled("bot")).toBe(false);
});

it("refuses a rolled-back key file even after a cold restart", async () => {
  const f = await fixture("north");
  const before = readFileSync(f.file);
  f.host.configure("bot", "rotate", "admin", "north");
  writeFileSync(f.file, before);
  f.restart();
  await expect(f.client.list()).rejects.toMatchObject({ code: "credential_mismatch" });
  await expect(f.worker.work()).rejects.toMatchObject({ code: "credential_mismatch" });
});

it("restores under a hold, reconciles in-flight work and requires fresh approval before further writes", async () => {
  const f = await fixture("north");
  const { user } = await f.session();
  const job = await f.client.propose({ ...f.proposal, nextSteps: [action] }, key("active"));
  const queued = await f.client.propose(f.proposal, key("queued"));
  const done = await f.client.propose(f.proposal, key("done"));
  const waiting = await f.client.propose({ ...f.proposal, wait: { event: "shipped" } }, key("waiting"));
  for (const item of [job, queued, done]) await user.decide(item.id, "approve", action.version);
  await f.worker.claim(job.id, action.version, key("active-step"));
  await f.worker.claim(done.id, action.version, key("done-step"));
  await f.worker.finish(done.id, "completed", "saved", key("done-step"));
  const store = scratch();
  const backup = await backupPlatform(f.home, store.key, store.archive);
  expect(backup).toMatchObject({ runs: 4, executing: 1, installations: 1 });
  expect(await readPlatformBackup(store.key, store.archive)).toEqual(backup);
  expect(readFileSync(store.archive).includes(Buffer.from(scope.resource))).toBe(false);
  expect((await f.worker.work()).runs).toHaveLength(2);
  await f.restore(store.key, store.archive);
  await expect(f.worker.work()).rejects.toMatchObject({ status: 503, code: "recovery_required" });
  await expect(f.client.list()).rejects.toMatchObject({ status: 503 });
  expect(() => f.host.configure("bot", "rotate", "admin", "north")).toThrow("recovery_required");
  expect(() => f.host.configure("bot", "recover", "admin", "south")).toThrow("tenant_mismatch");
  const fresh = f.host.configure("bot", "recover", "admin", "north");
  expect(() => f.host.configure("bot", "recover", "admin", "north")).toThrow("not_restored");
  await expect(f.worker.work()).rejects.toMatchObject({ status: 401 });
  await expect(f.client.list()).rejects.toMatchObject({ status: 401 });
  const client = (token: string) => createPlatformClient({ endpoint: f.endpoint, token, tenant: "north" });
  const recovered = client(fresh.key!), worker = client(fresh.workerKey!);
  expect((await worker.work()).runs.map(item => item.status)).toEqual(["executing"]);
  expect((await worker.claim(job.id, action.version, key("active-step"))).acquired).toBe(false);
  expect(await worker.finish(job.id, "completed", "verified", key("active-step"))).toMatchObject({ status: "review", receipts: ["verified"] });
  expect(await worker.finish(job.id, "completed", "verified", key("active-step"))).toMatchObject({ status: "review", receipts: ["verified"] });
  await expect(worker.finish(job.id, "completed", "different", key("active-step"))).rejects.toMatchObject({ code: "receipt_conflict" });
  expect((await worker.work()).runs).toEqual([]);
  expect(await recovered.get(queued.id)).toMatchObject({ status: "review" });
  expect(await recovered.get(waiting.id)).toMatchObject({ status: "waiting" });
  expect(await recovered.propose(f.proposal, key("done"))).toMatchObject({ id: done.id, status: "completed", receipt: "saved" });
  f.restart();
  expect((await worker.work()).runs).toEqual([]);
  expect(f.dispatch).not.toHaveBeenCalled();
});

it("rejects corrupted and wrong-key snapshots, foreign installations, and any existing destination", async () => {
  const f = await fixture("north"), another = await fixture("north");
  const store = scratch(), other = scratch();
  await backupPlatform(f.home, store.key, store.archive);
  const original = readFileSync(store.archive);
  await expect(backupPlatform(f.home, store.key, store.archive)).rejects.toThrow();
  expect(readFileSync(store.archive)).toEqual(original);
  await expect(readPlatformBackup(store.key, store.archive, f.home)).rejects.toThrow("overwrite");
  await expect(readPlatformBackup(store.key, store.archive, another.home)).rejects.toThrow("mismatch");
  await expect(readPlatformBackup(other.key, store.archive)).rejects.toThrow();
  const target = scratch();
  copyFileSync(f.file, join(target.dir, "bot-api.json"));
  original[100] = original[100]! ^ 1;
  writeFileSync(store.archive, original);
  await expect(readPlatformBackup(store.key, store.archive, target.dir)).rejects.toThrow();
  expect(existsSync(join(target.dir, "platform-v1", "runs.db"))).toBe(false);
  expect((await f.client.list()).runs).toEqual([]);
});

it("pauses a tenant with its keys, history and place kept, and lets a step already running report its result", async () => {
  const f = await fixture("north");
  const { client, worker, host } = f;
  const { user } = await f.session();
  const monitor = createMonitorClient({ endpoint: f.endpoint, token: f.installed.monitorKey!, tenant: "north" });
  const running = await client.propose(f.proposal, key("running"));
  await user.decide(running.id, "approve", "rev3");
  await worker.claim(running.id, "rev3", key("worker1"));
  const waiting = await client.propose(f.proposal, key("waiting"));

  expect(host.pause("bot", true, "north")).toEqual({ id: f.installed.id, tenant: "north", paused: true });
  expect(host.pause("bot", true, "north").paused).toBe(true);
  await expect(client.list()).rejects.toMatchObject({ status: 403, code: "paused" });
  await expect(client.send({ ...scope, message: "hello" }, key("chat"))).rejects.toMatchObject({ code: "paused" });
  await expect(client.createSession({ ...scope, permissions: ["read"] })).rejects.toMatchObject({ code: "paused" });
  await expect(worker.work()).rejects.toMatchObject({ code: "paused" });
  await expect(worker.claim(waiting.id, "rev3", key("worker2"))).rejects.toMatchObject({ code: "paused" });
  await expect(user.get(waiting.id)).rejects.toMatchObject({ status: 401 });
  expect((await monitor.health()).total).toBe(2);
  expect(await worker.finish(running.id, "completed", "note-1", key("worker1"))).toMatchObject({ status: "completed", receipt: "note-1" });
  expect(host.tenants().size).toBe(1);
  expect(f.dispatch).not.toHaveBeenCalled();

  f.restart();
  await expect(client.list()).rejects.toMatchObject({ code: "paused" });
  expect(f.host.pause("bot", false, "north").paused).toBe(false);
  expect((await client.list()).runs.map(run => run.id).sort()).toEqual([running.id, waiting.id].sort());
  await expect(user.get(waiting.id)).rejects.toMatchObject({ status: 401 });
});

it("keeps a paused tenant paused through new keys, and refuses to pause what it cannot", async () => {
  const f = await fixture("north");
  expect(() => f.host.pause("other", true, "north")).toThrow("not_installed");
  expect(() => f.host.pause("bot", true, "south")).toThrow("tenant_mismatch");
  f.host.pause("bot", true, "north");
  const rotated = f.host.configure("bot", "rotate", "admin", "north");
  const client = createPlatformClient({ endpoint: f.endpoint, token: rotated.key!, tenant: "north" });
  await expect(client.list()).rejects.toMatchObject({ code: "paused" });
  expect(rotated).toMatchObject({ paused: true });
  f.manager.revokeMintedBy("admin");
  expect(() => f.host.pause("bot", false, "north")).toThrow("recovery_required");
  expect(f.host.configure("bot", "recover", "admin", "north")).toMatchObject({ paused: true, key: expect.stringMatching(/^omp_/) });
  f.host.pause("bot", false, "north");
  f.restart(true);
  expect(() => f.host.pause("bot", true, "north")).toThrow("missing_journal");
});

it("starts a bot added for a paused tenant paused, so it does not give access back", async () => {
  const f = await fixture("north");
  const add = (bot: string, tenant: string) => { f.manager.enable(bot); return f.host.configure(bot, "enable", "admin", tenant); };
  expect(add("second", "north")).not.toHaveProperty("paused");
  f.host.pause("bot", true, "north");
  expect(add("third", "north"), "one of its bots is still on").not.toHaveProperty("paused");
  for (const bot of ["second", "third"]) f.host.pause(bot, true, "north");
  expect(add("fourth", "north")).toMatchObject({ paused: true, key: expect.stringMatching(/^omp_/) });
  expect(f.manager.platform("fourth")?.paused).toBe(true);
  for (const bot of ["bot", "second", "third", "fourth"]) f.host.pause(bot, false, "north");
  expect(add("fifth", "north")).not.toHaveProperty("paused");
});

it("pauses an installation on hold, so its new keys do not give access back", async () => {
  const f = await fixture("north");
  const recovered = () => f.host.configure("bot", "recover", "admin", "north");
  const listed = () => f.host.overview(0).installations.find(one => one.bot === "bot");
  f.manager.revokeMintedBy("admin");
  expect(f.host.pause("bot", true, "north")).toMatchObject({ paused: true });
  expect(listed()).toMatchObject({ state: "hold", blocked: "recovery_required", paused: true });
  const issued = recovered();
  expect(issued).toMatchObject({ paused: true });
  expect(listed()).toMatchObject({ state: "off", paused: true });
  await expect(createPlatformClient({ endpoint: f.endpoint, token: issued.key!, tenant: "north" }).list()).rejects.toMatchObject({ code: "paused" });

  // Held after its tenant's other bot was paused, and never paused itself.
  f.host.pause("bot", false, "north");
  expect(recovered).toThrow("not_restored");
  f.manager.enable("other");
  f.host.configure("other", "enable", "someone", "north");
  f.host.pause("other", true, "north");
  f.manager.revokeMintedBy("admin");
  expect(listed()).not.toHaveProperty("paused");
  expect(recovered()).toMatchObject({ paused: true });
  f.host.pause("other", false, "north");
  f.host.pause("bot", false, "north");
  f.manager.revokeMintedBy("admin");
  expect(recovered(), "its tenant was on").not.toHaveProperty("paused");
});

it("ends an installation on hold only when asked to, and never one with a step under way", async () => {
  const f = await fixture("north");
  const { id } = await f.client.propose(f.proposal, key("step"));
  const { user } = await f.session();
  await user.decide(id, "approve", "rev3");
  await f.worker.claim(id, "rev3", key("worker1"));
  f.manager.revokeMintedBy("admin");
  expect(() => f.host.configure("bot", "disable", "admin", "north")).toThrow("recovery_required");
  expect(() => f.host.configure("bot", "disable", "admin", "north", true)).toThrow("reconcile_before_disable");
  const other = await fixture("north");
  other.manager.revokeMintedBy("admin");
  other.host.configure("bot", "disable", "admin", "north", true);
  expect(other.host.overview(0).installations).toEqual([]);
  expect(other.host.tenants().size).toBe(0);
});

it("indexes an existing history when the server starts, and none is made for a server without one", async () => {
  const f = await fixture("north");
  const file = join(f.home, "platform-v1", "runs.db");
  const read = (sql: string) => { const db = new DatabaseSync(file); try { return db.prepare(sql).all(); } finally { db.close(); } };
  const indexed = () => read("SELECT name FROM sqlite_master WHERE type='index' AND name='answered'").length;
  const db = new DatabaseSync(file);
  try { db.exec("DROP INDEX answered"); } finally { db.close(); }
  expect(indexed()).toBe(0);
  f.restart();
  expect(indexed(), "before any request").toBe(1);
  f.restart(true);
  expect(existsSync(file)).toBe(false);
});

it("lists what each installation is doing without making a journal", async () => {
  const f = await fixture("north");
  const since = Date.now() - 7 * 86_400_000;
  const listed = () => f.host.overview(since).installations;
  expect(listed()).toEqual([{ bot: "bot", tenant: "north", state: "on", answers: 0, failures: 0, executing: false, waiting: 0 }]);
  f.dispatch.mockImplementation(async (_bot, _message, _thread, bind) => bind("thread", "message"));
  f.inspect.mockReturnValue({ status: "running" });
  for (const [index, name] of ["a", "b", "c"].entries()) await f.client.send({ ...scope, resource: "order-" + index, message: "Hello" }, key(name));
  expect(listed()[0]).toMatchObject({ answers: 0, failures: 0, lastActivityAt: expect.any(Number) });
  // Nobody asked for these again: the list settles them as the backend's next read would.
  f.inspect.mockReturnValueOnce({ status: "completed", reply: "Hi" }).mockReturnValueOnce({ status: "failed", failure: "engine_auth" }).mockReturnValueOnce({ status: "operator_required" });
  expect(listed()[0]).toMatchObject({ answers: 1, failures: 1, lastFailure: "engine_auth", waiting: 1 });
  await f.client.propose(f.proposal, key("step"));
  expect(listed()[0], "a step is not a chat").toMatchObject({ answers: 1, failures: 1 });
  expect(f.host.overview(Date.now() + 60_000).installations[0]).toMatchObject({ answers: 0, failures: 0 });

  f.host.pause("bot", true, "north");
  expect(listed()[0]).toMatchObject({ state: "off", paused: true });
  f.host.pause("bot", false, "north");
  expect((await f.client.list()).runs).toHaveLength(4);
  f.manager.setActsAsOwner("bot", true);
  expect(listed()[0]).toMatchObject({ state: "hold", blocked: "recovery_required", detached: true });
  f.manager.setActsAsOwner("bot", false);
  expect(listed()[0]).toMatchObject({ state: "hold", blocked: "recovery_required" });
  expect(f.host.configure("bot", "recover", "admin", "north")).toMatchObject({ id: f.installed.id, key: expect.stringMatching(/^omp_/) });
  expect(listed()[0]).toMatchObject({ state: "on", answers: 1 });
  f.restart(true);
  expect(listed()[0]).toMatchObject({ state: "hold", blocked: "missing_journal", answers: 0 });
  expect(existsSync(join(f.home, "platform-v1", "runs.db"))).toBe(false);
  f.manager.disable("bot");
});

it("names an installation whose keys are gone only while another one names its tenant", async () => {
  const f = await fixture("north");
  f.manager.enable("other");
  f.host.configure("other", "enable", "admin", "north");
  f.manager.disable("bot");
  const gone = () => f.host.overview(0).installations.find(one => one.bot === "bot");
  expect(gone()).toMatchObject({ tenant: "north", state: "hold", detached: true });
  f.manager.disable("other");
  expect(gone()).toMatchObject({ nameLost: true, state: "hold", detached: true });
  expect(gone()).not.toHaveProperty("tenant");
});

it("refuses to pause an installation without a tenant, whose ordinary Bot API key would go on starting turns", async () => {
  const f = await fixture();
  expect(() => f.host.pause("bot", true)).toThrow("tenant_required");
  expect(f.manager.platform("bot")?.paused).toBeUndefined();
  await expect(f.client.list()).resolves.toMatchObject({ runs: [] });
});
