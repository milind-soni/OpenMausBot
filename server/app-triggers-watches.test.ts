import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { brokerClient, BrokerError, type AppTriggerBroker } from "./app-trigger-broker.ts";
import { createAppTriggerHost } from "./app-trigger-host.ts";
import { AppTriggerManager, type AppEventWatch, type AppEventWatches, type AppTriggerManagerOptions } from "./app-triggers.ts";
import { RoutineManager } from "./routines.ts";
import { startBrokerFake, type BrokerFake } from "./testing/broker-fake.ts";

const EVENT = "GMAIL_NEW_GMAIL_MESSAGE";
const HOUR = 60 * 60_000;
let dir = "";
let broker: BrokerFake;
let owner: { id: string; token: string; userId: string };
let gmail = "";
let client: AppTriggerBroker;
let routines: RoutineManager;
let connected: Record<string, { connected: boolean; accounts: Array<{ id: string; status: string }> }>;
let now = 0;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "omb-app-watches-"));
  broker = await startBrokerFake();
  owner = await broker.install();
  gmail = broker.account(owner.userId);
  connected = { gmail: { connected: true, accounts: [{ id: gmail, status: "ACTIVE" }] } };
  const real = brokerClient(() => ({ url: broker.url, token: owner.token }));
  client = { ...real, create: vi.fn(real.create), follow: vi.fn(real.follow), setEnabled: vi.fn(real.setEnabled) };
  routines = new RoutineManager({ file: join(dir, "routines.json"), botState: () => "busy", createTask: () => ({ threadId: "thread-run" }), startTurn: async () => {} });
  now = Date.now();
});

afterEach(async () => {
  routines.close();
  await broker.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const watch = (conversations: string[] | null, more: Partial<AppEventWatch> = {}): AppEventWatch =>
  ({ botId: "sales", app: "gmail", event: EVENT, accountId: gmail, config: {}, conversations, ...more });

function watching(...wanted: AppEventWatch[]) {
  /** The trigger at the service that a bot's watch uses, as saved; null: it has none now. */
  const bound = { get: (botId: string): string | null => {
    const one = wanted.find((each) => each.botId === botId), file = join(dir, "app-triggers.json");
    return one && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).watched?.triggers[JSON.stringify([one.event, one.accountId, one.config])] ?? null : null;
  } };
  const received: Array<{ botId: string; id: string; subject: unknown }> = [];
  const lost: string[] = [];
  const watches: AppEventWatches = {
    wanted: () => wanted,
    receive: (item, event) => { received.push({ botId: item.botId, id: event.id, subject: event.data.subject }); },
    lost: (accountId) => { lost.push(accountId); },
  };
  return { watches, wanted, bound, received, lost, subjects: (botId = "sales") => received.filter((row) => row.botId === botId).map((row) => row.subject) };
}

function manager(watches: AppEventWatches, overrides: Partial<AppTriggerManagerOptions> = {}) {
  return new AppTriggerManager({
    file: join(dir, "app-triggers.json"), broker: client, watches, now: () => now,
    service: () => ({ available: true }), connectedApps: async () => connected, botState: () => "ready",
    runs: {
      enqueue: (input) => routines.enqueueWebhook(input),
      merge: (triggerId, eventId, sameConversation, merge, resultsThreadId) => routines.mergeIntoQueuedRun(triggerId, eventId, sameConversation, merge, resultsThreadId),
      receipt: (triggerId, eventId) => routines.webhookRunReceipt(triggerId, eventId),
      pending: (triggerId) => routines.activeWebhookRunCount(triggerId),
      cancelQueued: (triggerId, message) => routines.cancelQueuedWebhook(triggerId, message),
    },
    log: () => {},
    ...overrides,
  });
}

const automation = (triggers: AppTriggerManager, enabled = true) =>
  triggers.create({ botId: "helper", name: "Every email", prompt: "Summarize it.", app: "gmail", event: EVENT, enabled });
const drain = async (triggers: AppTriggerManager) => { while (await triggers.pollOnce(undefined, 0) > 0) { /* until the queue is empty */ } };
const mail = (triggerId: string, subject: string, thread: string) => broker.deliver(triggerId, { subject, thread_id: thread });
const instances = () => [...broker.harness.composio.instances.values()];
const follows = () => vi.mocked(client.follow).mock.calls;
const outcomes = (triggers: AppTriggerManager, id: string) => triggers.attempts().filter((attempt) => attempt.triggerId === id).map((attempt) => attempt.outcome);

it("keeps a trigger only a watch uses, and leaves it alone while nothing changes", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  await triggers.reconcile();
  expect(instances()).toHaveLength(1);
  const id = bots.bound.get("sales")!;
  expect(id).toBe(instances()[0]!.id);
  expect(client.create).toHaveBeenCalledOnce();
  expect(client.follow).not.toHaveBeenCalled();
  expect(client.setEnabled).not.toHaveBeenCalled();
  await mail(id, "Followed", "t1");
  await mail(id, "Other", "t2");
  await drain(triggers);
  expect(bots.subjects()).toEqual(["Followed"]);
});

