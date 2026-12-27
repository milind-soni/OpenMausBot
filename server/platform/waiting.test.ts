import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createMonitorClient, createPlatformClient, createSessionClient, type Run } from "../../packages/mausbot-sdk/src/index.ts";
import { BotApiManager } from "../bot-api.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPlatformHost } from "./host.ts";
import { MESSAGES_PER_USER } from "./pace.ts";
import { createWaitingLine, LONGEST_WAIT_MS, WAITING_PER_BOT, WAITING_PER_USER } from "./waiting.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** A server whose bots each answer one message at a time, until `finish`. */
async function fixture(tenant?: string) {
  const home = mkdtempSync(join(tmpdir(), "omb-waiting-"));
  const file = join(home, "bot-api.json");
  const manager = new BotApiManager({ file });
  const started: string[] = [];
  const answering = new Map<string, string>();
  let clock = Date.now(), usable = true, frozen = false, breaksOff = false, claims = 0, threads = 0;
  let refusal: Error | undefined, setUp: Promise<void> | undefined;
  const create = () => createPlatformHost({
    home, manager, now: () => clock, available: () => usable, sameAudience: () => true,
    claim() {
      if (frozen) throw Object.assign(new Error("moving"), { status: 409 });
      claims++;
      return () => { claims--; };
    },
    placeFree: (bot, thread) => ![...answering].some(([busy, by]) => by === bot || busy === thread),
    places: () => WAITING_PER_BOT,
    async dispatch(bot, message, thread = `thread-${++threads}`, bind) {
      if (refusal) throw refusal;
      bind(thread, `message-${started.push(message)}`);
      if (setUp) await setUp;
      answering.set(thread, bot);
    },
    current: () => true,
    inspect: (_bot, thread) => answering.has(thread) ? { status: "running" } : breaksOff ? { status: "failed" } : { status: "completed", reply: "answer" },
    cancel: async (_bot, thread) => { answering.delete(thread); },
  });
  let host = create();
  const http = createServer((req, res) => { void host.door(req, res, new URL(req.url!, "http://localhost")); });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    host.close();
    await removeTempDir(home);
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const install = (bot: string) => {
    manager.enable(bot);
    const { key, id, monitorKey } = host.configure(bot, "enable", "admin", tenant);
    const endpoint = `http://127.0.0.1:${address.port}/hooks/platform/v1/${bot}`;
    const client = createPlatformClient({ endpoint, tenant, token: key! });
    return {
      id: id!, endpoint, key: key!, client,
      health: () => createMonitorClient({ endpoint, tenant, token: monitorKey! }).health(),
      send: (subject: string, message: string, parentId?: string) =>
        client.send({ subject, resource: "order", message, parentId }, { idempotencyKey: message.replaceAll(" ", "-") }),
      async session(subject: string) {
        const { id, token } = await client.createSession({ subject, resource: "order", permissions: ["read", "chat", "cancel"], ttlSeconds: 30 });
        return { id, user: createSessionClient({ endpoint, tenant, token }) };
      },
    };
  };
  return {
    ...install("bot"), install, manager, started, tenant, claims: () => claims, get host() { return host; },
    finish(bot = "bot") { for (const [thread, by] of answering) if (by === bot) answering.delete(thread); },
    work(bot: string, thread: string) { answering.set(thread, bot); },
    tick(ms: number) { clock += ms; }, usable(on: boolean) { usable = on; }, freeze(on: boolean) { frozen = on; }, breakOff(on: boolean) { breaksOff = on; },
    refuse(error: Error) { refusal = error; }, setUpUntil(done: Promise<void>) { setUp = done; },
    restart() {
      host.close();
      answering.clear();
      host = create();
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const status = (f: Pick<Fixture, "client">, run: Run) => expect.poll(async () => (await f.client.get(run.id)).status, { interval: 25, timeout: 5_000 });
const started = (f: Pick<Fixture, "started">, count: number) => vi.waitFor(() => expect(f.started).toHaveLength(count), { interval: 25, timeout: 5_000 });
/** Long enough for the line to be looked at several times. */
const looks = () => new Promise(resolve => setTimeout(resolve, 700));

/** The line at a bot that has three places, none of them free. */
function fullBot() {
  const line = createWaitingLine({ placeFree: () => false, places: () => 3, now: Date.now });
  let runs = 0;
  return { ...line, send(subject: string) {
    line.assertRoom("bot", subject);
    line.add({ run: `run-${++runs}`, bot: "bot", subject, since: Date.now(), allowed: () => true, start: () => false, end() {} });
  } };
}
const busy = expect.objectContaining({ status: 429, message: "busy" });

it("starts a message when a place comes free, and one user's many never hold up the others", async () => {
  const f = await fixture();
  expect(await f.send("ann", "ann 1")).toMatchObject({ status: "running" });
  const waiting = [await f.send("ann", "ann 2"), await f.send("ann", "ann 3"), await f.send("bob", "bob 1"), await f.send("cy", "cy 1")];
  expect(waiting.map(run => run.status)).toEqual(["starting", "starting", "starting", "starting"]);
  expect(await f.send("ann", "ann 2")).toEqual(waiting[0]);
  for (const count of [2, 3, 4, 5]) {
    f.finish();
    await started(f, count);
  }
  expect(f.started).toEqual(["ann 1", "ann 2", "bob 1", "cy 1", "ann 3"]);
  f.finish();
  await looks();
  expect(await f.client.get(waiting[1]!.id)).toMatchObject({ status: "completed", reply: "answer" });
  expect(f.started).toHaveLength(5);
  expect(f.claims()).toBe(0);
});

it("lets nobody who comes later go before a message that already waits", async () => {
  const f = await fixture();
  for (const message of ["ann 1", "ann 2", "ann 3", "bob 1"]) await f.send(message.split(" ")[0]!, message);
  f.finish();
  await started(f, 2);
  for (const subject of ["cy", "dan", "eve"]) await f.send(subject, `${subject} 1`);
  for (const count of [3, 4, 5, 6, 7]) {
    f.finish();
    await started(f, count);
  }
  expect(f.started).toEqual(["ann 1", "ann 2", "bob 1", "ann 3", "cy 1", "dan 1", "eve 1"]);
});

it("goes on in a conversation from its last message however that ended, and from the one before when the bot never got it", async () => {
  const f = await fixture();
  const first = await f.send("ann", "ann 1");
  await expect(f.send("ann", "too soon", first.id)).rejects.toMatchObject({ code: "not_latest" });
  f.breakOff(true);
  f.finish();
  await status(f, first).toBe("failed");
  f.breakOff(false);
  const second = await f.send("ann", "ann 2", first.id);
  expect(second.status).toBe("running");
  expect(await f.client.cancel(second.id)).toMatchObject({ status: "cancelled" });
  await expect(f.send("ann", "a fork", first.id)).rejects.toMatchObject({ code: "not_latest" });
  await f.send("bob", "bob 1");
  const third = await f.send("ann", "ann 3", second.id);
  expect(third.status).toBe("starting");
  await f.client.cancel(third.id);
  f.finish();
  await expect(f.send("ann", "ann 4", third.id)).rejects.toMatchObject({ status: 409, code: "not_latest" });
  expect(await f.send("ann", "ann 5", second.id)).toMatchObject({ status: "running", parentId: second.id });
  expect(f.started).toEqual(["ann 1", "ann 2", "bob 1", "ann 5"]);
});

it("keeps one bot's full places from holding up another bot, and a busy conversation from holding up the others", async () => {
  const f = await fixture();
  const other = f.install("other");
  const first = await f.send("ann", "ann 1");
  f.finish();
  await status(f, first).toBe("completed");
  f.work("staff", "thread-1");
  const next = await f.send("ann", "ann 2", first.id);
  expect(next.status).toBe("starting");
  expect(await f.send("bob", "bob 1")).toMatchObject({ status: "running" });
  expect(await f.send("cy", "cy 1")).toMatchObject({ status: "starting" });
  expect(await other.send("ann", "other 1")).toMatchObject({ status: "running" });
  f.finish("staff");
  f.finish();
  await status(f, next).toBe("running");
});

it("refuses a message at once when too many wait, creates no run for it and takes the same key again later", async () => {
  const f = await fixture();
  await f.send("ann", "ann 0");
  for (let at = 1; at <= WAITING_PER_USER; at++) expect(await f.send("ann", `ann ${at}`)).toMatchObject({ status: "starting" });
  const refused = await fetch(f.endpoint + "/runs", { method: "POST", body: JSON.stringify({ subject: "ann", resource: "order", message: "one more" }),
    headers: { authorization: "Bearer " + f.key, "content-type": "application/json", "idempotency-key": "one-more" } });
  expect([refused.status, refused.headers.get("retry-after"), await refused.json()]).toEqual([429, "10", { error: "busy" }]);
  expect((await f.client.list()).runs).toHaveLength(WAITING_PER_USER + 1);
  for (let at = WAITING_PER_USER; at < WAITING_PER_BOT; at++) await f.send(`user-${at}`, `other ${at}`);
  await expect(f.send("zoe", "zoe 1")).rejects.toMatchObject({ status: 429, code: "busy" });
  f.finish();
  await started(f, 2);
  expect(await f.send("zoe", "zoe 1")).toMatchObject({ status: "starting" });
});

it.each<[string, number[], number]>([
  ["nothing is known of its answers", [], 12],
  ["its answers take ten seconds", [10], 36],
  ["its answers take ten seconds on average", [2, 18], 36],
  ["its answers take a second", [1], WAITING_PER_BOT],
  ["its answers take minutes", [300], 12],
  ["it got quicker twenty answers ago", [...Array(5).fill(300), ...Array(20).fill(10)], 36],
])("lets as many messages wait for three places as can start in time, when %s", (_, seconds, most) => {
  const line = fullBot();
  for (const took of seconds) line.turnEnded("bot", took * 1000);
  line.turnEnded("other", 1);
  for (let at = 0; at < most; at++) line.send(`user-${at}`);
  expect(() => line.send(`user-${most}`)).toThrow(busy);
  line.close();
});

it("keeps room for someone new when a few people have filled the line", () => {
  const line = fullBot(), writers = ["ann", "bob", "cy"];
  for (const writer of writers) for (let at = 0; at < 4; at++) line.send(writer);
  for (const writer of writers) expect(() => line.send(writer)).toThrow(busy);
  for (let person = 4; person <= 12; person++) line.send(`person-${person}`);
  expect(() => line.send("person-4")).toThrow(busy);
  expect(() => line.send("person-13")).toThrow(busy);
  line.close();
});

it("cancels a waiting message at once, gives its place in the line back and lets the conversation go on", async () => {
  const f = await fixture();
  const { user } = await f.session("ann");
  const first = await user.send({ message: "first" }, { idempotencyKey: "first" });
  f.finish();
  await status(f, first).toBe("completed");
  await f.send("bob", "bob 1");
  const next = await user.send({ message: "next", parentId: first.id }, { idempotencyKey: "next" });
  for (let at = 1; at < WAITING_PER_USER; at++) await f.send("ann", `ann ${at}`);
  await expect(f.send("ann", "too many")).rejects.toMatchObject({ code: "busy" });
  expect(await user.cancel(next.id)).toMatchObject({ status: "cancelled" });
  expect(await user.cancel(next.id)).toMatchObject({ status: "cancelled" });
  const again = await user.send({ message: "again", parentId: first.id }, { idempotencyKey: "again" });
  expect(again).toMatchObject({ status: "starting", parentId: first.id });
  f.finish();
  await looks();
  expect(f.started).not.toContain("next");
});

it("ends a message that waited too long as busy, for the backend and a session, and lets the conversation go on", async () => {
  const f = await fixture();
  const first = await f.send("ann", "ann 1");
  f.finish();
  await status(f, first).toBe("completed");
  await f.send("bob", "bob 1");
  const next = await f.send("ann", "ann 2", first.id);
  f.tick(LONGEST_WAIT_MS - 1);
  await looks();
  expect(await f.client.get(next.id)).toMatchObject({ status: "starting" });
  f.tick(1);
  await status(f, next).toBe("failed");
  expect(await f.client.get(next.id)).toMatchObject({ failure: "busy" });
  const { user } = await f.session("ann");
  expect(await user.get(next.id)).toMatchObject({ status: "failed", failure: "busy" });
  expect(await f.send("ann", "ann 2", first.id)).toMatchObject({ id: next.id, status: "failed" });
  expect(await f.send("ann", "ann 3", first.id)).toMatchObject({ status: "starting" });
  f.finish();
  await looks();
  expect(f.started).toEqual(["ann 1", "bob 1", "ann 3"]);
});

it("never starts a message that was waiting when the server restarted, and says so", async () => {
  const errors = vi.spyOn(console, "error");
  const f = await fixture();
  await f.send("bob", "bob 1");
  const waiting = await f.send("ann", "ann 1");
  f.restart();
  await looks();
  expect(await f.send("ann", "ann 1")).toMatchObject({ id: waiting.id, status: "failed", failure: "busy" });
  expect(f.started).toEqual(["bob 1"]);
  expect((await f.client.events()).events.filter(change => change.runId === waiting.id).map(change => change.status)).toEqual(["starting", "failed"]);
  expect(errors).not.toHaveBeenCalled();
});

it.each<[string, (f: Fixture, session: string) => unknown]>([
  ["the customer is paused", f => f.host.pause("bot", true, f.tenant)],
  ["the keys are replaced", f => f.host.configure("bot", "rotate", "admin", f.tenant)],
  ["the bot can no longer be used", f => f.usable(false)],
  ["the session is revoked", (f, session) => f.client.revokeSession(session)],
])("never starts a waiting message once %s", async (_, end) => {
  const f = await fixture("north");
  const { id, user } = await f.session("ann");
  await f.send("bob", "bob 1");
  const waiting = await user.send({ message: "ann 1" }, { idempotencyKey: "ann-1" });
  expect(waiting.status).toBe("starting");
  await end(f, id);
  f.finish();
  await looks();
  expect(f.started).toEqual(["bob 1"]);
  f.usable(true);
  if (f.manager.platform("bot")?.paused) f.host.pause("bot", false, f.tenant);
  const key = f.host.configure("bot", "rotate", "admin", f.tenant).key!;
  await looks();
  expect(await createPlatformClient({ endpoint: f.endpoint, tenant: f.tenant, token: key }).get(waiting.id)).toMatchObject({ status: "cancelled" });
  expect(f.started).toEqual(["bob 1"]);
});

it("ends a stopped customer's waiting messages at once, so turning it on again starts none of them", async () => {
  const f = await fixture("north");
  const stock = f.install("stock");
  await stock.client.setSenders([f.id]);
  const source = await f.send("ann", "ann 1");
  f.finish();
  await status(f, source).toBe("completed");
  await f.send("bob", "bob 1");
  await stock.send("cy", "cy 1");
  const waiting = [await f.send("ann", "ann 2"), await f.client.delegate({ target: stock.id, sourceRunId: source.id, instruction: "handed over" }, { idempotencyKey: "hand" })];
  expect(waiting.map(run => run.status)).toEqual(["starting", "starting"]);
  const test = f.host.test("bot", "test 1");
  f.host.pause("bot", true, f.tenant);
  f.host.pause("bot", false, f.tenant);
  for (const run of waiting) expect(await f.client.get(run.id)).toMatchObject({ status: "cancelled" });
  expect(test()).toEqual({ status: "cancelled" });
  f.finish();
  f.finish("stock");
  await looks();
  expect(f.started).toEqual(["ann 1", "bob 1", "cy 1"]);
});

it("has an admin's test message wait its turn as one more person's, outside the journal", async () => {
  const f = await fixture("north");
  for (const message of ["ann 1", "ann 2", "ann 3"]) await f.send("ann", message);
  const test = f.host.test("bot", "test 1");
  expect(test()).toEqual({ status: "running" });
  for (const count of [2, 3, 4]) {
    f.finish();
    await started(f, count);
  }
  expect(f.started).toEqual(["ann 1", "ann 2", "test 1", "ann 3"]);
  expect(test()).toEqual({ status: "completed", reply: "answer" });
  expect((await f.client.list()).runs).toHaveLength(3);
  expect(f.claims()).toBe(0);
});

it("lets no more test messages wait than one person's", async () => {
  const f = await fixture("north");
  await f.send("bob", "bob 1");
  for (let at = 1; at <= WAITING_PER_USER; at++) f.host.test("bot", `test ${at}`);
  expect(() => f.host.test("bot", "too many")).toThrow(busy);
  expect(await f.send("ann", "ann 1")).toMatchObject({ status: "starting" });
});

it("calls a test message running while its turn is being set up", async () => {
  const f = await fixture("north");
  let ready = () => {};
  f.setUpUntil(new Promise(resolve => { ready = resolve; }));
  const test = f.host.test("bot", "test 1");
  await looks();
  expect([f.started, test()]).toEqual([["test 1"], { status: "running" }]);
  ready();
  await looks();
  expect(test()).toEqual({ status: "running" });
  f.finish();
  expect(test()).toEqual({ status: "completed", reply: "answer" });
});

it.each<[string, (f: Fixture) => unknown, object]>([
  ["its customer is stopped", f => f.host.pause("bot", true, f.tenant), { status: "cancelled" }],
  ["the bot can no longer be used", f => f.usable(false), { status: "cancelled" }],
  ["it has waited too long", f => f.tick(LONGEST_WAIT_MS), { status: "failed", failure: "busy" }],
])("ends a waiting test message once %s", async (_, end, ended) => {
  const f = await fixture("north");
  await f.send("bob", "bob 1");
  const test = f.host.test("bot", "test 1");
  end(f);
  await vi.waitFor(() => expect(test()).toEqual(ended), { interval: 25, timeout: 5_000 });
  f.finish();
  await looks();
  expect(f.started).toEqual(["bob 1"]);
});

it("starts a waiting test message although the customer's keys were replaced meanwhile, and says why a start was refused", async () => {
  const f = await fixture("north");
  await f.send("bob", "bob 1");
  const test = f.host.test("bot", "test 1");
  f.host.configure("bot", "rotate", "admin", f.tenant);
  f.finish();
  await started(f, 2);
  f.finish();
  f.refuse(Object.assign(new Error("$100 a month reached"), { code: "spend_cap" }));
  const refused = f.host.test("bot", "test 2");
  await vi.waitFor(() => expect(refused()).toEqual({ status: "failed", failure: "spend_cap" }));
  expect(test()).toEqual({ status: "completed", reply: "answer" });
  expect(f.claims()).toBe(0);
});

it("still starts a message whose session has only run out, or after another session was revoked", async () => {
  const f = await fixture();
  const { user } = await f.session("ann"), other = await f.session("ann");
  await f.send("bob", "bob 1");
  const waiting = await user.send({ message: "ann 1" }, { idempotencyKey: "ann-1" });
  f.tick(31_000);
  await expect(user.get(waiting.id)).rejects.toMatchObject({ status: 401 });
  await f.client.revokeSession(other.id);
  f.finish();
  await status(f, waiting).toBe("running");
});

it("keeps messages waiting while the server may start nothing", async () => {
  const f = await fixture();
  await f.send("bob", "bob 1");
  const waiting = await f.send("ann", "ann 1");
  f.finish();
  f.freeze(true);
  await looks();
  expect(f.started).toEqual(["bob 1"]);
  f.freeze(false);
  await status(f, waiting).toBe("running");
  expect(f.claims()).toBe(0);
});

it("hands a waiting delegation over only while the receiver still takes it", async () => {
  const f = await fixture("north");
  const stock = f.install("stock");
  await stock.client.setSenders([f.id]);
  const source = await f.send("ann", "ann 1");
  f.finish();
  await status(f, source).toBe("completed");
  await stock.send("bob", "bob 1");
  const hand = (instruction: string) => f.client.delegate({ target: stock.id, sourceRunId: source.id, instruction }, { idempotencyKey: instruction });
  const [kept, dropped] = [await hand("kept"), await hand("dropped")];
  expect([kept.status, dropped.status]).toEqual(["starting", "starting"]);
  f.finish("stock");
  await status(f, kept).toBe("running");
  await stock.client.setSenders([]);
  await status(f, dropped).toBe("cancelled");
  expect(f.started.map(message => message.split("\n")[0])).toEqual(["ann 1", "bob 1", "kept"]);
});

it("ends a waiting message with the reason its start was refused, for the backend key only", async () => {
  const f = await fixture();
  const { user } = await f.session("ann");
  await f.send("bob", "bob 1");
  const waiting = await user.send({ message: "ann 1" }, { idempotencyKey: "ann-1" });
  f.refuse(Object.assign(new Error("$100 a month reached"), { code: "spend_cap" }));
  f.finish();
  await status(f, waiting).toBe("failed");
  expect(await f.client.get(waiting.id)).toMatchObject({ failure: "spend_cap" });
  expect(await user.get(waiting.id)).not.toHaveProperty("failure");
  expect(f.claims()).toBe(0);
});

it("ends a waiting message and refuses a new one at the customer's limit at once, and tells the chat's own session too", async () => {
  const f = await fixture();
  const { user } = await f.session("ann");
  await f.send("bob", "bob 1");
  const waiting = await user.send({ message: "ann 1" }, { idempotencyKey: "ann-1" });
  const limit = () => f.refuse(Object.assign(new Error("north used it up"), { code: "usage_limit" }));
  limit();
  f.finish();
  await status(f, waiting).toBe("failed");
  limit();
  const next = await user.send({ message: "ann 2" }, { idempotencyKey: "ann-2" });
  for (const run of [next, await user.get(waiting.id), await f.client.get(waiting.id), await f.client.get(next.id)]) expect(run).toMatchObject({ status: "failed", failure: "usage_limit" });
  expect(f.started).toEqual(["bob 1"]);
  expect(f.claims()).toBe(0);
});

it("reports a full line as healthy, and messages that waited too long as failures", async () => {
  const f = await fixture();
  await f.send("ann", "ann 1");
  for (let at = 1; at <= WAITING_PER_BOT; at++) await f.send(`user-${at}`, `other ${at}`);
  expect(await f.health()).toMatchObject({ alerts: ["backup_due"], counts: { running: 1, starting: WAITING_PER_BOT } });
  f.tick(LONGEST_WAIT_MS);
  await expect.poll(async () => (await f.health()).counts, { interval: 100, timeout: 5_000 }).toEqual({ running: 1, failed: WAITING_PER_BOT });
  expect((await f.health()).alerts).toEqual(["backup_due", "recent_failures"]);
});

it("counts each user's messages a minute for themselves, also one another bot hands over, and a repeated one once", async () => {
  const f = await fixture("north");
  const stock = f.install("stock");
  await stock.client.setSenders([f.id]);
  const send = async (subject: string, message: string, to: Pick<Fixture, "send"> = f) => {
    const run = await to.send(subject, message);
    f.finish();
    f.finish("stock");
    return run;
  };
  const source = await send("ann", "ann 0");
  for (let at = 1; at < MESSAGES_PER_USER; at++) await send("ann", `ann ${at}`);
  await expect(f.send("ann", "one too many")).rejects.toMatchObject({ status: 429, code: "rate_limited" });
  expect(await send("ann", "ann 0")).toMatchObject({ id: source.id });
  await send("bob", "bob 1");
  for (let at = 1; at < MESSAGES_PER_USER; at++) await send("ann", `stock ${at}`, stock);
  const hand = (instruction: string) => f.client.delegate({ target: stock.id, sourceRunId: source.id, instruction }, { idempotencyKey: instruction });
  await hand("last");
  await expect(hand("one-too-many")).rejects.toMatchObject({ status: 429, code: "rate_limited" });
  await send("bob", "stock bob", stock);
  f.tick(60_000);
  await send("ann", "ann again");
});

it("wakes only the pages that follow an ended answer, also where another bot gave it", async () => {
  const f = await fixture("north");
  const stock = f.install("stock");
  await stock.client.setSenders([f.id]);
  /** What a page is told next, once it has caught up. */
  const page = async (at: Pick<Fixture, "session">, subject: string) => {
    const { id, user } = await at.session(subject);
    const cursor = (await user.events()).events.at(-1)?.cursor ?? 0;
    const next = user.events(cursor, { wait: 20 }).then(({ events }) => events.map(change => change.status), error => error.code);
    return { id, next, quiet: () => Promise.race([next, new Promise(resolve => setTimeout(resolve, 300, "quiet"))]) };
  };
  const source = await f.send("ann", "ann 1");
  f.finish();
  await status(f, source).toBe("completed");
  await f.send("bob", "bob 1");
  await f.client.delegate({ target: stock.id, sourceRunId: source.id, instruction: "check" }, { idempotencyKey: "check" });
  const pages = [await page(f, "ann"), await page(f, "ann")], bob = await page(f, "bob"), cy = await page(f, "cy");
  const others = [await page(f, "dan"), await page(stock, "ann")];
  for (const waiting of [...pages, bob, cy, ...others]) expect(await waiting.quiet()).toBe("quiet");

  // The turn is over, and its thread is busy for a moment longer.
  void f.host.messageEnded("stock", "message-3");
  for (const waiting of pages) expect(await waiting.quiet()).toBe("quiet");
  f.finish("stock");
  for (const waiting of pages) expect(await waiting.next).toEqual(["completed"]);
  for (const waiting of [bob, cy, ...others]) expect(await waiting.quiet()).toBe("quiet");

  f.finish();
  void f.host.messageEnded("bot", "message-2");
  expect(await bob.next).toEqual(["completed"]);
  await f.client.revokeSession(cy.id);
  expect(await cy.next).toBe("unauthorized");
  for (const waiting of others) expect(await waiting.quiet()).toBe("quiet");
});

it.each(["deleted", "disabled"])("tells the pages that follow a handed-over message at once when the bot that has it is %s", async how => {
  const f = await fixture("north");
  const stock = f.install("stock");
  await stock.client.setSenders([f.id]);
  const source = await f.send("ann", "ann 1");
  f.finish();
  await status(f, source).toBe("completed");
  await f.client.delegate({ target: stock.id, sourceRunId: source.id, instruction: "check" }, { idempotencyKey: "check" });
  const { user } = await f.session("ann");
  const page = user.events((await user.events()).events.at(-1)!.cursor, { wait: 20 });
  const soon = (ms: number) => Promise.race([page, new Promise(resolve => setTimeout(resolve, ms, "nothing yet"))]);
  expect(await soon(300)).toBe("nothing yet");
  if (how === "deleted") {
    // The app stops the turn first, and the thread is still busy when the bot goes.
    void f.host.messageEnded("stock", "message-2");
    f.manager.removeForBot("stock");
  } else f.host.configure("stock", "disable", "admin", "north");
  expect(await soon(5_000)).toMatchObject({ events: [{ status: "failed" }] });
});
