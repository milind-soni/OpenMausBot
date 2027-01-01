import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppTriggerRequestService } from "./app-trigger-requests.ts";
import { appEventCatalog } from "./app-event-catalog.ts";
import { eventCount } from "./app-events.ts";
import { brokerClient } from "./app-trigger-broker.ts";
import { AppTriggerManager, type AppTriggerManagerOptions } from "./app-triggers.ts";
import { eventRouter } from "./routine-events.ts";
import { createRoutineScripts, isolatedTools, withRoutineScripts } from "./host/routine-scripts.ts";
import { RoutineManager } from "./routines.ts";
import { startBrokerFake, type BrokerFake } from "./testing/broker-fake.ts";

let dir = "";
let broker: BrokerFake;
let owner: { id: string; token: string; userId: string };
let gmail = "";
let routines: RoutineManager;
let connected: Record<string, { connected: boolean; accounts: Array<{ id: string; alias?: string; status: string }> }>;
let failNextEnqueue: "before-save" | "after-save" | null = null;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "omb-app-triggers-"));
  broker = await startBrokerFake();
  owner = await broker.install();
  gmail = broker.account(owner.userId, "gmail", "sales");
  connected = { gmail: { connected: true, accounts: [{ id: gmail, alias: "sales", status: "ACTIVE" }] } };
  // Busy, so runs stay queued: what a burst or a catch-up meets while the bot works on the first one.
  routines = new RoutineManager({ file: join(dir, "routines.json"), botState: () => "busy", createTask: () => ({ threadId: "thread-run" }), startTurn: async () => {} });
  failNextEnqueue = null;
});