it("follows a conversation added later, and tells the service once", async () => {
  const bots = watching(watch(["t1"]), watch(["t3"], { botId: "support" }));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  const id = bots.bound.get("sales")!;
  bots.wanted[0] = watch(["t1", "t2"]);
  await triggers.reconcile();
  await triggers.reconcile();
  expect(follows()).toEqual([[id, ["t1", "t2", "t3"]]]);
  await mail(id, "Second", "t2");
  await mail(id, "Third", "t3");
  await drain(triggers);
  expect(bots.subjects()).toEqual(["Second"]);
  expect(bots.subjects("support")).toEqual(["Third"]);
});

it("says that the service tells of what a watch wants only once it does", async () => {
  const bots = watching(watch(["t1"])), heard: Array<string[] | null> = [];
  bots.watches.listens = (one) => { heard.push(one.conversations); };
  const triggers = manager(bots.watches);
  vi.mocked(client.create).mockRejectedValueOnce(new BrokerError("down", 503));
  await triggers.reconcile();
  expect(heard).toEqual([]);
  await triggers.reconcile();
  expect(heard).toEqual([["t1"]]);
  // Wanted while the service is still asked for less.
  const { follow } = client;
  bots.wanted[0] = watch(["t1", "t2"]);
  client.follow = async (...args) => { bots.wanted[0] = watch(["t1", "t2", "t3"]); return follow(...args); };
  await triggers.reconcile();
  expect(heard).toHaveLength(1);
  client.follow = follow;
  await triggers.reconcile();
  expect(heard[1]).toEqual(["t1", "t2", "t3"]);
});

it("does not say so of a trigger that could not be switched on", async () => {
  const bots = watching(watch(["t1"])), listens = vi.fn();
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  bots.watches.listens = listens;
  broker.harness.composio.instances.get(bots.bound.get("sales")!)!.disabled_at = new Date().toISOString();
  vi.mocked(client.setEnabled).mockRejectedValueOnce(new BrokerError("down", 503));
  await triggers.reconcile();
  expect(client.setEnabled).toHaveBeenCalledOnce();
  expect(listens).not.toHaveBeenCalled();
  await triggers.reconcile();
  expect(listens).toHaveBeenCalledOnce();
});

it("polls while only a watch exists", async () => {
  const bots = watching(watch(null));
  const triggers = manager(bots.watches);
  triggers.start();
  try {
    await expect.poll(() => bots.bound.get("sales"), { timeout: 10_000 }).toBeTruthy();
    await mail(bots.bound.get("sales")!, "Hello", "t1");
    await expect.poll(() => bots.subjects(), { timeout: 10_000 }).toEqual(["Hello"]);
  } finally {
    await triggers.stop();
  }
});

it("delivers what waited while the server was off, even before the service can be compared", async () => {
  const bots = watching(watch(["t1"]));
  await manager(bots.watches).reconcile();
  await mail(bots.bound.get("sales")!, "While off", "t1");
  await drain(manager(bots.watches));
  expect(bots.subjects()).toEqual(["While off"]);
});

it("reconciles soon when the watches change", async () => {
  const bots = watching(watch(null));
  const triggers = manager(bots.watches);
  triggers.start();
  try {
    await expect.poll(() => bots.bound.get("sales"), { timeout: 10_000 }).toBeTruthy();
    bots.wanted.push(watch(["t1"], { botId: "support", config: { query: "is:unread" } }));
    triggers.watchesChanged();
    await expect.poll(() => bots.bound.get("support"), { timeout: 10_000 }).toBeTruthy();
    bots.wanted.length = 0;
    triggers.watchesChanged();
    await expect.poll(() => instances().length, { timeout: 10_000 }).toBe(0);
  } finally {
    await triggers.stop();
  }
});

