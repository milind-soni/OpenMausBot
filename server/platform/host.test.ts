import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createPlatformClient, createSessionClient, MausBotError, type Permission } from "../../packages/mausbot-sdk/src/index.ts";
import { BotApiManager } from "../bot-api.ts";
import { createPlatformHost } from "./host.ts";

const scope = { subject: "u42", resource: "order-77" };
const action = { name: "order.note", version: "rev3", input: { note: "ready", count: 2 } };
const key = (idempotencyKey: string) => ({ idempotencyKey });
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "omb-platform-"));
  const file = join(home, "bot-api.json");
  let clock = Date.now(), available = true;
  const dispatch = vi.fn(async () => { throw new Error("secret upstream failure"); });
  let manager = new BotApiManager({ file });
  const create = () => createPlatformHost({ home, manager, available: () => available, now: () => clock, ready() {},
    dispatch, current: () => true, inspect: () => ({ status: "failed" }), cancel: async () => {} });
  let host = create();
  manager.enable("bot");
  const token = host.configure("bot", "enable", "admin").key!;
  let started!: () => void;
  const watching = new Promise<void>(resolve => { started = resolve; });
  const http = createServer((req, res) => {
    void host.door(req, res, new URL(req.url!, "http://localhost"));
    if (req.url?.includes("wait=20")) started();
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    await new Promise<void>(resolve => http.close(() => resolve()));
    host.close();
    rmSync(home, { recursive: true, force: true });
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const endpoint = "http://127.0.0.1:" + address.port + "/hooks/platform/v1/bot";
  const client = createPlatformClient({ endpoint, token });
  async function session(permissions: Permission[] = ["read", "decide"]) {
    const grant = await client.createSession({ ...scope, permissions, ttlSeconds: 30 });
    return { grant, user: createSessionClient({ endpoint, token: grant.token }) };
  }
  return { endpoint, token, client, session, watching, host, manager, dispatch,
    proposal: { ...scope, action, expiresAt: clock + 86_400_000 },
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

it("removes outstanding grants and the journal when a minter leaves or the Bot API key changes", async () => {
  const f = await fixture();
  const run = await f.client.propose(f.proposal, key("new"));
  const { user } = await f.session();
  f.manager.revokeMintedBy("admin");
  await expect(user.list()).rejects.toMatchObject({ status: 401 });
  const token = f.host.configure("bot", "enable").key!;
  const next = createPlatformClient({ endpoint: f.endpoint, token });
  await expect(next.get(run.id)).rejects.toMatchObject({ status: 404 });
  f.manager.enable("bot");
  await expect(next.list()).rejects.toMatchObject({ status: 401 });
  f.manager.setActsAsOwner("bot", true);
  expect(() => f.host.configure("bot", "enable")).toThrow();
});

it("replays 100 unique jobs without an AI turn and resumes from a change cursor", async () => {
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
}, 30_000);

it("keeps an interrupted dispatch terminal on replay and does not disclose its underlying error", async () => {
  const f = await fixture();
  const send = () => f.client.send({ ...scope, message: "hello" }, key("recover"));
  const run = await send();
  expect(run.status).toBe("failed");
  expect(JSON.stringify(run)).not.toContain("secret");
  f.restart();
  expect(await send()).toEqual(run);
  expect(f.dispatch).toHaveBeenCalledTimes(1);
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