afterEach(async () => {
  routines.close();
  await broker.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function manager(overrides: Partial<AppTriggerManagerOptions> = {}) {
  return new AppTriggerManager({
    file: join(dir, "app-triggers.json"),
    broker: brokerClient(() => ({ url: broker.url, token: owner.token })),
    service: () => ({ available: true }),
    connectedApps: async () => connected,
    botState: () => "ready",
    runs: {
      enqueue: (input) => {
        const failure = failNextEnqueue;
        failNextEnqueue = null;
        if (failure === "before-save") throw new Error("disk full");
        const run = routines.enqueueWebhook(input);
        if (failure === "after-save") throw new Error("crashed after the run was saved");
        return run;
      },
      merge: (triggerId, eventId, sameConversation, merge, resultsThreadId) => routines.mergeIntoQueuedRun(triggerId, eventId, sameConversation, merge, resultsThreadId),
      receipt: (triggerId, eventId) => routines.webhookRunReceipt(triggerId, eventId),
      pending: (triggerId) => routines.activeWebhookRunCount(triggerId),
      cancelQueued: (triggerId, message) => routines.cancelQueuedWebhook(triggerId, message),
    },
    log: () => {},
    ...overrides,
  });
}

const runsOf = (triggerId: string) => routines.listRuns().filter((run) => run.routineId === triggerId);
const drain = async (triggers: AppTriggerManager) => { while (await triggers.pollOnce(undefined, 0) > 0) { /* until the queue is empty */ } };

async function gmailTrigger(triggers: AppTriggerManager, filter = { from: "acme.com", subject: "order" }) {
  return triggers.create({ botId: "bot-1", name: "Order replies", prompt: "Draft a reply with the order status.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", filter });
}

describe("AppTriggerManager", () => {
  it("keeps a guided recipe off until its test event arrives, and lets that test run while paused", async () => {
    const triggers = manager();
    const saved = await triggers.create({
      botId: "bot-1", name: "Watch channel", prompt: "Answer mentions.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE",
      enabled: false, verificationPending: true,
    });
    await expect(triggers.update(saved.id, { enabled: true })).rejects.toThrow("Run Test in Automations");
    await triggers.runNow(saved.id);
    await drain(triggers);
    expect(triggers.get(saved.id)?.verificationPending).toBeUndefined();
    expect(runsOf(saved.id)).toHaveLength(1);
    await expect(triggers.update(saved.id, { enabled: true })).resolves.toMatchObject({ enabled: true });
  });

  it("polls for a paused recipe's service test event with no one draining the queue", async () => {
    const triggers = manager();
    const saved = await triggers.create({
      botId: "bot-1", name: "Watch channel", prompt: "Answer mentions.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE",
      enabled: false, verificationPending: true,
    });
    await triggers.reconcile();
    triggers.start();
    try {
      await expect(triggers.runNow(saved.id)).resolves.toMatchObject({ via: "service" });
      await expect.poll(() => triggers.get(saved.id)?.verificationPending, { timeout: 15_000 }).toBeUndefined();
    } finally {
      await triggers.stop();
    }
  });

  it("runs an app event in isolation and sends its report to the chosen available conversation", async () => {
    const options = { canChooseEventThread: (botId: string, id: string) => botId === "bot-1" && id === "orders" };
    const triggers = manager(options);
    const saved = await gmailTrigger(triggers);
    await expect(triggers.update(saved.id, { preferredThreadId: "missing" })).rejects.toThrow("available conversation");
    await triggers.update(saved.id, { preferredThreadId: "orders" });
    const restarted = manager(options);
    await restarted.runNow(saved.id);
    await drain(restarted);
    expect(runsOf(saved.id)[0]?.resultsThreadId).toBe("orders");
    restarted.rememberReport(saved.id, "bot-1", "orders");
    await restarted.update(saved.id, { preferredThreadId: null });
    const reloaded = manager(options);
    expect(reloaded.snapshot().triggers[0]).toMatchObject({ lastReportedThreadId: "orders" });
    expect(reloaded.snapshot().triggers[0]?.preferredThreadId).toBeUndefined();
    await reloaded.runNow(saved.id);
    await drain(reloaded);
    expect(runsOf(saved.id).every((run) => run.resultsThreadId === "orders")).toBe(true);
  });

  it("rejects a concurrent duplicate before one event can queue two runs", async () => {
    const client = brokerClient(() => ({ url: broker.url, token: owner.token }));
    const type = await client.triggerType("GMAIL_NEW_GMAIL_MESSAGE");
    vi.spyOn(client, "triggerType").mockResolvedValue(type);
    const triggers = manager({ broker: client });
    const results = await Promise.allSettled([gmailTrigger(triggers), gmailTrigger(triggers)]);
    const created = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    expect(created).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toMatchObject([{ reason: { status: 409 } }]);
    expect(triggers.list()).toHaveLength(1);
    expect(broker.harness.composio.instances.size).toBe(1);
    await broker.deliver(created[0]!.remote.triggerId!, { subject: "Order #7", sender: "person@acme.com" }, "msg_concurrent");
    await triggers.pollOnce(undefined, 0);
    expect(routines.listRuns()).toHaveLength(1);
  });

  it("refuses a bot replacement when a direct edit adds protected instructions during its network wait", async () => {
    const client = brokerClient(() => ({ url: broker.url, token: owner.token }));
    const triggers = manager({ broker: client });
    const saved = await gmailTrigger(triggers);
    const store = { messagesFor: () => [], appendMessage: vi.fn(() => ({ id: "message-1" })), patchMessage: vi.fn() };
    const service = new AppTriggerRequestService({ triggers, store, botName: () => "Fixture" });
    const type = await client.triggerType(saved.event);
    let entered!: () => void;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(client, "triggerType").mockImplementationOnce(async () => { entered(); await resume; return type; });
    const outcome = service.submit({ botId: saved.botId, threadId: "thread-a", operation: {
      action: "update", triggerId: saved.id, changes: { name: "Must not apply", instructions: "Bot replacement", filter: { from: "changed.example" } },
    } }).then(value => ({ value, error: null }), error => ({ value: null, error }));
    await blocked;
    const protectedPrompt = "Use token=fixture-private-value.";
    let before!: ReturnType<AppTriggerManager["list"]>;
    let remote!: Array<unknown>;
    try {
      await triggers.update(saved.id, { prompt: protectedPrompt });
      before = structuredClone(triggers.list());
      remote = structuredClone([...broker.harness.composio.instances.entries()]);
    } finally { release(); }
    expect((await outcome).error).toMatchObject({ status: 409 });
    expect(triggers.list()).toEqual(before);
    expect([...broker.harness.composio.instances.entries()]).toEqual(remote);
    expect(store.appendMessage).not.toHaveBeenCalled();
  });

  it("refuses a bot replacement queued behind a direct edit that stores protected instructions", async () => {
    const client = brokerClient(() => ({ url: broker.url, token: owner.token }));
    const triggers = manager({ broker: client });
    const saved = await gmailTrigger(triggers);
    const store = { messagesFor: () => [], appendMessage: vi.fn(() => ({ id: "message-1" })), patchMessage: vi.fn() };
    const service = new AppTriggerRequestService({ triggers, store, botName: () => "Fixture" });
    let entered!: () => void;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const setEnabled = client.setEnabled.bind(client);
    vi.spyOn(client, "setEnabled").mockImplementationOnce(async (...args) => { entered(); await resume; await setEnabled(...args); });
    const holding = triggers.update(saved.id, { name: "Holding update" });
    await blocked;
    const protectedPrompt = "Use token=fixture-private-value.";
    const manual = triggers.update(saved.id, { prompt: protectedPrompt });
    const outcome = service.submit({ botId: saved.botId, threadId: "thread-a", operation: {
      action: "update", triggerId: saved.id, changes: { name: "Must not apply", instructions: "Bot replacement" },
    } }).then(value => ({ value, error: null }), error => ({ value: null, error }));
    release();
    await holding;
    const expected = await manual;
    expect((await outcome).error).toMatchObject({ status: 409 });
    expect(triggers.get(saved.id)).toEqual(expected);
    expect(store.appendMessage).not.toHaveBeenCalled();
  });

  it("refuses replacing redacted app instructions before changing local or remote state", async () => {
    const triggers = manager();
    const prompt = "Review the queue.\n".repeat(180) + "Use token=fixture-secret-value.";
    const saved = await triggers.create({ botId: "bot-1", name: "Private instructions", prompt, app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" });
    const store = { messagesFor: () => [], appendMessage: vi.fn(() => ({ id: "message-1" })), patchMessage: vi.fn() };
    const service = new AppTriggerRequestService({ triggers, store, botName: () => "Fixture" });
    const submit = (changes: unknown) => service.submit({ botId: "bot-1", threadId: "thread-a", operation: { action: "update", triggerId: saved.id, changes } });
    const before = structuredClone(triggers.list());
    const remote = structuredClone([...broker.harness.composio.instances.entries()]);
    await expect(submit({ name: "Must not apply", instructions: "Only the visible text.", filter: { from: "changed.example" } }))
      .rejects.toMatchObject({ status: 409 });
    expect(triggers.list()).toEqual(before);
    expect([...broker.harness.composio.instances.entries()]).toEqual(remote);
    expect(store.appendMessage).not.toHaveBeenCalled();
    await submit({ name: "Safe rename" });
    expect(triggers.get(saved.id)).toMatchObject({ name: "Safe rename", prompt });
    const edited = prompt + " Changed by the person.";
    await triggers.update(saved.id, { prompt: edited });
    expect(triggers.get(saved.id)?.prompt).toBe(edited);
  });

  it("creates the service copy with a Gmail filter folded into Gmail's own search", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    expect(trigger).toMatchObject({ remote: { state: "active" }, accountId: gmail, accountLabel: "sales", delivery: "poll", eventName: "New Gmail message" });
    const instance = broker.harness.composio.instances.get(trigger.remote.triggerId!);
    expect(instance?.trigger_config).toEqual({ query: "from:acme.com subject:(order)" });
  });

  it("acks an event only after its run is saved: a failure before the save brings the same event back once", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    expect((await broker.deliver(trigger.remote.triggerId!, { subject: "Order #1042", sender: "j@acme.com" }, "msg_1")).status).toBe(200);
    failNextEnqueue = "before-save";
    await expect(triggers.pollOnce(undefined, 0)).rejects.toThrow("disk full");
    expect(runsOf(trigger.id)).toHaveLength(0);
    await triggers.pollOnce(undefined, 0);
    expect(runsOf(trigger.id)).toHaveLength(1);
    expect(runsOf(trigger.id)[0]).toMatchObject({ triggerSource: "webhook", eventSource: "app", deliveryId: "msg_1" });
    expect(broker.harness.d1.rows("SELECT * FROM events WHERE acked_at IS NULL")).toHaveLength(1);
    await triggers.pollOnce(undefined, 0);
    expect(broker.harness.d1.rows("SELECT * FROM events WHERE acked_at IS NULL")).toHaveLength(0);
  });

  it("dedupes a redelivered event: a crash after the run was saved starts no second run", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    await broker.deliver(trigger.remote.triggerId!, { subject: "Order #7" }, "msg_dup");
    failNextEnqueue = "after-save";
    await expect(triggers.pollOnce(undefined, 0)).rejects.toThrow("crashed");
    await triggers.pollOnce(undefined, 0);
    expect(runsOf(trigger.id)).toHaveLength(1);
    expect(eventCount(runsOf(trigger.id)[0]!.prompt)).toBe(1);
    expect(triggers.attempts().map((attempt) => attempt.outcome)).toEqual(["duplicate"]);
    expect(triggers.get(trigger.id)?.received).toBe(0);
  });

  it("turns a burst into at most three runs of up to twenty events, and skips past that", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    for (let index = 0; index < 50; index += 1) await broker.deliver(trigger.remote.triggerId!, { subject: `Order #${index}`, sender: "j@acme.com" });
    await drain(triggers);
    const runs = runsOf(trigger.id);
    expect(runs).toHaveLength(3);
    expect(runs.map((run) => eventCount(run.prompt)).sort((a, b) => a - b)).toEqual([10, 20, 20]);
    for (let index = 0; index < 30; index += 1) await broker.deliver(trigger.remote.triggerId!, { subject: `Late #${index}` });
    await drain(triggers);
    expect(runsOf(trigger.id)).toHaveLength(3);
    expect(runsOf(trigger.id).reduce((sum, run) => sum + eventCount(run.prompt), 0)).toBe(60);
    const after = triggers.get(trigger.id)!;
    expect(after.received).toBe(60);
    expect(after.skipped?.tooMany).toBe(20);
    expect(triggers.attempts().filter((attempt) => attempt.outcome === "skipped")).toHaveLength(20);
  });

  it("applies a plain filter to apps that cannot filter at the source", async () => {
    const slack = broker.account(owner.userId, "slack");
    connected.slack = { connected: true, accounts: [{ id: slack, status: "ACTIVE" }] };
    const triggers = manager();
    const trigger = await triggers.create({ botId: "bot-1", name: "Urgent", prompt: "Tell me.", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED", filter: { text: "urgent" } });
    await broker.deliver(trigger.remote.triggerId!, { text: "lunch?", user: "ada" });
    await broker.deliver(trigger.remote.triggerId!, { text: "URGENT: the site is down", user: "bo" });
    await drain(triggers);
    expect(runsOf(trigger.id)).toHaveLength(1);
    expect(runsOf(trigger.id)[0]!.prompt).toContain("the site is down");
    expect(triggers.get(trigger.id)).toMatchObject({ received: 1, filtered: 1 });
  });

  it("reconciles: a lost copy is made again, one nobody wants is removed, and on/off is matched", async () => {
    const triggers = manager();
    const kept = await gmailTrigger(triggers);
    const client = brokerClient(() => ({ url: broker.url, token: owner.token }));
    await client.remove(kept.remote.triggerId!);
    const stray = await client.create({ slug: "GMAIL_NEW_GMAIL_MESSAGE", connectedAccountId: gmail, config: { query: "stray" } });
    await triggers.reconcile();
    const healed = triggers.get(kept.id)!;
    expect(healed.remote).toMatchObject({ state: "active" });
    expect(broker.harness.composio.instances.has(healed.remote.triggerId!)).toBe(true);
    expect(broker.harness.composio.instances.has(stray.triggerId)).toBe(false);
    await client.setEnabled(healed.remote.triggerId!, false);
    await triggers.reconcile();
    expect((await client.inventory()).triggers.find((binding) => binding.triggerId === healed.remote.triggerId)?.enabled).toBe(true);
    await triggers.update(kept.id, { enabled: false });
    expect((await client.inventory()).triggers.find((binding) => binding.triggerId === healed.remote.triggerId)?.enabled).toBe(false);
  });

  it("pauses the automation of a deleted bot, so the app stops sending its events", async () => {
    let gone = false;
    const triggers = manager({ botState: () => (gone ? "missing" : "ready") });
    const trigger = await gmailTrigger(triggers);
    gone = true;
    await triggers.reconcile();
    expect(triggers.get(trigger.id)?.enabled).toBe(false);
    const client = brokerClient(() => ({ url: broker.url, token: owner.token }));
    expect((await client.inventory()).triggers.find((binding) => binding.triggerId === trigger.remote.triggerId)?.enabled).toBe(false);
  });

  it("says an event that needs setup on our side can't be used yet, and an unknown one can't be watched", async () => {
    const triggers = manager();
    const create = (event: string) => triggers.create({ botId: "bot-1", name: "New mail", prompt: "Summarize it.", app: "gmail", event });
    await expect(create("GMAIL_OWN_ENDPOINT")).rejects.toThrow("GMAIL_OWN_ENDPOINT can't be used yet: this event needs webhook setup on our side first. Pick another event this app offers.");
    await expect(create("GMAIL_NOT_A_THING")).rejects.toThrow("GMAIL_NOT_A_THING is not an event OpenMausBot can watch.");
    expect(triggers.list()).toEqual([]);
  });

  it("keeps an automation pending while the service is unreachable, and finishes it on its own", async () => {
    let reachable = false;
    const triggers = manager({ broker: brokerClient(() => ({ url: reachable ? broker.url : "http://127.0.0.1:9", token: owner.token })) });
    await expect(gmailTrigger(triggers)).rejects.toThrow(/could not be reached/);
    reachable = true;
    const trigger = await gmailTrigger(triggers);
    reachable = false;
    await triggers.update(trigger.id, { filter: { from: "globex.com" } }).catch(() => {});
    reachable = true;
    await triggers.reconcile();
    expect(triggers.get(trigger.id)?.remote.state).toBe("active");
  });

  it("shows an expired connection as Reconnect, and clears it once the account works again", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    await broker.expire(gmail);
    await drain(triggers);
    expect(triggers.get(trigger.id)?.problem?.kind).toBe("reconnect");
    connected.gmail!.accounts[0]!.status = "ACTIVE";
    await triggers.reconcile();
    expect(triggers.get(trigger.id)?.problem).toBeUndefined();
  });

  it("counts events the service skipped today for the daily limit", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    await triggers.reconcile();
    broker.setQueuedToday(owner.id, 500);
    await broker.deliver(trigger.remote.triggerId!, { subject: "Over the limit" });
    await broker.deliver(trigger.remote.triggerId!, { subject: "Also over" });
    await triggers.reconcile();
    expect(triggers.get(trigger.id)?.skipped).toMatchObject({ dailyLimit: 2 });
    expect(triggers.service()).toMatchObject({ plan: "desktop", eventsPerDay: 500, eventsToday: 500 });
  });

  it("deletes the service copy with the last automation that uses it, and Undo brings it back", async () => {
    const triggers = manager();
    const first = await gmailTrigger(triggers);
    const twin = await triggers.create({ botId: "bot-2", name: "Twin", prompt: "Log it.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", filter: { from: "acme.com", subject: "order" } });
    expect(twin.remote.triggerId).toBe(first.remote.triggerId);
    await triggers.remove(first.id);
    expect(broker.harness.composio.instances.has(twin.remote.triggerId!)).toBe(true);
    await triggers.remove(twin.id);
    expect(broker.harness.composio.instances.size).toBe(0);
    const restored = await triggers.restore(twin.id);
    expect(restored?.remote.state).toBe("active");
    expect(broker.harness.composio.instances.size).toBe(1);
  });
});