it("an automation on the same trigger gets every email", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const paused = await automation(triggers, false);
  await triggers.reconcile();
  const id = bots.bound.get("sales")!;
  expect(id).toBe(paused.remote.triggerId);
  await mail(id, "Before", "t2");
  await triggers.update(paused.id, { enabled: true });
  expect(follows().at(-1)).toEqual([id, null]);
  await triggers.reconcile();
  expect(follows().at(-1)).toEqual([id, null]);
  await mail(id, "Other", "t2");
  await mail(id, "Followed", "t1");
  await drain(triggers);
  expect(triggers.get(paused.id)?.received).toBe(2);
  expect(bots.subjects()).toEqual(["Followed"]);
});

it("does not count a resumed automation as active until its trigger takes everything", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const paused = await automation(triggers, false);
  await triggers.reconcile();
  vi.mocked(client.follow).mockRejectedValueOnce(new BrokerError("busy", 502)).mockRejectedValueOnce(new BrokerError("busy", 502));
  expect((await triggers.update(paused.id, { enabled: true }))?.remote.state).toBe("pending");
  await triggers.reconcile();
  expect(triggers.get(paused.id)?.remote.state).toBe("pending");
  await triggers.reconcile();
  expect(triggers.get(paused.id)?.remote.state).toBe("active");
  await mail(paused.remote.triggerId!, "Other", "t2");
  await drain(triggers);
  expect(triggers.get(paused.id)?.received).toBe(1);
});

it("widens after a restart, when it is unknown what the service was last told", async () => {
  const bots = watching(watch(["t1"]));
  const first = manager(bots.watches);
  const paused = await automation(first, false);
  await first.reconcile();
  bots.wanted.length = 0;
  await first.reconcile();
  const second = manager(bots.watches);
  await second.update(paused.id, { enabled: true });
  await mail(paused.remote.triggerId!, "Other", "t2");
  await drain(second);
  expect(second.get(paused.id)?.received).toBe(1);
});

it("removing the automation narrows the trigger back to the followed conversations", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const saved = await automation(triggers);
  await triggers.reconcile();
  const id = bots.bound.get("sales")!;
  expect(follows()).toEqual([]);
  await triggers.remove(saved.id);
  await triggers.reconcile();
  expect(follows()).toEqual([[id, ["t1"]]]);
  expect(instances()).toMatchObject([{ id, disabled_at: null }]);
  await mail(id, "Other", "t2");
  expect(broker.harness.d1.rows("SELECT * FROM events")).toEqual([]);
});

it("pausing the automation narrows the trigger, which stays on for the watch", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const saved = await automation(triggers);
  await triggers.reconcile();
  await triggers.update(saved.id, { enabled: false });
  await triggers.reconcile();
  expect(follows()).toEqual([[saved.remote.triggerId, ["t1"]]]);
  expect(instances()).toMatchObject([{ disabled_at: null }]);
  expect(triggers.get(saved.id)?.enabled).toBe(false);
});

it("removing the watch leaves the automation's trigger on", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const saved = await automation(triggers);
  await triggers.reconcile();
  bots.wanted.length = 0;
  await triggers.reconcile();
  expect(instances()).toMatchObject([{ id: saved.remote.triggerId, disabled_at: null }]);
  await mail(saved.remote.triggerId!, "Any", "t2");
  await drain(triggers);
  expect(triggers.get(saved.id)?.received).toBe(1);
  expect(bots.received).toEqual([]);
});

it("removes the trigger when the last watch goes", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  bots.wanted.length = 0;
  await triggers.reconcile();
  expect(instances()).toEqual([]);
});

it("a watch of the whole account opens the trigger another one follows", async () => {
  const bots = watching(watch(["t1"]), watch(null, { botId: "inbox" }));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  await mail(bots.bound.get("inbox")!, "Other", "t2");
  await drain(triggers);
  expect(bots.subjects("inbox")).toEqual(["Other"]);
  expect(bots.subjects()).toEqual([]);
});

