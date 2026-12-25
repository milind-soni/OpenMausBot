import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { createMonitorClient, createPlatformClient, type Run } from "../../packages/mausbot-sdk/src/index.ts";
import { BotApiManager } from "../bot-api.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPlatformHost } from "./host.ts";
import { RUNS_KEPT, RUNS_OPEN, type Entry } from "./journal.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;

/** A bot that answers at once, on a server whose clock the test moves. */
async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "omb-history-"));
  const manager = new BotApiManager({ file: join(home, "bot-api.json") });
  let clock = Date.now(), sent = 0;
  const threads: string[] = [];
  const host = createPlatformHost({ home, manager, now: () => clock, available: () => true, placeFree: () => true, places: () => 3, current: () => true, cancel: async () => {},
    dispatch: async (_bot, _message, thread = `thread-${++sent}`, bind) => { threads.push(thread); bind(thread, `message-${threads.length}`); }, inspect: () => ({ status: "completed", reply: "Hello" }) });
  manager.enable("bot");
  const { key, monitorKey, id: installation } = host.configure("bot", "enable");
  const http = createServer((req, res) => { void host.door(req, res, new URL(req.url!, "http://localhost")); });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const db = new DatabaseSync(join(home, "platform-v1", "runs.db"));
  db.exec("PRAGMA synchronous=OFF");
  onTestFinished(async () => {
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    db.close();
    host.close();
    await removeTempDir(home);
  });
  const endpoint = `http://127.0.0.1:${(http.address() as AddressInfo).port}/hooks/platform/v1/bot`;
  const client = createPlatformClient({ endpoint, token: key! });
  const action = { name: "refund", version: "1", input: {} };
  return {
    client,
    threads,
    health: () => createMonitorClient({ endpoint, token: monitorKey! }).health(),
    tick(ms: number) { clock += ms; },
    send: (name: string, subject = name, parentId?: string) => client.send({ subject, resource: "order", message: name, parentId }, { idempotencyKey: name }),
    propose: (name: string) => client.propose({ subject: name, resource: "order", action, expiresAt: clock + 20 * DAY }, { idempotencyKey: name }),
    /** Adds runs that last changed `ago`, the first ones first. */
    fill(name: string, count: number, ago: number, status: "completed" | "review" = "completed") {
      const add = db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,NULL,?)"), at = clock - ago;
      db.exec("BEGIN");
      for (let index = 0; index < count; index++) {
        const id = `${name}-${index}`, common = { id, subject: name, resource: "order", status, createdAt: at, updatedAt: at };
        const run: Run = status === "review" ? { ...common, kind: "action", action, expiresAt: at + HOUR } : { ...common, kind: "message" };
        add.run(id, installation!, name, "order", id, "digest", status, at, JSON.stringify({ run } satisfies Entry));
      }
      db.exec("COMMIT");
    },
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

it("goes on in a conversation whose last message makes way for the next", async () => {
  const f = await fixture();
  const question = await f.send("question", "ann");
  f.tick(DAY);
  f.fill("later", RUNS_KEPT - 1, HOUR);
  const next = await f.send("next", "ann", question.id);
  expect(next.status).toBe("completed");
  expect(f.threads).toEqual(["thread-1", "thread-1"]);
  f.tick(DAY);
  expect(await refusal(f.send("again", "ann", question.id))).toMatchObject({ status: 404, code: "not_found" });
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

it("clears runs older than 30 days, and more than it keeps, a few with each new one", async () => {
  const f = await fixture();
  f.fill("ancient", 45, 31 * DAY);
  f.fill("old", RUNS_KEPT - 20, 2 * DAY);
  const left = [];
  for (let index = 0; index < 4; index++) {
    await f.send(`new-${index}`);
    left.push([f.kept("ancient"), f.kept("old") - RUNS_KEPT, f.kept() - RUNS_KEPT]);
  }
  expect(left).toEqual([[19, -20, 0], [0, -20, -18], [0, -20, -17], [0, -20, -16]]);
  f.fill("surplus", 35, 3 * DAY);
  await f.send("new-4");
  expect([f.kept("surplus"), f.kept("old") - RUNS_KEPT, f.kept() - RUNS_KEPT]).toEqual([15, -20, 0]);
});

it("takes no new run while 250 are open, until one of them ends", async () => {
  const f = await fixture();
  f.fill("open", RUNS_OPEN, 0, "review");
  expect(await refusal(f.send("new"))).toEqual({ status: 429, code: "capacity", retryAfter: 60 });
  f.tick(HOUR);
  expect(await f.send("new")).toMatchObject({ status: "completed" });
  expect(f.kept("open")).toBe(RUNS_OPEN);
});

it("warns when a day's runs near the limit, not when old ones fill it", async () => {
  const f = await fixture();
  f.fill("old", RUNS_KEPT - 1, 2 * DAY);
  await f.send("new");
  expect(await f.health()).toMatchObject({ total: RUNS_KEPT, lastDay: 1, alerts: ["backup_due"] });
  f.fill("today", 0.8 * RUNS_KEPT - 2, HOUR);
  expect((await f.health()).alerts).not.toContain("capacity");
  await f.send("last");
  expect(await f.health()).toMatchObject({ lastDay: 0.8 * RUNS_KEPT, alerts: ["backup_due", "capacity"] });
});