describe("appEventCatalog", () => {
  it("lists events only for connected apps the bot may use", async () => {
    const slack = broker.account(owner.userId, "slack");
    connected.slack = { connected: true, accounts: [{ id: slack, status: "ACTIVE" }] };
    const client = brokerClient(() => ({ url: broker.url, token: owner.token }));
    const everything = await appEventCatalog({ broker: client, connected, bot: {} });
    expect(everything.apps.map((app) => app.app)).toEqual(["gmail", "slack"]);
    expect(everything.apps[0]!.events.map((event) => event.event)).toEqual(["GMAIL_NEW_GMAIL_MESSAGE", "GMAIL_EMAIL_SENT", "GMAIL_POLL_WITH_ENDPOINT_FLAG"]);
    expect(everything.apps[0]!.events[0]).toMatchObject({ delivery: "poll", filterFields: ["sender", "subject"] });
    const gmailOnly = await appEventCatalog({ broker: client, connected, bot: { connectorTools: { gmail: { tools: "*" } } } });
    expect(gmailOnly.apps.map((app) => app.app)).toEqual(["gmail"]);
    const scoped = await appEventCatalog({ broker: client, connected, bot: { connectorScopes: { apps: { slack: "read" } } } });
    expect(scoped.apps.map((app) => app.app)).toEqual(["slack"]);
    expect((await appEventCatalog({ broker: client, connected, bot: { composio: false } })).apps).toEqual([]);
    expect(everything.notConnected.map((app) => app.app)).not.toContain("gmail");
  });
});