it.each([400, 501])("an unsupported service (%i) creates no trigger for a follow-only watch", async (status) => {
  const real = vi.mocked(client.create).getMockImplementation()!;
  vi.mocked(client.create).mockImplementation(async (input) => {
    if (input.conversations) throw new BrokerError("not here", status);
    return real(input);
  });
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const saved = await triggers.create({ botId: "helper", name: "Orders", prompt: "Reply.", app: "gmail", event: EVENT, filter: { subject: "order" } });
  await triggers.reconcile();
  await triggers.reconcile();
  expect(bots.bound.get("sales")).toBeNull();
  expect(instances().map((instance) => instance.id)).toEqual([saved.remote.triggerId]);
  expect(triggers.get(saved.id)?.remote.state).toBe("active");
  const asked = () => vi.mocked(client.create).mock.calls.filter(([input]) => input.conversations).length;
  expect(asked()).toBe(1);
  now += 7 * HOUR;
  await triggers.reconcile();
  expect(asked()).toBe(2);
  bots.wanted.push(watch(null, { botId: "inbox" }));
  await triggers.reconcile();
  expect(bots.bound.get("inbox")).toBeTruthy();
});

it("lets a trigger go when the service turns out not to follow conversations", async () => {
  const bots = watching(watch(["t1"]), watch(null, { botId: "inbox" }));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  vi.mocked(client.follow).mockResolvedValue("unsupported");
  vi.mocked(client.create).mockRejectedValue(new BrokerError("unrecognized key", 400));
  bots.wanted.pop();
  await triggers.reconcile();
  expect(bots.bound.get("sales")).toBeNull();
  expect(instances()).toEqual([]);
});

it("makes a trigger again when follow finds it gone", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  const first = bots.bound.get("sales")!;
  const follow = vi.mocked(client.follow).getMockImplementation()!;
  vi.mocked(client.follow).mockImplementationOnce(async (id, conversations) => {
    await client.remove(id);
    return follow(id, conversations);
  });
  bots.wanted[0] = watch(["t2"]);
  await triggers.reconcile();
  const second = bots.bound.get("sales")!;
  expect(second).toBeTruthy();
  expect(second).not.toBe(first);
  await mail(second, "Followed", "t2");
  await drain(triggers);
  expect(bots.subjects()).toEqual(["Followed"]);
});

it("replaces the list when the one at the service has no room left", async () => {
  const bots = watching(watch(Array.from({ length: 150 }, (_, index) => `old-${index}`)));
  await manager(bots.watches).reconcile();
  rmSync(join(dir, "app-triggers.json"));
  bots.wanted[0] = watch(Array.from({ length: 150 }, (_, index) => `new-${index}`));
  await manager(bots.watches).reconcile();
  expect(bots.bound.get("sales")).toBe(instances()[0]!.id);
  expect(broker.harness.d1.rows("SELECT * FROM followed_conversations")).toHaveLength(150);
});

it("tries again within a minute after the service failed, and leaves automations alone", async () => {
  const bots = watching(watch(["t1"], { config: { query: "is:unread" } }));
  const waits: number[] = [];
  const triggers = manager(bots.watches, { sleep: async (ms) => { waits.push(ms); now += ms; await new Promise((resolve) => setImmediate(resolve)); } });
  const real = vi.mocked(client.create).getMockImplementation()!;
  vi.mocked(client.create).mockRejectedValueOnce(new BrokerError("busy", 502));
  const started = now;
  triggers.start();
  try {
    await expect.poll(() => bots.bound.get("sales"), { timeout: 10_000 }).toBeTruthy();
    expect(now - started).toBeLessThanOrEqual(90_000);
  } finally {
    vi.mocked(client.create).mockImplementation(real);
    await triggers.stop();
  }
});

it("a bot without Access to the account is not watching", async () => {
  const bots = watching(watch(["t1"]));
  let allowed: string[] | undefined;
  const triggers = manager(bots.watches, { accountLimit: () => allowed });
  await triggers.reconcile();
  const id = bots.bound.get("sales")!;
  await mail(id, "Too late", "t1");
  allowed = [];
  await drain(triggers);
  expect(bots.received).toEqual([]);
  await triggers.reconcile();
  expect(instances()).toEqual([]);
});

