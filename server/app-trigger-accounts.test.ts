import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { brokerClient, BrokerError, type AppTriggerBroker } from "./app-trigger-broker.ts";
import { WorkingAccounts } from "./app-trigger-accounts.ts";
import { createAppTriggerHost, type AppTriggerHostDeps } from "./app-trigger-host.ts";
import { AppTriggerRequestService, type AppTriggerRequestCard } from "./app-trigger-requests.ts";
import { AppTriggerManager, type AppEventWatches, type AppTriggerInput, type AppTriggerManagerOptions } from "./app-triggers.ts";
import { RoutineManager } from "./routines.ts";
import { startBrokerFake, type BrokerFake } from "./testing/broker-fake.ts";

const EVENT = "GMAIL_NEW_GMAIL_MESSAGE";
const HOUR = 60 * 60_000;
const noonUtc = () => new Date().setUTCHours(12, 0, 0, 0);
type Account = { id: string; alias?: string; name?: string; status: string };

let dir = "";
let broker: BrokerFake;
let owner: { id: string; token: string; userId: string };
let client: AppTriggerBroker;
let routines: RoutineManager;
/** The person's connected apps; null: the list cannot be read. */
let connected: Record<string, { connected: boolean; accounts: Account[] }> | null;
let sales = "";
let down = false;
let now = 0;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "omb-app-accounts-"));
  broker = await startBrokerFake();
  owner = await broker.install();
  down = false;
  now = Date.now();
  sales = broker.account(owner.userId, "gmail", "sales");
  gmails({ id: sales, alias: "sales" });
  const real = brokerClient(() => ({ url: broker.url, token: owner.token }));
  const reached = <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    vi.fn((...args: A) => (down ? Promise.reject(new BrokerError("the service is down", 503)) : call(...args)));
  client = { ...real, create: reached(real.create), remove: reached(real.remove), setEnabled: reached(real.setEnabled), inventory: reached(real.inventory) };
  routines = new RoutineManager({ file: join(dir, "routines.json"), botState: () => "busy", createTask: () => ({ threadId: "thread-run" }), startTurn: async () => {} });
});

