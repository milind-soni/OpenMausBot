import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { createMonitorClient, createPlatformClient, createSessionClient, type Run, type Status } from "../../packages/mausbot-sdk/src/index.ts";
import { BotApiManager } from "../bot-api.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPlatformHost } from "./host.ts";
import { RUNS_KEPT, type Entry } from "./journal.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;

/** A bot that answers at once, or when the test says so, on a server whose clock the test moves. */
async function fixture(tenant?: string) {
  const home = mkdtempSync(join(tmpdir(), "omb-history-"));
  const manager = new BotApiManager({ file: join(home, "bot-api.json") });
  let clock = Date.now(), sent = 0, status: Status = "completed", meanwhile: (() => void) | undefined;
  const threads: string[] = [];
  const host = createPlatformHost({ home, manager, now: () => clock, available: () => true, sameAudience: () => true, placeFree: () => true, places: () => 3, current: () => true, cancel: async () => {},
    dispatch: async (_bot, _message, thread = `thread-${++sent}`, bind) => { threads.push(thread); bind(thread, `message-${threads.length}`); }, inspect: () => ({ status, reply: "Hello" }) });
  const http = createServer((req, res) => {
    void host.door(req, res, new URL(req.url!, "http://localhost"));
    // The server has read the head by now, and waits for the body.
    if (req.method !== "POST") return;
    meanwhile?.();
    meanwhile = undefined;
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const install = (bot: string) => {
    manager.enable(bot);
    const { key, monitorKey, id } = host.configure(bot, "enable", "admin", tenant);
    const endpoint = `http://127.0.0.1:${(http.address() as AddressInfo).port}/hooks/platform/v1/${bot}`;
    return { id: id!, endpoint, client: createPlatformClient({ endpoint, tenant, token: key! }), monitor: createMonitorClient({ endpoint, tenant, token: monitorKey! }) };
  };
  const { id: installation, endpoint, client, monitor } = install("bot");
  const db = new DatabaseSync(join(home, "platform-v1", "runs.db"));
  db.exec("PRAGMA synchronous=OFF");
  onTestFinished(async () => {
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    db.close();
    host.close();
    await removeTempDir(home);
  });
  const action = { name: "refund", version: "1", input: {} };
  return {
    client, threads, installation, install,
    health: () => monitor.health(),
    async page(subject: string) {
      const { token } = await client.createSession({ subject, resource: "order", permissions: ["read"] });
      return createSessionClient({ endpoint, tenant, token });
    },
    answers(next: Status) { status = next; },
    pause: (paused: boolean) => host.pause("bot", paused, tenant),
    tick(ms: number) { clock += ms; },
    /** Lets `ms` pass between the head and the body of the next POST. */
    tickMeanwhile(ms: number) { meanwhile = () => { clock += ms; }; },
    send: (name: string, subject = name, parentId?: string) => client.send({ subject, resource: "order", message: name, parentId }, { idempotencyKey: name }),
    propose: (name: string) => client.propose({ subject: name, resource: "order", action, expiresAt: clock + 20 * DAY }, { idempotencyKey: name }),
    /** Adds runs that last changed `ago`, the first ones first. */
    fill(name: string, count: number, ago: number, status: Status = "completed", into = installation) {
      const add = db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,NULL,?)"), at = clock - ago;
      db.exec("BEGIN");
      for (let index = 0; index < count; index++) {
        const id = `${name}-${index}`, common = { id, subject: name, resource: "order", status, createdAt: at, updatedAt: at };
        const run: Run = ["waiting", "review", "approved", "executing", "rejected", "expired"].includes(status) ? { ...common, kind: "action", action, expiresAt: at + HOUR } : { ...common, kind: "message" };
        add.run(id, into, name, "order", id, "digest", status, at, JSON.stringify({ run } satisfies Entry));
      }
      db.exec("COMMIT");
    },
    drop(name: string) { db.prepare("DELETE FROM runs WHERE subject=?").run(name); },
    kept: (name = "") => Number(db.prepare("SELECT count(*) n FROM runs WHERE subject LIKE ?").get(name + "%")!.n),
  };
}

const refusal = (request: Promise<Run>) => request.then(() => { throw new Error("It was taken"); }, ({ status, code, retryAfter }) => ({ status, code, retryAfter }));

it("keeps every run of the last day, and then lets the oldest finished one make way", async () => {
  const f = await fixture();
  const open = await f.propose("open");
  const first = await f.send("first");
  f.tick(HOUR);
  const second = await f.send("second");
  f.fill("later", RUNS_KEPT - 3, 0);
  expect(await refusal(f.send("new"))).toEqual({ status: 429, code: "capacity", retryAfter: 23 * 3600 });
  f.tick(23 * HOUR - 1);
  for (let attempt = 0; attempt < 11; attempt++) expect(await refusal(f.send("new"))).toEqual({ status: 429, code: "capacity", retryAfter: 1 });
  expect(await refusal(f.propose("new"))).toMatchObject({ code: "capacity" });
  for (const run of [first, second]) expect(await f.send(run.subject)).toEqual(run);
  expect(f.kept()).toBe(RUNS_KEPT);
  f.tick(1);
  expect(await f.send("new")).toMatchObject({ status: "completed", reply: "Hello" });
  await expect(f.client.get(first.id)).rejects.toMatchObject({ status: 404 });
  expect((await f.client.events()).events.map(change => change.runId)).not.toContain(first.id);
  expect(await f.client.get(second.id)).toEqual(second);
  expect(await f.client.get(open.id)).toEqual(open);
  expect(f.kept()).toBe(RUNS_KEPT);
});

it("keeps what an unfinished message goes on from, also when its day ends while the request is read", async () => {
  const f = await fixture("north");
  const stock = f.install("stock");
  await stock.client.setSenders([f.installation]);
  const question = await f.send("question", "ann");
  f.fill("other", 1, 0);
  f.tick(1);
  const source = await f.send("source");
  f.tick(HOUR);
  f.fill("later", RUNS_KEPT - 3, 0);
  f.tick(23 * HOUR - 2);
  expect(await refusal(f.send("early"))).toMatchObject({ code: "capacity", retryAfter: 1 });
  f.answers("running");
  f.tickMeanwhile(1);
  const next = await f.send("next", "ann", question.id);
  f.tickMeanwhile(1);
  const handed = await f.client.delegate({ target: stock.id, sourceRunId: source.id, instruction: "Check it" }, { idempotencyKey: "handed" });
  // One was old enough to go for the first. Nothing was for the second: it is stored all the same, and takes nobody's day.
  expect([next.status, handed.status, f.kept("other"), f.kept("later"), f.kept()]).toEqual(["running", "running", 0, RUNS_KEPT - 3, RUNS_KEPT + 1]);
  expect(f.threads).toEqual(["thread-1", "thread-2", "thread-1", "thread-3"]);
  expect(await refusal(f.send("early"))).toMatchObject({ code: "capacity", retryAfter: 3600 });
  f.tick(HOUR);
  await f.send("new");
  expect([f.kept("later"), f.kept()]).toEqual([RUNS_KEPT - 5, RUNS_KEPT]);
  for (const run of [question, source]) expect(await f.client.get(run.id)).toEqual(run);
  f.answers("completed");
  await f.client.events();
  await f.send("last");
  await f.send("again");
  expect(f.kept("later")).toBe(RUNS_KEPT - 5);
  for (const run of [question, source]) await expect(f.client.get(run.id)).rejects.toMatchObject({ status: 404 });
  expect(await refusal(f.send("too-late", "ann", question.id))).toMatchObject({ status: 404, code: "not_found" });
});

it("clears each finished run but never an unfinished one, however old, and nothing while its customer is paused", async () => {
  const f = await fixture("north");
  const unfinished: Status[] = ["starting", "running", "operator_required", "waiting", "review", "approved", "executing"];
  const finished: Status[] = ["completed", "failed", "rejected", "expired", "cancelled"];
  for (const status of [...unfinished, ...finished]) f.fill(status, 1, 40 * DAY, status);
  f.fill("old", RUNS_KEPT - 12, 2 * DAY);
  f.pause(true);
  expect(await refusal(f.send("paused"))).toMatchObject({ code: "paused" });
  expect(f.kept()).toBe(RUNS_KEPT);
  f.pause(false);
  await f.send("new");
  expect(finished.map(status => f.kept(status))).toEqual([0, 0, 0, 0, 0]);
  expect([f.kept("old"), f.kept()]).toEqual([RUNS_KEPT - 12, RUNS_KEPT - 4]);
  f.fill("more", 4, 2 * DAY);
  for (let index = 0; index < 5; index++) await f.send(`new-${index}`);
  expect([f.kept("old") + f.kept("more"), f.kept()]).toEqual([RUNS_KEPT - 13, RUNS_KEPT]);
  expect(unfinished.map(status => f.kept(status))).toEqual([1, 1, 1, 1, 1, 1, 1]);
});

it("keeps an answer until somebody hears of it, and a day from then, for the backend and for its customer's page", async () => {
  const f = await fixture();
  f.answers("running");
  const asked = await f.send("asked", "ann");
  f.tick(40 * DAY);
  f.fill("old", RUNS_KEPT - 1, 31 * DAY);
  f.answers("completed");
  await f.send("first");
  expect([f.kept("ann"), f.kept("old")]).toEqual([1, RUNS_KEPT - 21]);
  const { events } = await f.client.events();
  expect(events.at(-1)).toMatchObject({ runId: asked.id, status: "completed" });
  f.drop("old");
  f.fill("later", RUNS_KEPT - 2, -HOUR);
  f.tick(DAY - 1);
  expect(await refusal(f.send("early"))).toMatchObject({ code: "capacity", retryAfter: 1 });
  const page = await f.page("ann");
  expect(await page.get(asked.id)).toMatchObject({ status: "completed", reply: "Hello" });
  expect((await page.events()).events.at(-1)).toMatchObject({ runId: asked.id, status: "completed" });
  f.tick(1);
  await f.send("late");
  await expect(page.get(asked.id)).rejects.toMatchObject({ status: 404 });
  expect((await f.send("asked", "ann")).id).not.toBe(asked.id);
});

it("clears nothing for a message it then refuses, or for one it has already", async () => {
  const f = await fixture();
  f.fill("old", RUNS_KEPT, 2 * DAY);
  for (let index = 0; index < 10; index++) await f.send(`ann-${index}`, "ann");
  expect(f.kept("old")).toBe(RUNS_KEPT - 10);
  expect(await refusal(f.send("ann-10", "ann"))).toMatchObject({ code: "rate_limited" });
  expect(await refusal(f.send("bob", "bob", crypto.randomUUID()))).toMatchObject({ code: "not_found" });
  await f.send("ann-9", "ann");
  expect(f.kept("old")).toBe(RUNS_KEPT - 10);
});

it("clears a bot's runs older than 30 days, and more than it keeps, a few with each new one", async () => {
  const f = await fixture();
  const another = f.install("another").id;
  f.fill("ancient", 45, 30 * DAY);
  f.fill("old", RUNS_KEPT - 20, 30 * DAY - 2);
  const left = [];
  for (let index = 0; index < 4; index++) {
    await f.send(`new-${index}`);
    left.push([f.kept("ancient"), f.kept("old") - RUNS_KEPT, f.kept() - RUNS_KEPT]);
  }
  expect(left).toEqual([[19, -20, 0], [0, -20, -18], [0, -20, -17], [0, -20, -16]]);
  f.fill("surplus", 40, 30 * DAY - 1);
  f.fill("theirs", 30, 40 * DAY, "completed", another);
  await f.send("new-4");
  expect([f.kept("surplus"), f.kept("old") - RUNS_KEPT, f.kept("theirs")]).toEqual([20, -20, 30]);
  await f.send("new-5");
  expect([f.kept("surplus"), f.kept("old") - RUNS_KEPT, f.kept("theirs")]).toEqual([14, -20, 30]);
});

it("takes no new run while 250 are open, until one of them ends", async () => {
  const f = await fixture();
  f.fill("open", 250, 0, "review");
  expect(await refusal(f.send("new"))).toEqual({ status: 429, code: "capacity", retryAfter: 60 });
  f.tick(HOUR);
  expect(await f.send("new")).toMatchObject({ status: "completed" });
  expect(f.kept("open")).toBe(250);
});

it("warns when a day's runs or the open ones near the limit, not when old ones fill it", async () => {
  const f = await fixture();
  f.fill("old", RUNS_KEPT - 1, 2 * DAY);
  await f.send("new");
  expect(await f.health()).toMatchObject({ total: RUNS_KEPT, lastDay: 1, alerts: ["backup_due"] });
  f.fill("today", 0.8 * RUNS_KEPT - 2, HOUR);
  expect((await f.health()).alerts).not.toContain("capacity");
  await f.send("last");
  expect(await f.health()).toMatchObject({ lastDay: 0.8 * RUNS_KEPT, alerts: ["backup_due", "capacity"] });
  f.tick(2 * DAY);
  f.fill("open", 199, 0, "review");
  expect((await f.health()).alerts).not.toContain("capacity");
  f.fill("one-more", 1, 0, "review");
  expect((await f.health()).alerts).toContain("capacity");
});