it("a deleted bot is not watching", async () => {
  const bots = watching(watch(["t1"]));
  let state: "ready" | "missing" = "ready";
  const triggers = manager(bots.watches, { botState: () => state });
  await triggers.reconcile();
  state = "missing";
  await triggers.reconcile();
  expect(instances()).toEqual([]);
});

it("an expired account calls lost once", async () => {
  const bots = watching(watch(["t1"]), watch(null, { botId: "inbox" }));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  await broker.expire(gmail);
  connected.gmail!.accounts[0]!.status = "EXPIRED";
  await drain(triggers);
  await triggers.reconcile();
  await manager(bots.watches).reconcile();
  expect(bots.lost).toEqual([gmail]);
  expect(instances()).toHaveLength(1);
  connected.gmail!.accounts[0]!.status = "ACTIVE";
  await triggers.reconcile();
  connected.gmail!.accounts[0]!.status = "EXPIRED";
  await triggers.reconcile();
  await triggers.reconcile();
  expect(bots.lost).toEqual([gmail, gmail]);
});

it("a trigger switched off at the app's side calls lost for its account", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  triggers.receive([
    { seq: 1, id: "off-1", kind: "trigger_disabled", triggerId: "someone-else", receivedAt: now, event: {} },
    { seq: 2, id: "off-2", kind: "trigger_disabled", triggerId: bots.bound.get("sales")!, receivedAt: now, event: {} },
  ], 2);
  expect(bots.lost).toEqual([gmail]);
});

it("an event already handled is not lost or repeated when the server stops between handling and saving", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const saved = await automation(triggers);
  await triggers.reconcile();
  const file = join(dir, "app-triggers.json");
  copyFileSync(file, join(dir, "before.json"));
  await mail(saved.remote.triggerId!, "Once", "t1");
  await triggers.pollOnce(undefined, 0);
  copyFileSync(join(dir, "before.json"), file);
  const restarted = manager(bots.watches);
  await drain(restarted);
  expect(routines.listRuns()).toHaveLength(1);
  expect(outcomes(restarted, saved.id)).toEqual(["duplicate"]);
  expect(new Set(bots.received.map((event) => event.id)).size).toBe(1);
});

it("offers an event again to a watch that failed, without running the automation twice", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const saved = await automation(triggers);
  await triggers.reconcile();
  const receive = vi.spyOn(bots.watches, "receive").mockImplementationOnce(() => { throw new Error("disk full"); });
  await mail(saved.remote.triggerId!, "Once", "t1");
  await expect(triggers.pollOnce(undefined, 0)).rejects.toThrow("disk full");
  expect(outcomes(triggers, saved.id)).toEqual(["started"]);
  await drain(triggers);
  expect(receive).toHaveBeenCalledTimes(2);
  expect(bots.subjects()).toEqual(["Once"]);
  expect(outcomes(triggers, saved.id)).toEqual(["started"]);
});

it("gives up on an event a watch can never take, and the next one still arrives", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const saved = await automation(triggers);
  await triggers.reconcile();
  const receive = bots.watches.receive;
  bots.watches.receive = (item, event) => { if (event.data.subject === "Bad") throw new Error("unreadable"); receive(item, event); };
  await mail(saved.remote.triggerId!, "Bad", "t1");
  await mail(saved.remote.triggerId!, "Good", "t1");
  for (let tries = 1; tries < 5; tries += 1) await expect(triggers.pollOnce(undefined, 0)).rejects.toThrow("unreadable");
  await drain(triggers);
  expect(bots.subjects()).toEqual(["Good"]);
  expect(outcomes(triggers, saved.id)).toEqual(["started", "joined"]);
});

it("gives a watch its event once while an automation's run cannot be saved", async () => {
  const bots = watching(watch(["t1"]));
  let broken = true;
  const enqueue: AppTriggerManagerOptions["runs"]["enqueue"] = (input) => { if (broken) throw new Error("disk full"); return routines.enqueueWebhook(input); };
  const triggers = manager(bots.watches, { runs: {
    enqueue, merge: () => null, receipt: (triggerId, eventId) => routines.webhookRunReceipt(triggerId, eventId), pending: () => 0, cancelQueued: () => {},
  } });
  const saved = await automation(triggers);
  await triggers.reconcile();
  await mail(saved.remote.triggerId!, "Once", "t1");
  await expect(triggers.pollOnce(undefined, 0)).rejects.toThrow("disk full");
  broken = false;
  await drain(triggers);
  expect(bots.subjects()).toEqual(["Once"]);
  expect(routines.listRuns()).toHaveLength(1);
});