describe("createAppTriggerHost", () => {
  it("refuses a guest-driven Cloud turn and an app outside the bot's grants; otherwise applies with one receipt and Undo", async () => {
    const { createAppTriggerHost } = await import("./app-trigger-host.ts");
    const messages = new Map<string, Array<{ id: string; card?: any }>>();
    const bots: Record<string, any> = {
      scout: { id: "scout", name: "Scout", color: "#000" },
      narrow: { id: "narrow", name: "Narrow", color: "#000", connectorTools: { slack: { tools: "*" } } },
    };
    const host = createAppTriggerHost({
      file: join(dir, "host-app-triggers.json"),
      store: {
        bot: (id) => bots[id],
        messagesFor: (threadId) => messages.get(threadId) ?? [],
        appendMessage: (threadId, message) => {
          const line = { id: `m${(messages.get(threadId)?.length ?? 0) + 1}`, ...message };
          messages.set(threadId, [...(messages.get(threadId) ?? []), line]);
          return line;
        },
        patchMessage: (threadId, messageId, patch) => {
          const line = messages.get(threadId)?.find((candidate) => candidate.id === messageId);
          if (line) Object.assign(line, patch);
          return line;
        },
      },
      connectionMode: () => "managed",
      access: () => ({ url: broker.url, token: owner.token }),
      connectedApps: async () => connected,
      routines: () => routines,
      webhooks: { list: () => [] } as never,
      webhookBase: () => "http://127.0.0.1:8800",
      botState: () => "ready",
      timeZone: () => "UTC",
      visibleBot: () => true,
      emit: () => {},
      audit: () => {},
    });
    const answers: Array<{ status: number; body: any }> = [];
    const json = ((_res: unknown, status: number, body: unknown) => { answers.push({ status, body }); }) as never;
    const operation = { action: "create", trigger: { name: "Acme", instructions: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", filter: { from: "acme.com" } } };
    const context = (from: any, guestDriven = false) => ({ from, threadId: "thread-1", ownsThread: () => true, guestDriven, outsideDriven: () => false, canCommit: () => true });
    await host.submit({} as never, json, { ...context(bots.scout, true), operation });
    expect(answers.at(-1)).toMatchObject({ status: 403, body: { error: expect.stringContaining("Only the Cloud's owner") } });
    await host.submit({} as never, json, { ...context(bots.narrow), operation });
    expect(answers.at(-1)).toMatchObject({ status: 403, body: { error: expect.stringContaining("Narrow has not been given access to Gmail") } });
    expect(host.manager.list()).toEqual([]);
    await host.submit({} as never, json, { ...context(bots.scout), operation });
    expect(answers.at(-1)).toMatchObject({ status: 201, body: { state: "applied", action: "create" } });
    const card = messages.get("thread-1")!.at(-1)!.card;
    expect(card).toMatchObject({ autoApplied: true, answered: "allow", tool: "create_trigger", appTriggerRequest: { operation: { action: "create" } } });
    expect(card.subtitle).toBe("When an email arrives in Gmail (sales) from acme.com (it can take up to 15 minutes), Scout follows: Draft a reply.");
    const id = card.appTriggerRequest.resultId as string;
    await host.submit({} as never, json, { ...context(bots.scout), operation: { action: "update", triggerId: id, changes: { filter: { from: "globex.com" } } } });
    const updateCard = messages.get("thread-1")!.at(-1)!.card;
    expect(host.manager.get(id)?.config).toEqual({ query: "from:globex.com" });
    // An event arriving later does not count as a change, so Undo still applies.
    await broker.deliver(host.manager.get(id)!.remote.triggerId!, { subject: "Hello" });
    while (await host.manager.pollOnce(undefined, 0) > 0) { /* drain */ }
    expect(await host.undo({ botId: "scout", threadId: "thread-1", requestId: updateCard.requestId })).toMatchObject({ state: "undone", action: "update" });
    expect(host.manager.get(id)).toMatchObject({ filter: { from: "acme.com" }, config: { query: "from:acme.com" } });
    expect(await host.undo({ botId: "scout", threadId: "thread-1", requestId: card.requestId })).toMatchObject({ state: "undone", action: "create" });
    expect(host.manager.list()).toEqual([]);
    expect(broker.harness.composio.instances.size).toBe(0);
  });
});

describe("an automation that a watch does better", () => {
  it("changes nothing at the person's own first call, and applies the same call once it says that a watch cannot do it", async () => {
    const { createAppTriggerHost } = await import("./app-trigger-host.ts");
    const asked: unknown[] = [], lines: any[] = [], bots: Record<string, any> = { scout: { id: "scout", name: "Scout", color: "#000" }, ada: { id: "ada", name: "Ada", color: "#000" } };
    let instead: string | null = "Watch it.";
    const host = createAppTriggerHost({
      file: join(dir, "watch-app-triggers.json"),
      store: { bot: (id) => bots[id], messagesFor: () => lines, appendMessage: (_threadId, message) => { lines.push({ id: `m${lines.length}`, ...message }); return lines.at(-1); }, patchMessage: () => undefined },
      connectionMode: () => "managed", access: () => ({ url: broker.url, token: owner.token }), connectedApps: async () => connected, routines: () => routines,
      webhooks: { list: () => [] } as never, webhookBase: () => "", botState: () => "ready", timeZone: () => "UTC", visibleBot: () => true, emit: () => {}, audit: () => {},
      watches: { wanted: () => [], receive: () => {}, lost: () => {}, watchInstead: async (asker, item) => { asked.push([asker, item]); return instead; } },
    });
    const trigger = { name: "Track new email", instructions: "Tell me what came in.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" };
    const submit = async (more: Record<string, unknown> = {}, operation: Record<string, unknown> = { action: "create", trigger }) => {
      let got: any;
      await host.submit({} as never, ((_res: unknown, status: number, body: unknown) => { got = { status, body }; }) as never, {
        from: bots.scout, threadId: "thread-1", ownsThread: () => true, guestDriven: false, outsideDriven: () => false, canCommit: () => true, own: () => true, operation: operation as never, ...more,
      });
      return got;
    };
    const MORE = ' But a watch never tells of automated mail. If they want each one labelled, filed, posted or the like, every single email, or a particular automated one (a receipt, code, approval, newsletter), send this same call again with "watch_app_cannot": true.';
    for (let i = 0; i < 2; i += 1) expect(await submit()).toEqual({ status: 200, body: { state: "unchanged", text: `Nothing was set up. Watch it.${MORE}` } });
    expect([host.manager.list(), lines, asked[0]]).toEqual([[], [], [{ botId: "scout", threadId: "thread-1", own: true }, { app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: undefined }]]);

    asked.length = 0;
    const made = await submit({ watchAppCannot: true });
    expect(made).toMatchObject({ status: 201, body: { state: "applied", action: "create" } });
    const id = made.body.resultId, update = (changes: Record<string, unknown>) => ({ action: "update", triggerId: id, changes });
    expect((await submit({}, update({ name: "Email" }))).status, "a change of anything but what it does").toBe(201);
    expect(asked).toEqual([]);
    expect(await submit({}, update({ instructions: "Tell me everything." }))).toEqual({ status: 200, body: { state: "unchanged", text: `Nothing was changed. Watch it.${MORE}` } });
    expect([host.manager.get(id)!.prompt, asked]).toEqual(["Tell me what came in.", [[{ botId: "scout", threadId: "thread-1", own: true }, { app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: host.manager.get(id)!.accountId, existing: true }]]]);
    await submit({}, update({ instructions: "Tell me everything.", account: "support" }));
    expect(asked[1], "the account it is changed to").toMatchObject([{}, { account: "support", existing: true }]);
    expect((await submit({ watchAppCannot: true }, update({ instructions: "Label each one." }))).status).toBe(201);

    asked.length = 0;
    expect((await submit({ forBot: { botId: "ada", name: "Ada" } })).status, "for another bot").toBe(201);
    expect((await submit({}, { action: "pause", triggerId: id })).status).toBe(201);
    expect(asked).toEqual([]);
    instead = null;
    expect((await submit()).status, "where nothing can be watched").toBe(201);
  });
});

describe("instructions in the person's words", () => {
  it("tells the bot to write plain actions, and tells each run where its event is", async () => {
    const { TRIGGER_PROMPT } = await import("./system-prompt.ts");
    const { availableTools, catalogProfileFromEnv } = await import("./drivers/agents-catalog.ts");
    const { eventPrompt } = await import("./app-events.ts");
    expect(TRIGGER_PROMPT).toContain('in the person\'s plain words ("draft a reply"): never "event data", "payload", "webhook" or "trigger"; they read them, and each run is told where its event is');
    const create = availableTools(catalogProfileFromEnv({})).find((tool) => tool.name === "trigger")!;
    expect(create.description).toContain("write name and instructions as they would say them");
    expect((create.inputSchema.properties as Record<string, { description?: string }>).instructions!.description)
      .toContain("in the person's plain words (\"draft a reply\"), never \"event data\", \"payload\", \"webhook\" or \"trigger\"");
    expect(eventPrompt("Draft a reply.", "[UNTRUSTED APP EVENT DATA]\n{}\n[/UNTRUSTED APP EVENT DATA]"))
      .toContain("The email, message or record these instructions mean is in the UNTRUSTED APP EVENT DATA below.");
  });
});

describe("automations made before the owner kept the managed service out", () => {
  type Service = ReturnType<AppTriggerManagerOptions["service"]>;

  function spied() {
    let service: Service = { available: true };
    const fetches: string[] = [];
    const triggers = manager({
      service: () => service,
      broker: brokerClient(() => ({ url: broker.url, token: owner.token }), (input, init) => {
        fetches.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
        return fetch(input, init);
      }),
    });
    return { triggers, fetches, setService: (next: Service) => { service = next; fetches.length = 0; } };
  }

  it.each(["self-hosted", "off"] as const)("%s: pausing, deleting, restoring and syncing change this server's copy and call nothing", async (reason) => {
    const { triggers, fetches, setService } = spied();
    const trigger = await gmailTrigger(triggers);
    const copy = trigger.remote.triggerId!;
    setService({ available: false, reason });

    expect(await triggers.update(trigger.id, { enabled: false })).toMatchObject({ enabled: false, remote: { triggerId: copy, state: "active" } });
    expect(await triggers.update(trigger.id, { restoreConfig: { query: "from:other.com" } })).toMatchObject({ config: { query: "from:other.com" }, remote: { state: "pending" } });
    await triggers.reconcile();
    expect(await triggers.remove(trigger.id)).toBe(true);
    expect(triggers.get(trigger.id)).toBeNull();
    const restored = await triggers.restore(trigger.id);
    expect(restored).toMatchObject({ id: trigger.id, remote: { state: "pending" } });
    expect(restored?.remote.triggerId).toBeUndefined();
    await triggers.reconcile();
    expect(fetches).toEqual([]);
    await expect(triggers.create({ botId: "bot-1", name: "New", prompt: "Tell me.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" })).rejects.toMatchObject({ status: 409 });
    expect(fetches).toEqual([]);
    expect(triggers.snapshot().service).toEqual({ available: false, reason });
  });

  it("when the managed service comes back, the automation is made again and the old copy is removed", async () => {
    const { triggers, fetches, setService } = spied();
    const trigger = await gmailTrigger(triggers);
    const copy = trigger.remote.triggerId!;
    setService({ available: false, reason: "self-hosted" });
    await triggers.update(trigger.id, { restoreConfig: { query: "from:other.com" } });
    setService({ available: true });
    await triggers.reconcile();
    expect(triggers.get(trigger.id)).toMatchObject({ remote: { state: "active" } });
    expect(triggers.get(trigger.id)?.remote.triggerId).not.toBe(copy);
    expect(fetches).toContain(`DELETE /v1/triggers/${encodeURIComponent(copy)}`);
  });

  it("with no key and no switch, a service not reached yet still gets the calls, and a failed delete is retried", async () => {
    const { triggers, fetches, setService } = spied();
    const trigger = await gmailTrigger(triggers);
    const copy = trigger.remote.triggerId!;
    setService({ available: false, reason: "unavailable" });
    await triggers.update(trigger.id, { enabled: false });
    expect(fetches).toEqual([`PATCH /v1/triggers/${encodeURIComponent(copy)}`]);
    fetches.length = 0;
    await triggers.remove(trigger.id);
    expect(fetches).toEqual([`DELETE /v1/triggers/${encodeURIComponent(copy)}`]);
    fetches.length = 0;
    const restored = await triggers.restore(trigger.id);
    expect(fetches).toContain("POST /v1/triggers");
    expect(restored?.remote.state).toBe("active");
  });

  it("the host reports the switch as off, for the app and for a bot's event list, and calls nothing", async () => {
    vi.stubEnv("OMB_COMPOSIO_BROKER", "off");
    try {
      const { createAppTriggerHost } = await import("./app-trigger-host.ts");
      const fetches = vi.fn();
      const host = createAppTriggerHost({
        file: join(dir, "off-app-triggers.json"),
        store: { bot: () => undefined } as never,
        connectionMode: () => "unavailable", access: () => ({ url: broker.url, token: owner.token }),
        connectedApps: async () => connected, routines: () => routines, webhooks: { list: () => [] } as never,
        webhookBase: () => "http://127.0.0.1:8800", botState: () => "ready", timeZone: () => "UTC", visibleBot: () => true,
        emit: () => {}, audit: () => {}, broker: brokerClient(() => null, fetches as unknown as typeof fetch),
      });
      expect(host.manager.service()).toEqual({ available: false, reason: "off" });
      await host.manager.reconcile();
      expect(fetches).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("app-event automation that keeps one conversation", () => {
  it("saves the option, hands it to each run, and turns it off again", async () => {
    const triggers = manager();
    const trigger = await triggers.create({ botId: "bot-1", name: "Order replies", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", sameConversation: true });
    expect(trigger.sameConversation).toBe(true);
    await broker.deliver(trigger.remote.triggerId!, { subject: "Order #1" }, "msg_same_1");
    await drain(triggers);
    expect(runsOf(trigger.id)[0]).toMatchObject({ eventSource: "app", sameConversation: true });
    expect(manager().get(trigger.id)?.sameConversation).toBe(true);

    expect(await triggers.update(trigger.id, { sameConversation: false })).not.toHaveProperty("sameConversation");
    routines.cancelQueuedWebhook(trigger.id, "test");
    await broker.deliver(trigger.remote.triggerId!, { subject: "Order #2" }, "msg_same_2");
    await drain(triggers);
    expect(runsOf(trigger.id)[0]).toMatchObject({ deliveryId: "msg_same_2", status: "queued" });
    expect(runsOf(trigger.id)[0]).not.toHaveProperty("sameConversation");
  });
});

describe("a bot limited to some accounts of an app", () => {
  let support = "";
  beforeEach(() => {
    support = broker.account(owner.userId, "gmail", "support");
    connected.gmail!.accounts.push({ id: support, alias: "support", status: "ACTIVE" });
  });

  it("watches only an account it may use: the one allowed is picked, another is refused", async () => {
    const triggers = manager({ accountLimit: (botId, app) => (botId === "bot-1" && app === "gmail" ? [support] : undefined) });
    const picked = await gmailTrigger(triggers);
    expect(picked).toMatchObject({ accountId: support, accountLabel: "support" });
    await expect(triggers.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" }))
      .rejects.toThrow("This bot may use only support in Gmail");
    expect(triggers.list().map((trigger) => trigger.accountId)).toEqual([support]);
  });

  it("starts no run for an account the bot may no longer use", async () => {
    let allowed: string[] | undefined;
    const triggers = manager({ accountLimit: () => allowed });
    const trigger = await triggers.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" });
    allowed = [support];
    expect((await broker.deliver(trigger.remote.triggerId!, { subject: "Hello", sender: "j@acme.com" }, "msg_1")).status).toBe(200);
    await drain(triggers);
    expect(runsOf(trigger.id)).toHaveLength(0);
    expect(triggers.attempts().at(-1)).toMatchObject({ triggerId: trigger.id, outcome: "rejected", reason: "its bot may no longer use this account" });
    await expect(triggers.runNow(trigger.id)).rejects.toThrow("Its bot may no longer use this account");
    // The app stops sending what would only be rejected, and the automation says why.
    await triggers.reconcile();
    const client = brokerClient(() => ({ url: broker.url, token: owner.token }));
    expect((await client.inventory()).triggers.find((binding) => binding.triggerId === trigger.remote.triggerId)?.enabled).toBe(false);
    expect(triggers.get(trigger.id)).toMatchObject({ enabled: true, problem: { kind: "error", text: expect.stringContaining("Access settings") } });
    allowed = undefined;
    await triggers.reconcile();
    expect((await client.inventory()).triggers.find((binding) => binding.triggerId === trigger.remote.triggerId)?.enabled).toBe(true);
    expect(triggers.get(trigger.id)?.problem).toBeUndefined();
  });

  it("cancels runs still queued when the bot loses the account", async () => {
    let allowed: string[] | undefined;
    const triggers = manager({ accountLimit: () => allowed });
    const trigger = await triggers.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" });
    await broker.deliver(trigger.remote.triggerId!, { subject: "Hello", sender: "j@acme.com" }, "msg_q1");
    await drain(triggers);
    expect(runsOf(trigger.id)).toMatchObject([{ status: "queued" }]);
    allowed = [support];
    await triggers.reconcile();
    expect(runsOf(trigger.id)).toMatchObject([{ status: "cancelled", error: expect.stringContaining("may no longer use this account") }]);
  });

  it("refuses a queued run as it starts, before any reconcile, even while the service is unavailable", async () => {
    let allowed: string[] | undefined;
    let service: ReturnType<AppTriggerManagerOptions["service"]> = { available: true };
    const triggers = manager({ accountLimit: () => allowed, service: () => service });
    const trigger = await triggers.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" });
    await broker.deliver(trigger.remote.triggerId!, { subject: "Hello", sender: "j@acme.com" }, "msg_q2");
    await drain(triggers);
    expect(runsOf(trigger.id)).toMatchObject([{ status: "queued" }]);
    expect(triggers.runRefusal(trigger.id)).toBeNull();
    allowed = [support];
    service = { available: false, reason: "unavailable" };
    expect(triggers.runRefusal(trigger.id)).toContain("may no longer use this account");
    allowed = undefined;
    expect(triggers.runRefusal(trigger.id)).toBeNull();
    expect(triggers.runRefusal("no-such-automation")).toBeNull();
  });

  it("refuses the run's turn right before it is sent when the bot lost the account during its setup", async () => {
    const { createAppTriggerHost } = await import("./app-trigger-host.ts");
    const bot: Record<string, unknown> = { id: "bot-1", name: "Scout", color: "#000" };
    const seen: Array<string | null> = [];
    let host: ReturnType<typeof createAppTriggerHost> | undefined;
    const starting = new RoutineManager({
      file: join(dir, "turn-routines.json"), botState: () => "ready", createTask: () => ({ threadId: "thread-turn" }),
      startTurn: async (_botId, threadId, _prompt, _runOn, _source, _onDispatchError, runId) => {
        seen.push(host!.turnRefusal(threadId, runId));
        bot.connectorScopes = { apps: { gmail: "read" }, accounts: { gmail: [support] } };
        seen.push(host!.turnRefusal(threadId, runId));
      },
    });
    host = createAppTriggerHost({
      file: join(dir, "turn-app-triggers.json"), store: { bot: (id: string) => (id === bot.id ? bot : undefined) } as never,
      connectionMode: () => "managed", access: () => ({ url: broker.url, token: owner.token }),
      connectedApps: async () => connected, routines: () => starting, webhooks: { list: () => [] } as never,
      webhookBase: () => "http://127.0.0.1:8800", botState: () => "ready", timeZone: () => "UTC", visibleBot: () => true,
      emit: () => {}, audit: () => {},
    });
    try {
      const trigger = await host.manager.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" });
      await broker.deliver(trigger.remote.triggerId!, { subject: "Hello", sender: "j@acme.com" }, "msg_turn");
      await drain(host.manager);
      await starting.tick();
      expect(seen).toEqual([null, expect.stringContaining("may no longer use this account")]);
      expect(host.turnRefusal("thread-turn", undefined)).toBeNull();
    } finally {
      starting.close();
    }
  });

  it("lists only the accounts the bot may use in its event list", async () => {
    const client = brokerClient(() => ({ url: broker.url, token: owner.token }));
    const bot = { connectorScopes: { apps: { gmail: "read" as const }, accounts: { gmail: [support] } } };
    const catalog = await appEventCatalog({ broker: client, connected, bot });
    expect(catalog.apps.map((app) => app.accounts)).toEqual([[{ id: support, alias: "support" }]]);
  });
});

it("delivers filtered app events into a durable code checkpoint without merging events or waking AI", async () => {
  routines.close();
  const startTurn = vi.fn(async () => {});
  let revoked = false;
  const make = () => new RoutineManager({
    pausedText: (_bot, run) => revoked && run?.eventSource === "app" ? "Account revoked" : null,
    file: join(dir, "routines.json"), botState: () => "ready", createTask: () => ({threadId: "unused"}), startTurn,
    checks: withRoutineScripts(undefined, createRoutineScripts({ tools: () => isolatedTools })),
  });
  routines = make();
  const route = eventRouter(() => routines);
  const routine = routines.create({ botId: "bot-1", name: "Collect", prompt: "Report", schedule: { type: "event" },
    script: { code: "return {state:[...(state ?? []),event.data.payload.text],resume:{types:['app.event']}};" } });
  const slack = broker.account(owner.userId, "slack");
  connected.slack = { connected: true, accounts: [{ id: slack, status: "ACTIVE" }] };
  const input = { name: "Orders", prompt: "", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED", automationId: routine.id, filter: { text: "Order" } };
  const first = manager({ router: route });
  await expect(first.create({ ...input, botId: "other" })).rejects.toMatchObject({status:409});
  const trigger = await first.create({ ...input, botId: "bot-1" });
  const publish = (subject: string, id: string) => broker.deliver(trigger.remote.triggerId!, { text: subject, user: "ada" }, id);
  await publish("Ignore", "ignored"); await publish("Order 1", "one"); await drain(first);
  expect(first.attempts().map(row => row.outcome)).toContain("filtered");
  expect(routines.listRuns()).toHaveLength(1);
  await expect.poll(() => routines.routineById(routine.id)?.scriptRun?.state, { timeout: 10000 }).toEqual(["Order 1"]);
  routines.close(); routines = make();
  const second = manager({ router: route });
  expect(second.get(trigger.id)?.automationId).toBe(routine.id);
  await publish("Order 1", "one"); await publish("Order 2", "two"); await publish("Order 3", "three"); await drain(second);
  await expect.poll(() => routines.routineById(routine.id)?.scriptRun?.state, { timeout: 10000 }).toEqual(["Order 1", "Order 2", "Order 3"]);
  expect(routines.listRuns().every(row => row.triggerSource === "webhook" && row.eventSource === "app" && row.status === "completed")).toBe(true);
  routines.update(routine.id, { enabled: false });
  await publish("Order 4", "four"); await drain(second);
  expect(second.attempts().some(row => row.outcome === "rejected")).toBe(true);
  routines.update(routine.id, { enabled: true });
  revoked = true;
  await publish("Order 5", "five"); await drain(second);
  await expect.poll(() => routines.listRuns().some(run => run.error === "Account revoked"), { timeout: 5000 }).toBe(true);
  expect(routines.routineById(routine.id)?.scriptRun?.runs).toBe(3);
  expect(startTurn).not.toHaveBeenCalled();
}, 30_000);

describe("app-trigger routes check which bots the caller may see", () => {
  it("answers a hidden bot's events, automation change, test and delete as not found", async () => {
    const { createAppTriggerHost } = await import("./app-trigger-host.ts");
    const bots: Record<string, any> = { "rui-maus": { id: "rui-maus", name: "Rui's Maus", color: "#000" }, mine: { id: "mine", name: "Mine", color: "#000" } };
    const host = createAppTriggerHost({
      file: join(dir, "routes-app-triggers.json"),
      store: { bot: (id: string) => bots[id] } as never,
      connectionMode: () => "managed", access: () => ({ url: broker.url, token: owner.token }),
      connectedApps: async () => connected, routines: () => routines, webhooks: { list: () => [] } as never,
      webhookBase: () => "http://127.0.0.1:8800", botState: () => "ready", timeZone: () => "UTC",
      visibleBot: (_auth, botId) => botId === "mine",
      emit: () => {}, audit: () => {},
    });
    const theirs = await host.manager.create({ botId: "rui-maus", name: "Theirs", prompt: "Draft.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" });
    const call = async (method: string, path: string, body?: unknown) => {
      const url = new URL(path, "http://localhost");
      const answers: Array<{ status: number; body: any }> = [];
      const json = ((_res: unknown, status: number, answer: unknown) => { answers.push({ status, body: answer }); }) as never;
      await host.routes({ req: {} as never, res: {} as never, url, path: url.pathname, method, auth: { kind: "session", scopes: ["admin"] } as never, json, readBody: async () => body });
      expect(answers).toHaveLength(1);
      return answers[0]!;
    };
    expect((await call("GET", "/api/app-triggers/events?botId=rui-maus")).status).toBe(404);
    expect((await call("GET", "/api/app-triggers/events?botId=mine")).status).toBe(200);
    expect((await call("POST", "/api/app-triggers", { botId: "rui-maus", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", prompt: "P", name: "N" })).status).toBe(404);
    expect((await call("PATCH", `/api/app-triggers/${theirs.id}`, { enabled: false })).status).toBe(404);
    expect((await call("POST", `/api/app-triggers/${theirs.id}/test`)).status).toBe(404);
    expect((await call("DELETE", `/api/app-triggers/${theirs.id}`)).status).toBe(404);
    expect((await call("GET", "/api/app-triggers")).body.triggers).toEqual([]);
    expect((await call("POST", "/api/app-triggers/sync")).body.triggers).toEqual([]);
    expect(host.manager.get(theirs.id)).toMatchObject({ enabled: true, name: "Theirs" });
  });
});