afterEach(async () => {
  routines.close();
  await broker.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** What the connected-apps list says of Gmail, each account working unless it says otherwise. */
function gmails(...accounts: Array<Partial<Account> & { id: string }>): void {
  const listed = accounts.map((account) => ({ status: "ACTIVE", ...account }));
  connected = { gmail: { connected: listed.some(({ status }) => status === "ACTIVE"), accounts: listed } };
}

/** Its sign-in ran out at Google. */
async function signsOut(): Promise<void> {
  await broker.expire(sales);
  gmails({ id: sales, alias: "sales", status: "EXPIRED" });
}

/** The person signs in again: the account is gone, and another one has its place, without a name when `alias` is empty. */
function signsInAgain(alias = "sales"): { id: string; alias?: string } {
  const accounts = broker.harness.composio.accounts;
  accounts.splice(accounts.findIndex(({ id }) => id === sales), 1);
  const again = { id: broker.account(owner.userId, "gmail", alias || undefined), ...(alias ? { alias } : {}) };
  gmails(again);
  return again;
}

const fileOf = () => join(dir, "app-triggers.json");
function manager(overrides: Partial<AppTriggerManagerOptions> = {}) {
  return new AppTriggerManager({
    file: fileOf(), broker: client, now: () => now,
    service: () => ({ available: true }), botState: () => "ready",
    connectedApps: async () => { if (!connected) throw new Error("not all of it could be read"); return connected; },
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

const automation = (triggers: AppTriggerManager, more: Partial<AppTriggerInput> = {}) =>
  triggers.create({ botId: "scout", name: "Order replies", prompt: "Draft a reply.", app: "gmail", event: EVENT, filter: { from: "acme.com" }, ...more });
const drain = async (triggers: AppTriggerManager) => { while (await triggers.pollOnce(undefined, 0) > 0) { /* until the queue is empty */ } };
/** The triggers at Composio: whose mail each one watches, and whether it is on. */
const watched = () => [...broker.harness.composio.instances.values()].map((one) => {
  const { connected_account_id, disabled_at, trigger_config } = one as typeof one & { connected_account_id: string };
  return { account: connected_account_id, on: disabled_at === null, config: trigger_config };
});
const calls = () => [client.create, client.remove, client.setEnabled].reduce((sum, call) => sum + vi.mocked(call).mock.calls.length, 0);
/** The server's loop reconciles right after the replacement. */
async function replaced(triggers: AppTriggerManager, again: { id: string; alias?: string }): Promise<string[]> {
  const moved = await triggers.accountReplaced("gmail", sales, again);
  await triggers.reconcile();
  return moved;
}

describe("accountReplaced", () => {
  it("goes on with the account the person signed in again: nothing is wrong any more, and an email there starts a run", async () => {
    const triggers = manager();
    const saved = await automation(triggers);
    await signsOut();
    await drain(triggers);
    await triggers.reconcile();
    expect(triggers.get(saved.id)?.problem).toMatchObject({ kind: "reconnect" });

    const again = signsInAgain("sales team");
    expect(await replaced(triggers, again)).toEqual([saved.id]);
    expect(triggers.get(saved.id)).toMatchObject({ accountId: again.id, accountLabel: "sales team", remote: { state: "active" } });
    expect(triggers.get(saved.id)?.problem).toBeUndefined();
    expect(watched()).toEqual([{ account: again.id, on: true, config: { query: "from:acme.com" } }]);
    await broker.deliver(triggers.get(saved.id)!.remote.triggerId!, { subject: "Order #7", sender: "j@acme.com" }, "msg_again");
    await drain(triggers);
    expect(routines.listRuns()).toMatchObject([{ routineId: saved.id, deliveryId: "msg_again" }]);

    // Five hours later it is still so.
    for (let hour = 0; hour < 5; hour += 1) { now += HOUR; await triggers.reconcile(); }
    expect(triggers.get(saved.id)).toMatchObject({ accountId: again.id, remote: { state: "active" } });
    expect(triggers.get(saved.id)?.problem).toBeUndefined();
  });

  it("keeps the rest of the automation: its settings, runs, counts, chat and place", async () => {
    const triggers = manager({ canChooseEventThread: () => true });
    const older = await automation(triggers, { name: "Older", filter: { from: "globex.com" } });
    const saved = await automation(triggers, { sameConversation: true });
    const newer = await automation(triggers, { name: "Newer", filter: { from: "initech.com" } });
    await triggers.update(saved.id, { preferredThreadId: "orders" });
    await broker.deliver(saved.remote.triggerId!, { subject: "Order #7", sender: "j@acme.com" }, "msg_1");
    await drain(triggers);
    broker.setQueuedToday(owner.id, 500);
    await broker.deliver(saved.remote.triggerId!, { subject: "Over the limit" });
    await triggers.reconcile();
    const { accountId: _from, remote: _remote, ...before } = triggers.get(saved.id)!;
    expect(before).toMatchObject({ received: 1, preferredThreadId: "orders", sameConversation: true, skipped: { dailyLimit: 1 } });
    const attempts = triggers.attempts();

    await replaced(triggers, signsInAgain());
    const { accountId: _to, remote: _now, ...after } = triggers.get(saved.id)!;
    expect(after).toEqual(before);
    expect(triggers.attempts()).toEqual(attempts);
    expect(triggers.list().map(({ id }) => id)).toEqual([newer.id, saved.id, older.id]);
  });

  it("moves a paused automation too, and it stays paused", async () => {
    const triggers = manager();
    const saved = await automation(triggers, { enabled: false });
    const again = signsInAgain();
    expect(await replaced(triggers, again)).toEqual([saved.id]);
    expect(triggers.get(saved.id)).toMatchObject({ enabled: false, accountId: again.id });
    expect(watched()).toEqual([{ account: again.id, on: false, config: { query: "from:acme.com" } }]);
  });

  it("does not go by the name of the account before when the new one has none", async () => {
    const triggers = manager();
    const saved = await automation(triggers);
    expect(saved).toMatchObject({ accountLabel: "sales" });
    await triggers.accountReplaced("gmail", sales, signsInAgain(""));
    expect(triggers.get(saved.id)).not.toHaveProperty("accountLabel");
  });

  it("leaves an automation alone when its bot may not use the new account, with the trigger it shares", async () => {
    const triggers = manager({ accountLimit: (botId) => (botId === "narrow" ? [sales] : undefined) });
    const narrow = await automation(triggers, { botId: "narrow" });
    const scout = await automation(triggers);
    const again = signsInAgain();
    expect(await triggers.accountReplaced("gmail", sales, again)).toEqual([scout.id]);
    expect(triggers.get(narrow.id)).toEqual(narrow);
    expect(watched().map(({ account, on }) => [account, on])).toEqual([[sales, true], [again.id, true]]);
  });

  it("keeps one trigger for two automations with the same settings", async () => {
    const triggers = manager();
    const first = await automation(triggers);
    const second = await automation(triggers, { botId: "helper", enabled: false });
    const again = signsInAgain();
    expect(await replaced(triggers, again)).toEqual([second.id, first.id]);
    expect(triggers.get(first.id)?.remote.triggerId).toBe(triggers.get(second.id)?.remote.triggerId);
    expect(watched()).toEqual([{ account: again.id, on: true, config: { query: "from:acme.com" } }]);
  });

  it("is saved before the service is asked, and finished later when the service can't be reached", async () => {
    const triggers = manager();
    const saved = await automation(triggers);
    await signsOut();
    await drain(triggers);
    const again = signsInAgain();
    down = true;
    let restarted = manager();
    vi.mocked(client.create).mockImplementationOnce(async () => { restarted = manager(); throw new BrokerError("the service is down", 503); });
    expect(await triggers.accountReplaced("gmail", sales, again)).toEqual([saved.id]);
    for (const each of [triggers, restarted]) {
      expect(each.get(saved.id)).toMatchObject({ accountId: again.id, remote: { state: "pending" } });
      expect(each.get(saved.id)?.problem).toBeUndefined();
    }
    down = false;
    await restarted.reconcile();
    expect(restarted.get(saved.id)).toMatchObject({ accountId: again.id, remote: { state: "active" } });
    expect(watched()).toEqual([{ account: again.id, on: true, config: { query: "from:acme.com" } }]);
  });

  it("asks a service that can't be reached once, not once for each automation", async () => {
    const triggers = manager();
    await automation(triggers);
    await automation(triggers, { filter: { from: "globex.com" } });
    const again = signsInAgain();
    down = true;
    const asked = calls();
    expect(await triggers.accountReplaced("gmail", sales, again)).toHaveLength(2);
    expect(calls() - asked).toBe(1);
    down = false;
    await triggers.reconcile();
    expect(watched().map(({ account, on }) => [account, on])).toEqual([[again.id, true], [again.id, true]]);
  });

  it("listens when it is finished later, also beside a paused automation with the same settings", async () => {
    const triggers = manager();
    await automation(triggers, { botId: "helper", enabled: false });
    await automation(triggers);
    const again = signsInAgain();
    down = true;
    await triggers.accountReplaced("gmail", sales, again);
    down = false;
    await triggers.reconcile();
    expect(watched()).toEqual([{ account: again.id, on: true, config: { query: "from:acme.com" } }]);
  });

  it("leaves nothing behind on the account before, as soon as the running server gets to it", async () => {
    const triggers = manager();
    await automation(triggers);
    triggers.start();
    await vi.waitFor(() => expect(client.inventory).toHaveBeenCalledOnce());
    const again = signsInAgain();
    await triggers.accountReplaced("gmail", sales, again);
    await vi.waitFor(() => expect(watched()).toEqual([{ account: again.id, on: true, config: { query: "from:acme.com" } }]));
    await triggers.stop();
  });

  it("loses nothing of an edit made at the same moment", async () => {
    const triggers = manager();
    const saved = await automation(triggers);
    const again = signsInAgain();
    await Promise.all([triggers.update(saved.id, { filter: { from: "globex.com" } }), replaced(triggers, again)]);
    expect(triggers.get(saved.id)).toMatchObject({ accountId: again.id, filter: { from: "globex.com" }, remote: { state: "active" } });
    expect(watched()).toEqual([{ account: again.id, on: true, config: { query: "from:globex.com" } }]);
  });

  it("brings a deleted automation back on the new account", async () => {
    const triggers = manager();
    const saved = await automation(triggers);
    await triggers.remove(saved.id);
    const again = signsInAgain();
    expect(await triggers.accountReplaced("gmail", sales, again)).toEqual([]);
    expect(await manager().restore(saved.id)).toMatchObject({ accountId: again.id, accountLabel: "sales", remote: { state: "active" } });
    expect(watched()).toEqual([{ account: again.id, on: true, config: { query: "from:acme.com" } }]);
  });

  it("is still to be done after the automations couldn't be read or saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const saved = await automation(manager()), kept = readFileSync(fileOf()), again = signsInAgain("sales team");
    writeFileSync(fileOf(), "{ not json");
    await expect(manager().accountReplaced("gmail", sales, again)).rejects.toThrow("could not be read");

    writeFileSync(fileOf(), kept);
    const triggers = manager();
    rmSync(fileOf());
    mkdirSync(join(fileOf(), "in its place"), { recursive: true });
    await expect(triggers.accountReplaced("gmail", sales, again)).rejects.toThrow();
    expect(triggers.get(saved.id)).toEqual(saved);
    rmSync(fileOf(), { recursive: true });
    expect(await triggers.accountReplaced("gmail", sales, again)).toEqual([saved.id]);
    expect(manager().get(saved.id)).toMatchObject({ accountId: again.id, accountLabel: "sales team" });
  });

  it("does nothing a second time, or for an account no automation is on", async () => {
    const emit = vi.fn();
    const triggers = manager({ emit });
    await automation(triggers);
    const again = signsInAgain();
    await triggers.accountReplaced("gmail", sales, again);
    emit.mockClear();
    const [saved, asked, written] = [triggers.list(), calls(), statSync(fileOf()).ino];
    expect(await triggers.accountReplaced("gmail", sales, again)).toEqual([]);
    expect(await triggers.accountReplaced("gmail", again.id, again)).toEqual([]);
    expect(await triggers.accountReplaced("slack", again.id, { id: "ca_slack_9" })).toEqual([]);
    expect([triggers.list(), calls(), statSync(fileOf()).ino]).toEqual([saved, asked, written]);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("choosing another account for an automation", () => {
  let support = "";
  beforeEach(() => {
    support = broker.account(owner.userId, "gmail", "support");
    gmails({ id: sales, alias: "sales" }, { id: support, alias: "support" });
  });

  it("watches the account named by its label or id, and no longer the one before", async () => {
    const triggers = manager();
    const saved = await automation(triggers, { account: "sales" });
    expect(await triggers.update(saved.id, { account: "Support" })).toMatchObject({ accountId: support, accountLabel: "support", remote: { state: "active" } });
    expect(watched()).toEqual([{ account: support, on: true, config: { query: "from:acme.com" } }]);
    expect(await triggers.update(saved.id, { account: sales, filter: { from: "globex.com" } })).toMatchObject({ accountId: sales, accountLabel: "sales" });
    expect(watched()).toEqual([{ account: sales, on: true, config: { query: "from:globex.com" } }]);
  });

  it("is never found by its name in the app, which could be the label of another one, nor told by it", async () => {
    gmails({ id: sales, alias: "Ada", status: "EXPIRED" }, { id: support, name: "Ada" });
    const triggers = manager();
    await expect(automation(triggers, { account: "Ada" })).rejects.toThrow(`No connected Gmail account is called Ada. The accounts are: ${support}.`);
    expect(triggers.list()).toEqual([]);
  });

  it("has no label in the list when it only got one to be unique, nor its name in the app for one", async () => {
    gmails({ id: sales, alias: "sales", name: "sales@acme.com" }, { id: support, alias: "omb-retry-7c1f0d52", name: "help@acme.com" });
    const triggers = manager();
    const made = await automation(triggers, { account: support });
    expect([made.accountId, made.accountLabel]).toEqual([support, undefined]);
    const named = await triggers.update(made.id, { account: "sales" }), back = await triggers.update(made.id, { account: support });
    expect([named?.accountLabel, back?.accountId, back?.accountLabel]).toEqual(["sales", support, undefined]);
  });

  it("ends what was wrong with the account before, even while the service can't be reached", async () => {
    const triggers = manager();
    const saved = await automation(triggers, { account: "sales" });
    gmails({ id: sales, alias: "sales", status: "EXPIRED" }, { id: support, alias: "support" });
    await triggers.reconcile();
    expect(triggers.get(saved.id)?.problem).toMatchObject({ kind: "reconnect" });
    down = true;
    expect(await triggers.update(saved.id, { account: support })).toMatchObject({ accountId: support, remote: { state: "pending" } });
    expect(triggers.get(saved.id)?.problem).toBeUndefined();
  });

  it("refuses an account that isn't there or that its bot may not use, and changes nothing", async () => {
    let allowed: string[] | undefined;
    const triggers = manager({ accountLimit: () => allowed });
    const saved = await automation(triggers, { account: "sales" });
    const asked = calls();
    await expect(triggers.update(saved.id, { name: "Other", account: "billing" })).rejects.toThrow("No connected Gmail account is called billing. The accounts are: sales, support.");
    allowed = [sales];
    await expect(triggers.update(saved.id, { name: "Other", account: "support" })).rejects.toMatchObject({ status: 403, message: expect.stringContaining("This bot may use only sales in Gmail") });
    expect([triggers.get(saved.id), calls()]).toEqual([saved, asked]);
  });

  it("takes the account it has as no change, signed out or not", async () => {
    const triggers = manager();
    const saved = await automation(triggers, { account: "sales" });
    expect(await triggers.update(saved.id, { account: "Sales" })).toMatchObject({ accountId: sales, remote: saved.remote });
    gmails({ id: sales, alias: "sales", status: "EXPIRED" });
    expect(await triggers.update(saved.id, { name: "Renamed", account: sales })).toMatchObject({ name: "Renamed", accountId: sales, remote: saved.remote });
    expect(vi.mocked(client.create)).toHaveBeenCalledTimes(1);
  });

  describe("while the accounts are still being looked up", () => {
    /** Chooses `support`, with `meanwhile` happening before the list of accounts is there. */
    const choosing = async (meanwhile: (triggers: AppTriggerManager, id: string) => Promise<unknown>) => {
      let asked: (() => void) | undefined;
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => { answer = resolve; });
      const triggers = manager({ connectedApps: async () => { if (asked) { asked(); await answered; } return connected!; } });
      const saved = await automation(triggers, { account: "sales" });
      const waiting = new Promise<void>((resolve) => { asked = resolve; });
      const update = triggers.update(saved.id, { account: "support" });
      await waiting;
      try { await meanwhile(triggers, saved.id); } finally { answer(); }
      return { triggers, updated: await update };
    };

    it("loses nothing of another edit that is saved meanwhile", async () => {
      const { triggers, updated } = await choosing((all, id) => all.update(id, { name: "Globex", filter: { from: "globex.com" } }));
      expect(updated).toMatchObject({ name: "Globex", filter: { from: "globex.com" }, accountId: support, accountLabel: "support" });
      expect(triggers.list()).toEqual([updated]);
      expect(watched()).toEqual([{ account: support, on: true, config: { query: "from:globex.com" } }]);
    });

    it("leaves an automation deleted that is deleted meanwhile", async () => {
      const { triggers, updated } = await choosing((all, id) => all.remove(id));
      expect([updated, triggers.list(), watched()]).toEqual([null, [], []]);
    });
  });

  describe("by a bot, from chat", () => {
    const cards: Array<{ id: string; card?: AppTriggerRequestCard }> = [];
    beforeEach(() => { cards.length = 0; });
    const requestsFor = (triggers: AppTriggerManager) => new AppTriggerRequestService({
      triggers, botName: () => "Scout",
      store: {
        messagesFor: () => cards,
        appendMessage: (_threadId, { card }) => { const message = { id: `m${cards.length}`, card }; cards.push(message); return message; },
        patchMessage: (_threadId, id, { card }) => { cards.find((message) => message.id === id)!.card = card; },
      },
    });
    const chat = { botId: "scout", threadId: "thread-1" };

    it("Undo puts back the account it was on, also when that one is signed out by now", async () => {
      const triggers = manager();
      const requests = requestsFor(triggers);
      const saved = await automation(triggers, { account: "sales" });
      const change = () => requests.submit({ ...chat, operation: { action: "update", triggerId: saved.id, changes: { account: "support", instructions: "Log it." } } });
      const { requestId, summary } = await change();
      expect(summary).toBe("When an email arrives in Gmail (support) from acme.com (it can take up to 15 minutes), Scout follows: Log it.");
      expect(await requests.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
      expect(triggers.get(saved.id)).toMatchObject({ accountId: sales, accountLabel: "sales", prompt: "Draft a reply.", config: saved.config });
      expect(watched()).toEqual([{ account: sales, on: true, config: { query: "from:acme.com" } }]);

      const again = await change();
      gmails({ id: sales, alias: "sales", status: "EXPIRED" }, { id: support, alias: "support" });
      expect(await requests.undo({ ...chat, requestId: again.requestId })).toMatchObject({ state: "undone" });
      expect(triggers.get(saved.id)).toMatchObject({ accountId: sales, accountLabel: "sales", prompt: "Draft a reply." });
    });

    it("Undo of another change leaves it on the account the person signed in again", async () => {
      const triggers = manager();
      const requests = requestsFor(triggers);
      const saved = await automation(triggers, { account: "sales" });
      const { requestId } = await requests.submit({ ...chat, operation: { action: "update", triggerId: saved.id, changes: { name: "Renamed" } } });
      const again = signsInAgain();
      await replaced(triggers, again);
      expect(await requests.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
      expect(triggers.get(saved.id)).toMatchObject({ name: "Order replies", accountId: again.id });
      expect(watched().map(({ account }) => account)).toEqual([again.id]);
    });
  });
});

describe("an automation whose account is gone", () => {
  const problems = (triggers: AppTriggerManager) => triggers.list().map(({ problem }) => problem);

  it("says to choose another account once there is one to choose, and to reconnect while there is not", async () => {
    now = noonUtc();
    const emit = vi.fn();
    const triggers = manager({ emit });
    await automation(triggers);
    const support = { id: broker.account(owner.userId, "gmail", "support"), alias: "support" };
    gmails({ id: sales, alias: "sales", status: "EXPIRED" }, support);
    await triggers.reconcile();
    const at = now;
    expect(problems(triggers)).toEqual([{ kind: "reconnect", at }]);
    now += HOUR;
    gmails(support);
    await triggers.reconcile();
    expect(problems(triggers)).toEqual([{ kind: "reconnect", at, chooseAccount: true }]);
    expect(problems(manager())).toEqual(problems(triggers));
    emit.mockClear();
    now += HOUR;
    await triggers.reconcile();
    expect(emit.mock.calls.filter(([frame]) => frame.kind === "app-trigger")).toEqual([]);
    gmails({ ...support, status: "EXPIRED" });
    await triggers.reconcile();
    expect(problems(triggers)).toEqual([{ kind: "reconnect", at }]);
  });

  it("still says so after an edit, which the service refuses for an account that is gone", async () => {
    const triggers = manager();
    const saved = await automation(triggers);
    signsInAgain("support");
    await triggers.reconcile();
    const before = problems(triggers);
    expect(before).toMatchObject([{ chooseAccount: true }]);
    now += HOUR;
    expect(await triggers.update(saved.id, { filter: { from: "globex.com" } })).toMatchObject({ filter: { from: "globex.com" }, remote: { state: "error" } });
    expect(problems(triggers)).toEqual(before);
  });

  it("does not offer an account its bot may not use", async () => {
    const triggers = manager({ accountLimit: () => [sales] });
    await automation(triggers);
    gmails({ id: broker.account(owner.userId, "gmail", "support"), alias: "support" });
    await triggers.reconcile();
    expect(problems(triggers)).toEqual([{ kind: "reconnect", at: now }]);
  });
});

describe("accounts that can't be told", () => {
  it.each([
    ["a list that could not be read", () => { connected = null; }],
    ["a status that says nothing either way", () => gmails({ id: sales, alias: "sales", status: "INITIATED" })],
  ])("%s neither marks an automation nor clears it", async (_what, unknown) => {
    const triggers = manager();
    const { id } = await automation(triggers);
    unknown();
    await triggers.reconcile();
    expect(triggers.get(id)?.problem).toBeUndefined();
    gmails({ id: sales, alias: "sales", status: "EXPIRED" });
    await triggers.reconcile();
    const marked = triggers.get(id)?.problem;
    expect(marked).toMatchObject({ kind: "reconnect" });
    unknown();
    now += HOUR;
    await triggers.reconcile();
    expect(triggers.get(id)?.problem).toEqual(marked);
  });

  it("making one, choosing another account and taking one over from another server say so; restoring one needs no list", async () => {
    const triggers = manager();
    const saved = await automation(triggers);
    connected = null;
    const unread = { status: 503, message: "Connected apps could not be checked just now. Try again in a minute." };
    await expect(automation(triggers, { name: "Second", filter: { from: "globex.com" } })).rejects.toMatchObject(unread);
    await expect(triggers.update(saved.id, { account: "support" })).rejects.toMatchObject(unread);
    await expect(triggers.adopt({ ...saved, id: "from-the-cloud" })).rejects.toMatchObject(unread);
    expect(triggers.list()).toEqual([saved]);
    await triggers.remove(saved.id);
    expect(await triggers.restore(saved.id)).toMatchObject({ accountId: sales, remote: { state: "active" } });
  });
});

/** Composio stopped the trigger, as it does when its account expires. */
const switchedOff = (triggerId: string) =>
  broker.harness.deliver({ id: "off_1", type: "composio.trigger.disabled", timestamp: new Date().toISOString(), metadata: { trigger_id: triggerId, user_id: owner.userId }, data: {} });

describe("the service says an account expired", () => {
  const watchOnly = (): AppEventWatches => ({
    wanted: () => [{ botId: "inbox", app: "gmail", event: EVENT, accountId: sales, config: {}, conversations: null }], receive: () => {}, lost: () => {},
  });

  it("marks its automations first, and then tells of it once", async () => {
    const told: unknown[] = [];
    const triggers = manager({ accountExpired: (accountId) => { told.push([accountId, ...triggers.list().map(({ problem }) => problem?.kind)]); } });
    await automation(triggers);
    await automation(triggers, { botId: "helper" });
    await triggers.reconcile();
    now = Date.now() + 1;
    await signsOut();
    await drain(triggers);
    await triggers.reconcile();
    expect(told).toEqual([[sales, "reconnect", "reconnect"]]);
  });

  it("tells of it too when the list already has it as signed out", async () => {
    const accountExpired = vi.fn();
    const triggers = manager({ accountExpired });
    await automation(triggers);
    await signsOut();
    now += HOUR;
    await triggers.reconcile();
    await drain(triggers);
    expect(accountExpired.mock.calls).toEqual([[sales]]);
  });

  it("keeps since when an automation needs the person when more news of it comes", async () => {
    const triggers = manager();
    const saved = await automation(triggers);
    await signsOut();
    await drain(triggers);
    expect(triggers.get(saved.id)?.problem).toEqual({ kind: "reconnect", at: now });
    now += HOUR;
    await switchedOff(saved.remote.triggerId!);
    await drain(triggers);
    expect(triggers.get(saved.id)?.problem).toEqual({ kind: "reconnect", at: now - HOUR });
  });

  it("also tells of an account that only a watch is on", async () => {
    const accountExpired = vi.fn();
    const triggers = manager({ accountExpired, watches: watchOnly() });
    await triggers.reconcile();
    await signsOut();
    await drain(triggers);
    expect(accountExpired.mock.calls).toEqual([[sales]]);
  });

  it("believes no news from before the account was last seen working, such as what waited while the server was off", async () => {
    const accountExpired = vi.fn();
    const saved = await automation(manager());
    await switchedOff(saved.remote.triggerId!);
    await broker.expire(sales);
    now = Date.now() + 2 * 24 * HOUR;
    const restarted = manager({ accountExpired });
    await restarted.reconcile();
    await drain(restarted);
    expect(restarted.get(saved.id)?.problem).toBeUndefined();
    expect(accountExpired).not.toHaveBeenCalled();
  });

  it("goes by the latest time an account was seen working, whichever read of the accounts ends last", () => {
    const working = new WorkingAccounts();
    const apps = { gmail: { connected: true, accounts: [{ id: sales, status: "ACTIVE" }] } };
    working.note(apps, 20);
    working.note(apps, 10);
    expect([working.workedAfter(sales, 15), working.workedAfter(sales, 20)]).toEqual([true, false]);
  });

  it("goes on with the next events when telling of it fails", async () => {
    const triggers = manager({ accountExpired: () => { throw new Error("nobody listens"); } });
    const saved = await automation(triggers);
    await signsOut();
    await broker.deliver(saved.remote.triggerId!, { subject: "Order #7", sender: "j@acme.com" }, "msg_after");
    await drain(triggers);
    expect(routines.listRuns()).toMatchObject([{ deliveryId: "msg_after" }]);
  });
});

describe("the app's own routes", () => {
  const host = (more: Partial<AppTriggerHostDeps> = {}) => {
    const made = createAppTriggerHost({
      file: fileOf(), store: { bot: (id: string) => (id === "scout" ? { id, name: "Scout", color: "#000" } : undefined) } as never,
      connectionMode: () => "managed", access: () => ({ url: broker.url, token: owner.token }), connectedApps: async () => connected!,
      routines: () => routines, webhooks: { list: () => [] } as never, webhookBase: () => "http://127.0.0.1:8800", botState: () => "ready", timeZone: () => "UTC",
      visibleBot: () => true, emit: () => {}, audit: () => {}, broker: client, ...more,
    });
    const call = async (method: string, path: string, body?: unknown) => {
      const url = new URL(path, "http://localhost");
      const answers: Array<{ status: number; body: any }> = [];
      const json = ((_res: unknown, status: number, answer: unknown) => { answers.push({ status, body: answer }); }) as never;
      await made.routes({ req: {} as never, res: {} as never, url, path: url.pathname, method, auth: { kind: "session", scopes: ["admin"] } as never, json, readBody: async () => body });
      return answers[0]!;
    };
    /** What the bot's own tool is answered. */
    const tool = async (path: string) => {
      const url = new URL(path, "http://localhost");
      const answers: Array<{ status: number; body: any }> = [];
      const json = ((_res: unknown, status: number, answer: unknown) => { answers.push({ status, body: answer }); }) as never;
      await made.internalRoutes({ from: { id: "scout", name: "Scout", color: "#000" }, threadId: "thread-1", ownsThread: () => true, guestDriven: false, outsideDriven: () => false, canCommit: () => true })(
        { req: {} as never, res: {} as never, url, path: url.pathname, method: "GET", auth: {} as never, json, readBody: async () => undefined });
      return answers[0]!;
    };
    return { ...made, call, tool };
  };

  it("change the account, say that they can, and list one app's accounts", async () => {
    const support = broker.account(owner.userId, "gmail", "support");
    gmails({ id: sales, alias: "sales", name: "sales@acme.com" }, { id: support, alias: "omb-retry-1", name: "help@acme.com" });
    connected!.slack = { connected: true, accounts: [{ id: broker.account(owner.userId, "slack"), status: "ACTIVE" }] };
    const { call, tool, manager: triggers } = host();
    const saved = await automation(triggers, { account: "sales" });
    expect((await call("GET", "/api/app-triggers")).body.service).toMatchObject({ available: true, changesAccount: true });
    expect((await call("GET", "/api/app-triggers/events?botId=scout&app=gmail")).body.apps.map(({ accounts }: { accounts: unknown }) => accounts))
      .toEqual([[{ id: sales, alias: "sales", name: "sales@acme.com" }, { id: support, name: "help@acme.com" }]]);
    // A bot works for others than the owner too: it is told the accounts, never what the app calls them.
    expect((await tool("/api/internal/trigger-events?app=gmail")).body.apps.map(({ accounts }: { accounts: unknown }) => accounts)).toEqual([[{ id: sales, alias: "sales" }, { id: support }]]);
    expect(await call("PATCH", `/api/app-triggers/${saved.id}`, { account: support })).toMatchObject({ status: 200, body: { trigger: { accountId: support } } });
    expect(await call("PATCH", `/api/app-triggers/${saved.id}`, { account: "billing" })).toMatchObject({ status: 400 });
  });

  it("say in plain words when the accounts can't be read", async () => {
    const { call } = host({ connectedApps: async () => { throw new Error("the inventory is incomplete"); } });
    expect(await call("GET", "/api/app-triggers/events?botId=scout"))
      .toEqual({ status: 503, body: { error: "Connected apps could not be checked just now. Try again in a minute." } });
  });

  it("hand on that an account expired", async () => {
    const accountExpired = vi.fn();
    const { manager: triggers } = host({ accountExpired });
    await automation(triggers);
    await signsOut();
    await drain(triggers);
    expect(accountExpired.mock.calls).toEqual([[sales]]);
  });
});