it("keeps an automation's test event from the watches", async () => {
  const bots = watching(watch(null));
  const triggers = manager(bots.watches);
  const saved = await automation(triggers);
  await triggers.reconcile();
  expect(await triggers.runNow(saved.id)).toMatchObject({ via: "service" });
  await drain(triggers);
  expect(triggers.get(saved.id)?.received).toBe(1);
  expect(bots.received).toEqual([]);
});

it("touches nothing at the service while the saved automations cannot be read", async () => {
  await automation(manager(watching().watches));
  writeFileSync(join(dir, "app-triggers.json"), "{broken");
  vi.spyOn(console, "error").mockImplementation(() => {});
  const bots = watching(watch(["t1"]));
  const sleeping = vi.fn(async (_ms: number, signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })));
  const triggers = manager(bots.watches, { sleep: sleeping });
  triggers.start();
  await expect.poll(() => sleeping.mock.calls.length, { timeout: 10_000 }).toBe(1);
  await triggers.stop();
  expect(instances()).toHaveLength(1);
});

it("a watch that cannot be told leaves the automations in step", async () => {
  const bots = watching(watch(["t1"], { accountId: "gone" }));
  connected = { gmail: { connected: true, accounts: [{ id: gmail, status: "ACTIVE" }, { id: "gone", status: "EXPIRED" }] } };
  bots.watches.lost = () => { throw new Error("disk full"); };
  const triggers = manager(bots.watches);
  const saved = await automation(triggers);
  broker.harness.composio.instances.clear();
  await triggers.reconcile();
  expect(instances().map((instance) => instance.id)).toContain(triggers.get(saved.id)?.remote.triggerId);
  expect(triggers.get(saved.id)?.remote.state).toBe("active");
});

it("the host hands its watches to the manager", async () => {
  const bots = watching(watch(null));
  const host = createAppTriggerHost({
    file: join(dir, "app-triggers.json"), broker: client, watches: bots.watches, store: { bot: () => ({ id: "sales", name: "Sales", color: "#000" }) } as never,
    connectionMode: () => "managed", access: () => ({ url: broker.url, token: owner.token }), connectedApps: async () => connected,
    routines: () => routines, webhooks: { list: () => [] } as never, webhookBase: () => "", botState: () => "ready", timeZone: () => "UTC",
    visibleBot: () => true, emit: () => {}, audit: () => {},
  });
  host.start();
  try {
    await expect.poll(() => bots.bound.get("sales"), { timeout: 10_000 }).toBeTruthy();
    bots.wanted.length = 0;
    host.watchesChanged();
    await expect.poll(() => instances().length, { timeout: 10_000 }).toBe(0);
  } finally {
    await host.stop();
  }
});

it("lets nothing go at the service while it cannot be told what is wanted, as when the bots cannot be read", async () => {
  await manager(watching(watch(["t1"])).watches).reconcile();
  const made = instances().map(({ id, disabled_at }) => ({ id, disabled_at }));
  expect(made).toMatchObject([{ disabled_at: null }]);
  let known = false;
  const bots = watching(), calls = vi.fn();
  // The bots are missing here, so none of their watches is wanted.
  const triggers = manager({ ...bots.watches, known: () => known }, { botState: () => "missing", broker: { ...client, remove: async (id) => { calls(id); await client.remove(id); } } });
  await triggers.reconcile();
  await triggers.reconcile();
  expect(instances()).toMatchObject(made);
  expect([calls.mock.calls, JSON.parse(readFileSync(join(dir, "app-triggers.json"), "utf8")).watched]).toEqual([[], { triggers: expect.objectContaining({}), lost: [] }]);
  expect(Object.values(JSON.parse(readFileSync(join(dir, "app-triggers.json"), "utf8")).watched.triggers)).toEqual([made[0]!.id]);
  known = true;
  await triggers.reconcile();
  expect(instances()).toEqual([]);
});

it("makes a trigger the service lost again", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  const first = bots.bound.get("sales")!;
  await client.remove(first);
  await triggers.reconcile();
  const second = bots.bound.get("sales")!;
  expect(second).not.toBe(first);
  await mail(second, "Followed", "t1");
  await drain(triggers);
  expect(bots.subjects()).toEqual(["Followed"]);
});

it("forgets a trigger only once the service removed it", async () => {
  const bots = watching(watch(["t1"]));
  let refuse = true;
  const triggers = manager(bots.watches, { broker: { ...client, remove: async (id) => { if (refuse) throw new BrokerError("busy", 502); await client.remove(id); } } });
  const kept = () => Object.values(JSON.parse(readFileSync(join(dir, "app-triggers.json"), "utf8")).watched.triggers);
  await triggers.reconcile();
  bots.wanted.length = 0;
  await triggers.reconcile();
  expect(kept()).toEqual([instances()[0]!.id]);
  refuse = false;
  await triggers.reconcile();
  expect(kept()).toEqual([]);
});

it("a paused automation copied to the service late does not switch off a watch's trigger", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  vi.mocked(client.create).mockRejectedValueOnce(new BrokerError("busy", 502));
  const paused = await automation(triggers, false);
  vi.mocked(client.create).mockRejectedValueOnce(new BrokerError("busy", 502));
  await triggers.reconcile();
  expect(triggers.get(paused.id)?.remote.state).toBe("pending");
  await triggers.reconcile();
  expect(triggers.get(paused.id)?.remote.triggerId).toBe(bots.bound.get("sales"));
  expect(instances()).toMatchObject([{ disabled_at: null }]);
  await mail(bots.bound.get("sales")!, "Other", "t2");
  expect(broker.harness.d1.rows("SELECT * FROM events")).toEqual([]);
});

it("replaces an old list it no longer remembers", async () => {
  const bots = watching(watch(["old"]));
  await manager(bots.watches).reconcile();
  rmSync(join(dir, "app-triggers.json"));
  bots.wanted[0] = watch(["new"]);
  await manager(bots.watches).reconcile();
  expect(broker.harness.d1.rows("SELECT * FROM followed_conversations")).toHaveLength(1);
});

it("widens for a resumed automation when a narrowing's answer never came", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const saved = await automation(triggers);
  await triggers.reconcile();
  const follow = vi.mocked(client.follow).getMockImplementation()!;
  vi.mocked(client.follow).mockImplementationOnce(async (id, conversations) => {
    await follow(id, conversations);
    throw new BrokerError("timed out", 0);
  });
  await triggers.update(saved.id, { enabled: false });
  await triggers.reconcile();
  await triggers.update(saved.id, { enabled: true });
  await mail(saved.remote.triggerId!, "Other", "t2");
  await drain(triggers);
  expect(triggers.get(saved.id)?.received).toBe(1);
});

it("widens for a resumed automation when a follow-only create's answer never came", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const paused = await automation(triggers, false);
  const create = vi.mocked(client.create).getMockImplementation()!;
  vi.mocked(client.create).mockImplementationOnce(async (input) => {
    await create(input);
    throw new BrokerError("timed out", 0);
  });
  await triggers.reconcile();
  await triggers.update(paused.id, { enabled: true });
  await mail(paused.remote.triggerId!, "Other", "t2");
  await drain(triggers);
  expect(triggers.get(paused.id)?.received).toBe(1);
});

it("narrows again when a deleted automation's create had opened the trigger unanswered", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  const create = vi.mocked(client.create).getMockImplementation()!;
  vi.mocked(client.create).mockImplementationOnce(async (input) => {
    await create(input);
    throw new BrokerError("timed out", 0);
  });
  const saved = await automation(triggers);
  expect(saved.remote.state).toBe("pending");
  await triggers.remove(saved.id);
  await triggers.reconcile();
  await mail(bots.bound.get("sales")!, "Other", "t2");
  expect(broker.harness.d1.rows("SELECT * FROM events")).toEqual([]);
});

it("keeps a working watch's trigger through a passing 503", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  const id = bots.bound.get("sales")!;
  bots.wanted[0] = watch(["t1", "t2"]);
  vi.mocked(client.follow).mockRejectedValueOnce(new BrokerError("service unavailable", 503));
  await triggers.reconcile();
  expect(instances()).toMatchObject([{ id, disabled_at: null }]);
  await triggers.reconcile();
  expect(bots.bound.get("sales")).toBe(id);
  await mail(id, "Second", "t2");
  await drain(triggers);
  expect(bots.subjects()).toEqual(["Second"]);
});

it("asks again soon when making a trigger met a passing 503", async () => {
  const bots = watching(watch(["t1"]));
  vi.mocked(client.create).mockRejectedValueOnce(new BrokerError("service unavailable", 503));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  expect(bots.bound.get("sales")).toBeNull();
  await triggers.reconcile();
  expect(bots.bound.get("sales")).toBeTruthy();
});

it("an answer without the account calls nothing and keeps the trigger", async () => {
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  await triggers.reconcile();
  const id = bots.bound.get("sales")!;
  connected = { gmail: { connected: true, accounts: [] } };
  await triggers.reconcile();
  connected = {};
  await triggers.reconcile();
  expect(bots.lost).toEqual([]);
  expect(instances()).toMatchObject([{ id, disabled_at: null }]);
  await mail(id, "Still here", "t1");
  await drain(triggers);
  expect(bots.subjects()).toEqual(["Still here"]);
});

it("removes a trigger whose watch went away while it was being made", async () => {
  const bots = watching(watch(null));
  const create = vi.mocked(client.create).getMockImplementation()!;
  vi.mocked(client.create).mockImplementationOnce(async (input) => {
    const made = await create(input);
    bots.wanted.length = 0;
    return made;
  });
  let removedAt = 0;
  const triggers = manager(bots.watches, {
    broker: { ...client, remove: async (id) => { removedAt = now; await client.remove(id); } },
    sleep: async (ms) => { now += ms; await new Promise((resolve) => setImmediate(resolve)); },
  });
  const started = now;
  triggers.start();
  try {
    await expect.poll(() => removedAt, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(removedAt - started).toBeLessThanOrEqual(90_000);
    await expect.poll(() => instances(), { timeout: 10_000 }).toEqual([]);
  } finally {
    await triggers.stop();
  }
});

it("does not log mail that comes only for a watch against an automation that is off", async () => {
  const bots = watching(watch(null));
  let allowed: string[] | undefined;
  const triggers = manager(bots.watches, { accountLimit: (botId) => (botId === "helper" ? allowed : undefined) });
  const saved = await automation(triggers);
  await triggers.reconcile();
  const id = saved.remote.triggerId!;
  await triggers.update(saved.id, { enabled: false });
  await mail(id, "While paused", "t1");
  await drain(triggers);
  await triggers.update(saved.id, { enabled: true });
  allowed = [];
  await mail(id, "Without Access", "t1");
  await drain(triggers);
  expect(outcomes(triggers, saved.id)).toEqual([]);
  expect(bots.subjects()).toEqual(["While paused", "Without Access"]);
  bots.wanted.length = 0;
  await mail(id, "No watch", "t1");
  await drain(triggers);
  expect(outcomes(triggers, saved.id)).toEqual(["rejected"]);
});

it("asks a service that refused again when the watches change or the account works again, not on every pass", async () => {
  vi.mocked(client.create).mockRejectedValue(new BrokerError("unrecognized key", 400));
  const bots = watching(watch(["t1"]));
  const triggers = manager(bots.watches);
  const asked = () => vi.mocked(client.create).mock.calls.length;
  await triggers.reconcile();
  await triggers.reconcile();
  expect(asked()).toBe(1);
  triggers.watchesChanged();
  await triggers.reconcile();
  await triggers.reconcile();
  expect(asked()).toBe(2);
  connected.gmail!.accounts[0]!.status = "EXPIRED";
  await triggers.reconcile();
  connected.gmail!.accounts[0]!.status = "ACTIVE";
  await triggers.reconcile();
  await triggers.reconcile();
  expect(asked()).toBe(3);
});

it("an expiry that waited while the server was off is old news once the account works", async () => {
  const bots = watching(watch(["t1"]));
  await manager(bots.watches).reconcile();
  await broker.expire(gmail);
  now = Date.now() + HOUR;
  const restarted = manager(bots.watches);
  await restarted.reconcile();
  await drain(restarted);
  restarted.receive([{ seq: 1_000, id: "off-old", kind: "trigger_disabled", triggerId: bots.bound.get("sales")!, receivedAt: now - 1, event: {} }], 1_000);
  expect(bots.lost).toEqual([]);
});
