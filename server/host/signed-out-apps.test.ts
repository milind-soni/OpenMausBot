import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppTrigger } from "../../shared/app-triggers.ts";
import { accountLimit, type ConnectorScopes } from "../../shared/connector-scopes.ts";
import type { Notification } from "../../shared/notification.ts";
import { clearSignedOut, markSignedOut } from "../routine-apps.ts";
import { scriptThreadId } from "../routine-script-thread.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import { Store } from "../store.ts";
import type { PastCall } from "./account-needs.ts";
import { createSignedOutApps, type SignedOutAppsDeps, type SignedOutAppsPlace } from "./signed-out-apps.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOON = Date.parse("2027-01-04T12:00:00Z");
const NIGHT = Date.parse("2027-01-04T02:00:00Z");
const NAMES: Record<string, string> = { gmail: "Gmail", github: "GitHub", linear: "Linear", slack: "Slack", notion: "Notion", outlook: "Outlook" };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Listed = { id: string; status: string; alias?: string };
const scopes = (apps: ConnectorScopes["apps"], accounts: ConnectorScopes["accounts"]): ConnectorScopes => ({ apps, accounts });
type Apps = Record<string, Listed[]>;

function world() {
  const dir = mkdtempSync(join(tmpdir(), "omb-signed-out-"));
  dirs.push(dir);
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const before = new Set(store.bots.map((one) => one.id));
  const bot = store.createBot({ name: "Scout" });
  const w = {
    dir, store, bot, now: NOON, apps: {} as Apps, complete: true, busy: false, stopped: false, ownChat: true, watched: [] as string[], readFails: false,
    automations: [] as AppTrigger[], routines: [] as Routine[], runs: [] as RoutineRun[], calls: [] as Array<PastCall & { app: string }>,
    reads: 0, notified: [] as Notification[], settled: [] as string[], removed: [] as string[], gone: [] as string[], carried: [] as string[], wentOn: 0, wrote: 0, carryFails: 0, routinesUnreadable: false,
  };
  const saw = (all = true) => signedOut.saw({ owner: "me", services: Object.fromEntries(Object.entries(w.apps).map(([app, accounts]) => [app, { accounts }])), complete: w.complete, all });
  const deps: SignedOutAppsDeps & SignedOutAppsPlace = {
    store, dataDir: dir, now: () => w.now, appName: async (app) => NAMES[app] ?? app,
    read: async () => { w.reads += 1; if (w.readFails) throw new Error("no answer"); saw(); },
    remove: async (app, id) => { w.removed.push(id); w.apps[app] = w.apps[app]!.filter((one) => one.id !== id); },
    calls: (since, app) => w.calls.filter((call) => call.app === app && call.at > since),
    automations: () => ({ list: () => w.automations, accountReplaced: async (app, from, to) => {
      if (w.carryFails) { w.carryFails -= 1; throw new Error("no answer"); }
      const allowed = accountLimit(store.bot(bot.id)!.connectorScopes, app);
      if (allowed && !allowed.includes(to.id)) return [];
      w.carried.push(`events ${app} ${from} ${to.id} ${to.alias ?? "-"}`);
      return [];
    } }),
    cards: { since: () => store.bots.flatMap((one) => (before.has(one.id) ? [] : [one.threadId])), settle: (app, alias) => { w.settled.push(`${app} ${alias ?? "-"}`); } },
    ownChat: () => w.ownChat, wrote: () => { w.wrote += 1; }, gone: (app, id) => { w.gone.push(`${app} ${id}`); },
    routines: () => ({
      listRoutines: () => w.routines, listRuns: () => [...w.runs].reverse(),
      runForThread: (threadId: string) => w.runs.findLast((run) => run.threadId === threadId) ?? null,
      setSignedOut: (id, app) => markSignedOut(w.routines, id, app, w.now).length > 0,
      clearSignedOut: (id, app, works) => clearSignedOut(w.routines, id, app, works).length > 0,
      accountReplaced: (app, from, to) => { if (w.routinesUnreadable) throw new Error("Saved routines could not be read."); w.carried.push(`routines ${app} ${from} ${to}`); return []; },
    }),
    checks: { readAs: (routineId, app) => w.routines.find((one) => one.id === routineId)?.accounts?.[app], accountReplaced: (app, from, to) => { w.carried.push(`checks ${app} ${from} ${to}`); } },
    mainThread: (botId) => store.bot(botId)?.threadId, threadBusy: () => w.busy, notify: (one) => { if (one) w.notified.push(one); },
    timeZone: () => "UTC", language: () => undefined, stopped: () => w.stopped,
    watches: { tells: (id) => w.watched.includes(id), goOn: async () => { w.wentOn += 1; } },
  };
  const signedOut = createSignedOutApps(deps);
  const said = (id = bot.id) => store.messagesFor(store.bot(id)!.threadId).filter((message) => message.role === "bot" && !message.setupOffer && (message.kind === "connector" || message.kind === "text"));
  const minutes = async (count: number) => { for (let i = 0; i < count; i += 1) { w.now += MINUTE; await signedOut.tick(); } };
  /** Everything works, then these accounts are signed out. */
  const signOut = async (before: Apps, after: Apps) => {
    w.apps = before;
    saw();
    w.apps = after;
    saw();
    await minutes(1);
  };
  const onEvent = (accountId: string, more: Partial<AppTrigger> = {}) => w.automations.push({ id: `t${w.automations.length}`, name: "When an email arrives", botId: bot.id, enabled: true, app: "gmail", accountId, ...more } as AppTrigger);
  const onSchedule = (more: Partial<Routine> = {}) => {
    const routine = { id: `r${w.routines.length}`, name: "Morning mail", botId: bot.id, enabled: true, updatedAt: 0, ...more } as Routine;
    w.routines.push(routine);
    return routine;
  };
  /** A finished run of an automation, and the connected-app tools that worked in it. */
  const ran = (routine: Routine, tools: string[] | string, at = w.now - DAY) => {
    const threadId = store.createTask(bot.id, routine.name)!.threadId;
    w.runs.push({ id: `run${w.runs.length}`, routineId: routine.id, botId: bot.id, status: "completed", threadId, createdAt: at, startedAt: at } as RoutineRun);
    used(tools, at + 1, threadId);
    return threadId;
  };
  const used = (tools: string[] | string, at = w.now - DAY, threadId = bot.threadId) => {
    const rows = typeof tools === "string" ? [{ name: "mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL", input: tools, app: "gmail" }]
      : tools.map((tool) => ({ name: `mcp__composio__${tool}`, input: null, app: tool.split("_")[0]!.toLowerCase() }));
    for (const row of rows) w.calls.push({ ...row, at, threadId });
  };
  return { w, store, bot, signedOut, saw, said, minutes, signOut, onEvent, onSchedule, ran, used };
}
/** The apps an automation shows it waits for. */
const waitsFor = ({ signedOut }: Routine): string[] => (signedOut ?? []).map((one) => one.name);
const active = (id: string, alias?: string): Listed => ({ id, status: "ACTIVE", ...(alias ? { alias } : {}) });
const expired = (id: string, alias?: string): Listed => ({ id, status: "EXPIRED", ...(alias ? { alias } : {}) });
const refusal = { status: 200, contentType: "application/json", bytes: new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "401 Unauthorized: the connected account has expired" }] } })) };

describe("an app that was signed out", () => {
  it("is said once, in the chat of the bot whose automation needs it, with the card that reconnects it", async () => {
    const { w, said, signOut, minutes, onEvent, store, bot } = world();
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    const text = "Gmail is signed out, so “When an email arrives” can't use it. Reconnect it and the automation carries on by itself.";
    expect(said()).toHaveLength(1);
    expect(said()[0]).toMatchObject({ kind: "connector", text, connector: { slug: "gmail", label: "Gmail", description: text, status: "required", signedOut: true } });
    expect(said()[0]!.connector).not.toHaveProperty("alias");
    expect(w.notified).toEqual([expect.objectContaining({ kind: "sign-in", botId: bot.id, threadId: bot.threadId, title: "Scout needs you to connect Gmail" })]);
    expect(store.bot(bot.id)!.unread).toBe(true);
    expect(w.wrote).toBe(1);
    await minutes(3);
    expect(said()).toHaveLength(1);
    expect(w.notified).toHaveLength(1);
  });

  it("is said for an automation whose checks read it", async () => {
    const { said, signOut, onSchedule } = world();
    onSchedule({ name: "Inbox check", checks: ["mail"], accounts: { gmail: "ca_1" } });
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    expect(said()[0]!.text).toContain("“Inbox check”");
  });

  it("is said for an automation whose script uses it, while its bot has no other account of the app", async () => {
    const { w, said, signOut, onSchedule } = world();
    const script = (...uses: string[]) => ({ code: "", sha256: "", uses });
    onSchedule({ name: "Post digest", script: script("app:x", "fetch") });
    onSchedule({ name: "Read issues", script: script("app:github") });
    onSchedule({ name: "Watch a page", script: script("browser") });
    await signOut({ twitter: [active("ca_1")], github: [active("ca_2"), active("ca_3")] }, { twitter: [expired("ca_1")], github: [active("ca_2"), expired("ca_3")] });
    expect(said().map((one) => one.text)).toEqual([expect.stringContaining("“Post digest”")]);
    expect(w.routines.map(waitsFor)).toEqual([["twitter"], [], []]);
  });

  it("is said for an automation that used it in its last run, which then shows what it waits for", async () => {
    const { w, said, signOut, onSchedule, ran } = world();
    const uses = onSchedule({ name: "Triage issues" }), stopped = onSchedule({ name: "Old report" }), other = onSchedule({ name: "Weather" }), off = onSchedule({ name: "Paused", enabled: false });
    ran(uses, ["GITHUB_LIST_ISSUES"]);
    ran(stopped, ["GITHUB_LIST_ISSUES"], w.now - 3 * DAY);
    ran(stopped, [], w.now - 2 * DAY);
    ran(off, ["GITHUB_LIST_ISSUES"]);
    ran(other, ["GMAIL_SEND_EMAIL"]);
    await signOut({ github: [active("ca_1")] }, { github: [expired("ca_1")] });
    expect(said()[0]!.text).toBe("GitHub is signed out, so “Triage issues” can't use it. Reconnect it and the automation carries on by itself.");
    expect(w.routines.map(waitsFor)).toEqual([["GitHub"], [], [], []]);
  });

  it("is said by the bot that used it last when no automation needs it", async () => {
    const { w, store, bot, said, signOut, used } = world();
    const other = store.createBot({ name: "Helper" });
    used(["GITHUB_LIST_ISSUES"], w.now - 3 * DAY, bot.threadId);
    used(["GITHUB_LIST_ISSUES"], w.now - 2 * DAY, other.threadId);
    await signOut({ github: [active("ca_1")] }, { github: [expired("ca_1")] });
    expect(said()).toEqual([]);
    expect(said(other.id)[0]).toMatchObject({ kind: "connector", text: "GitHub is signed out, so I can't use it right now. Reconnect it and I can go on." });
  });

  it("is not said when nothing needs it", async () => {
    const { w, said, signOut, used, minutes } = world();
    used(["GITHUB_LIST_ISSUES"], w.now - 40 * DAY);
    used(["GITHUB_ENTERPRISE"], w.now - DAY);
    w.calls.at(-1)!.app = "gitlab";
    await signOut({ github: [active("ca_1")] }, { github: [expired("ca_1")] });
    await minutes(2);
    expect(said()).toEqual([]);
    expect(w.notified).toEqual([]);
  });

  it("is not said at night, but in the morning if it is still so", async () => {
    const { w, said, signOut, minutes, onEvent } = world();
    w.now = NIGHT;
    onEvent("ca_1");
    onEvent("ca_2", { app: "slack", name: "When a message arrives" });
    await signOut({ gmail: [active("ca_1")], slack: [active("ca_2")] }, { gmail: [expired("ca_1")], slack: [expired("ca_2")] });
    expect(said()).toEqual([]);
    w.apps.slack = [active("ca_2")];
    w.now = NOON;
    await minutes(1);
    expect(said().map((one) => one.connector?.slug)).toEqual(["gmail"]);
  });

  it("is not said at night, and not in the morning once it works again", async () => {
    const { w, said, saw, signOut, minutes, onEvent } = world();
    w.now = NIGHT;
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    w.apps = { gmail: [active("ca_1")] };
    saw();
    w.now = NOON;
    await minutes(1);
    expect(said()).toEqual([]);
  });

  it("waits until the bot has finished what it is doing", async () => {
    const { w, said, signOut, minutes, onEvent } = world();
    onEvent("ca_1");
    w.busy = true;
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    await minutes(5);
    expect(said()).toEqual([]);
    w.busy = false;
    await minutes(1);
    expect(said()).toHaveLength(1);
  });

  it("is not said again when the bot has asked for it itself, answered or not", async () => {
    for (const dismissed of [false, true]) {
      const { store, bot, said, signOut, minutes, onEvent } = world();
      onEvent("ca_1");
      store.appendMessage(bot.threadId, { role: "bot", kind: "connector", text: "Connect Gmail to continue.", at: NOON, connector: { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "task-12345", dismissed } });
      await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
      await minutes(2);
      expect(said()).toHaveLength(1);
    }
  });

  it("is not said again when the bot asked for the app and it is the person's only account of it, whatever its name", async () => {
    for (const other of [[], [expired("ca_2", "Private")]]) {
      const { store, bot, said, signOut, onEvent } = world();
      onEvent("ca_1");
      store.appendMessage(bot.threadId, { role: "bot", kind: "connector", text: "Connect Gmail to continue.", at: NOON, connector: { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "task-12345" } });
      await signOut({ gmail: [active("ca_1", "Work"), ...other.map(({ id, alias }) => active(id, alias))] }, { gmail: [expired("ca_1", "Work"), ...other] });
      expect(said()).toHaveLength(1 + other.length);
    }
  });

  it("is not said because of a card for another app, or for another account", async () => {
    for (const named of [{ slug: "slack" }, { slug: "gmail", alias: "Private" }]) {
      const { store, bot, said, signOut, onEvent } = world();
      onEvent("ca_1");
      store.appendMessage(bot.threadId, { role: "bot", kind: "connector", text: "Connect it to continue.", at: NOON, connector: { label: "An app", description: "", status: "required", resumeKey: "task-12345", ...named } });
      await signOut({ gmail: [active("ca_1", "Work")] }, { gmail: [expired("ca_1", "Work")] });
      expect(said()).toHaveLength(2);
    }
  });

  it("is not said from a list that came up short, but from the next whole one", async () => {
    const { w, saw, said, signOut, minutes, onEvent } = world();
    w.now = NIGHT;
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    w.now = NOON;
    w.complete = false;
    w.readFails = true;
    saw();
    await minutes(2);
    expect(said()).toEqual([]);
    Object.assign(w, { complete: true, readFails: false });
    await minutes(20);
    expect(said()).toHaveLength(1);
  });

  it("is left to the bot that watches the account", async () => {
    const { w, said, signOut, minutes, onEvent } = world();
    onEvent("ca_1");
    w.watched = ["ca_1"];
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    w.watched = [];
    await minutes(2);
    expect(said()).toEqual([]);
  });

  it("is never said in a chat that is not the owner's own, or by a bot that lives elsewhere", async () => {
    const { w, store, bot, said, signOut, onEvent } = world();
    onEvent("ca_1");
    w.ownChat = false;
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    expect(said()).toEqual([]);
    const moved = world();
    moved.store.patchBot(moved.bot.id, { hidden: true });
    moved.onEvent("ca_1");
    await moved.signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    expect(moved.said()).toEqual([]);
    expect(store.bot(bot.id)!.unread).toBeFalsy();
  });

  it("names the account when it has a name", async () => {
    const { w, said, signOut, onEvent } = world();
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1", "Work"), active("ca_2", "Private")] }, { gmail: [expired("ca_1", "Work"), active("ca_2", "Private")] });
    expect(said()[0]).toMatchObject({ text: expect.stringMatching(/^Gmail \(Work\) is signed out/), connector: { slug: "gmail", alias: "Work", label: "Gmail (Work)" } });
    expect(w.notified[0]!.title).toBe("Scout needs you to connect Gmail (Work)");
  });

  it("gets no card when that card would show as connected through the app's other account", async () => {
    const { said, signOut, onEvent } = world();
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1"), active("ca_2", "Private")] }, { gmail: [expired("ca_1"), active("ca_2", "Private")] });
    expect(said()).toEqual([expect.objectContaining({ kind: "text", text: "One of your Gmail accounts is signed out. Open Apps and choose Reconnect on it." })]);
  });

  it("does not trouble a bot that has another account of the app", async () => {
    const { w, said, signOut, used } = world();
    used(["GMAIL_FETCH_EMAILS"]);
    await signOut({ gmail: [active("ca_1", "Work"), active("ca_2", "Private")] }, { gmail: [expired("ca_1", "Work"), active("ca_2", "Private")] });
    expect(said()).toEqual([]);
    expect(w.notified).toEqual([]);
  });

  it("does when the bot named the account, or may use no other", async () => {
    const named = world();
    named.used(JSON.stringify({ tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "work" }] }));
    await named.signOut({ gmail: [active("ca_1", "Work"), active("ca_2", "Private")] }, { gmail: [expired("ca_1", "Work"), active("ca_2", "Private")] });
    expect(named.said()).toHaveLength(1);
    const limited = world();
    limited.store.patchBot(limited.bot.id, { connectorScopes: scopes({ gmail: "read" }, { gmail: ["ca_1"] }) });
    limited.used('{"tools":[{"tool_slug":"GMAIL_FETCH_EMAILS","arguments":{"query":"cut off he');
    await limited.signOut({ gmail: [active("ca_1", "Work"), active("ca_2", "Private")] }, { gmail: [expired("ca_1", "Work"), active("ca_2", "Private")] });
    expect(limited.said()).toHaveLength(1);
  });

  it("is one notification when several are signed out together, and one line when they are many", async () => {
    const few = world();
    few.onEvent("ca_1");
    few.onEvent("ca_2", { app: "github", name: "When an issue opens" });
    await few.signOut({ gmail: [active("ca_1")], github: [active("ca_2")] }, { gmail: [expired("ca_1")], github: [expired("ca_2")] });
    expect(few.said().map((message) => message.connector?.slug)).toEqual(["gmail", "github"]);
    expect(few.w.notified.map((one) => one.title)).toEqual(["Scout needs you to connect Gmail and GitHub"]);

    const many = world(), apps = ["gmail", "github", "linear", "slack"];
    for (const app of apps) many.onEvent(`ca_${app}`, { app });
    const all = (listed: (id: string) => Listed) => Object.fromEntries(apps.map((app) => [app, [listed(`ca_${app}`)]]));
    await many.signOut(all(active), all(expired));
    await many.minutes(2);
    expect(many.said()).toEqual([expect.objectContaining({ kind: "text", text: "Gmail, GitHub, Linear, and Slack are signed out, so I can't use them right now. Open Apps and choose Reconnect on each one." })]);
    expect(many.w.notified).toHaveLength(1);
  });

  it("is said once for two accounts of an app that have no name", async () => {
    const { w, said, saw, minutes, onEvent } = world();
    onEvent("ca_1");
    w.apps = { gmail: [expired("ca_1"), expired("ca_0")] };
    saw();
    await minutes(3);
    expect(said()).toHaveLength(1);
  });

  it("is not looked at while the bots move away or a backup runs", async () => {
    const { w, said, signOut, minutes, onEvent } = world();
    onEvent("ca_1");
    w.stopped = true;
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    await minutes(2);
    expect(said()).toEqual([]);
  });
});

describe("a run that an app refused", () => {
  it("shows that its automation waits for the app, once the account is known to be signed out", async () => {
    const { w, signedOut, saw, minutes, onSchedule, ran } = world();
    const routine = onSchedule({ name: "New one" }), threadId = ran(routine, []);
    w.apps = { gmail: [active("ca_1")] };
    saw();
    signedOut.called(threadId, [{ slug: "GMAIL_FETCH_EMAILS" }], refusal);
    await minutes(1);
    expect(w.reads).toBe(1);
    expect(routine.signedOut).toBeUndefined();
    w.apps = { gmail: [expired("ca_1")] };
    signedOut.called(threadId, [{ slug: "GMAIL_FETCH_EMAILS" }], refusal);
    await minutes(3);
    expect(w.reads).toBe(1);
    await minutes(3);
    expect(w.reads).toBe(2);
    expect(routine.signedOut).toMatchObject([{ app: "gmail", name: "Gmail" }]);
  });

  it("does so when the account was known to be signed out before", async () => {
    const { w, signedOut, signOut, minutes, onSchedule, ran } = world();
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    const routine = onSchedule({ name: "New one" }), threadId = ran(routine, []);
    signedOut.called(threadId, [{ slug: "GMAIL_FETCH_EMAILS" }], refusal);
    await minutes(1);
    expect(waitsFor(routine)).toEqual(["Gmail"]);
    expect(w.reads).toBe(1);
  });

  it("does so for a script, whose calls belong to no conversation", async () => {
    const { signedOut, signOut, minutes, onSchedule } = world();
    const routine = onSchedule({ name: "Read issues", script: { code: "", sha256: "", uses: ["app:github"] } });
    await signOut({ github: [active("ca_1", "home"), active("ca_2", "work")] }, { github: [active("ca_1", "home"), expired("ca_2", "work")] });
    expect(routine.signedOut).toBeUndefined();
    signedOut.called(scriptThreadId(routine.id), [{ slug: "GITHUB_LIST_ISSUES", account: "work" }], refusal);
    await minutes(1);
    expect(routine.signedOut).toMatchObject([{ app: "github", account: "ca_2" }]);
  });

  it("is not one whose call failed for another reason", async () => {
    const { w, signedOut, signOut, minutes, onSchedule, ran } = world();
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    const routine = onSchedule(), threadId = ran(routine, []);
    signedOut.called(threadId, [{ slug: "GMAIL_FETCH_EMAILS" }], { ...refusal, bytes: new TextEncoder().encode('{"id":1,"result":{"isError":true,"content":[{"type":"text","text":"No such label"}]}}') });
    await minutes(1);
    expect(routine.signedOut).toBeUndefined();
    expect(w.reads).toBe(0);
  });

  it("waits no longer once the app works for its bot, and then asks nothing for what its checks could not read", async () => {
    const { w, signOut, saw, minutes, onSchedule, ran } = world();
    const routine = onSchedule();
    ran(routine, ["GMAIL_FETCH_EMAILS"]);
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    Object.assign(routine, { checkTrouble: "Couldn't read Gmail.", updatedAt: w.now + 1 });
    await minutes(1);
    expect(waitsFor(routine)).toEqual(["Gmail"]);
    w.apps = { gmail: [active("ca_new")] };
    saw();
    await minutes(1);
    expect(waitsFor(routine)).toEqual([]);
    expect(routine).not.toHaveProperty("checkTrouble");
  });

  it("waits for each of its apps until that one works again", async () => {
    const { w, signOut, saw, minutes, onSchedule, ran } = world();
    const routine = onSchedule();
    ran(routine, ["GITHUB_LIST_ISSUES", "LINEAR_LIST_ISSUES"]);
    await signOut({ github: [active("ca_1")], linear: [active("ca_2")] }, { github: [expired("ca_1")], linear: [expired("ca_2")] });
    expect(waitsFor(routine)).toEqual(["GitHub", "Linear"]);
    w.apps.linear = [active("ca_3")];
    saw();
    await minutes(1);
    expect(waitsFor(routine)).toEqual(["GitHub"]);
  });

  it("waits for an app it is set up on that was signed out before", async () => {
    const { w, signOut, minutes, onSchedule } = world();
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    const on = onSchedule({ checks: ["mail"], accounts: { gmail: "ca_1" } }), off = onSchedule({ checks: ["mail"], accounts: { gmail: "ca_1" }, enabled: false });
    await minutes(1);
    expect([on, off].map(waitsFor)).toEqual([["Gmail"], []]);
    off.enabled = true;
    await minutes(1);
    expect(waitsFor(off)).toEqual(["Gmail"]);
    expect(w.routines.map((one) => one.signedOut![0]!.at)).toEqual([w.now - MINUTE, w.now]);
  });

  it("waits no longer for an app the person removed for good, and leaves what its checks said to their next check", async () => {
    const { w, signedOut, saw, signOut, minutes, onSchedule, ran } = world();
    const routine = onSchedule();
    ran(routine, ["GMAIL_FETCH_EMAILS"]);
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    routine.checkTrouble = "Couldn't read Gmail.";
    signedOut.removed("gmail", "ca_1");
    w.apps = { gmail: [] };
    saw();
    await minutes(30);
    expect(waitsFor(routine)).toEqual(["Gmail"]);
    await minutes(40);
    expect(waitsFor(routine)).toEqual([]);
    expect(routine.checkTrouble).toBe("Couldn't read Gmail.");
  });

  it("waits on when the person began to reconnect the app and never finished", async () => {
    const { w, signedOut, signOut, saw, minutes, onSchedule, ran } = world();
    const routine = onSchedule();
    ran(routine, ["GMAIL_FETCH_EMAILS"]);
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    await signedOut.makeRoom({ slug: "gmail" });
    signedOut.signingIn("gmail");
    w.apps = { gmail: [{ id: "ca_half", status: "INITIATED" }] };
    saw();
    await minutes(3 * 60);
    expect(waitsFor(routine)).toEqual(["Gmail"]);
    expect(w.gone).toEqual([]);
    w.apps = { gmail: [active("ca_half")] };
    saw();
    await minutes(1);
    expect(waitsFor(routine)).toEqual([]);
    expect(w.carried).toContain("events gmail ca_1 ca_half -");
  });

  it("waits for its own account when the app has another one", async () => {
    const { w, signOut, saw, minutes, onSchedule, ran } = world();
    const routine = onSchedule();
    ran(routine, JSON.stringify({ tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "Work" }] }));
    await signOut({ gmail: [active("ca_1", "Work"), active("ca_2", "Private")] }, { gmail: [expired("ca_1", "Work"), active("ca_2", "Private")] });
    await minutes(1);
    expect(routine.signedOut).toMatchObject([{ name: "Gmail (Work)", account: "ca_1" }]);
    w.apps = { gmail: [active("ca_3", "Work"), active("ca_2", "Private")] };
    saw();
    await minutes(1);
    expect(routine.signedOut).toBeUndefined();
  });
});

describe("an account the person signed in to again", () => {
  it("takes along everything that used the old one", async () => {
    const { w, store, bot, signOut, saw, minutes, onEvent } = world();
    const free = store.createBot({ name: "Free" });
    store.patchBot(bot.id, { connectorScopes: scopes({ gmail: "read", github: "write" }, { gmail: ["ca_1", "ca_2"], github: ["ca_9"] }) });
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1", "Work"), active("ca_2", "Private")] }, { gmail: [expired("ca_1", "Work"), active("ca_2", "Private")] });
    w.apps = { gmail: [active("ca_new", "Work"), active("ca_2", "Private")] };
    saw();
    await minutes(1);
    expect(w.carried).toEqual(["routines gmail ca_1 ca_new", "checks gmail ca_1 ca_new", "events gmail ca_1 ca_new Work"]);
    expect(store.bot(bot.id)!.connectorScopes).toEqual({ apps: { gmail: "read", github: "write" }, accounts: { gmail: ["ca_new", "ca_2"], github: ["ca_9"] } });
    expect(store.bot(free.id)!.connectorScopes).toBeUndefined();
    expect(w.settled).toContain("gmail Work");
    expect(w.wentOn).toBe(1);
    await minutes(3);
    expect(w.carried).toHaveLength(3);
  });

  it("takes along what could not go at once a minute later, and only then", async () => {
    const { w, signOut, saw, minutes, onEvent } = world();
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    w.carryFails = 1;
    w.apps = { gmail: [active("ca_new")] };
    saw();
    for (let i = 0; i < 5; i += 1) saw();
    await vi.waitFor(() => expect(w.settled).toContain("gmail -"));
    expect(w.carried.filter((one) => one.startsWith("events"))).toEqual([]);
    await minutes(1);
    expect(w.carried.filter((one) => one.startsWith("events"))).toEqual(["events gmail ca_1 ca_new -"]);
  });

  it("takes along a bot that may use only chosen accounts, also when yet another account came before its automation could go", async () => {
    const { w, store, bot, signOut, saw, minutes, onEvent } = world();
    store.patchBot(bot.id, { connectorScopes: scopes({ gmail: "read" }, { gmail: ["ca_1"] }) });
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    for (const [account, fails] of [[active("ca_2"), Infinity], [expired("ca_2"), Infinity], [active("ca_3"), 0]] as const) {
      w.carryFails = fails;
      w.apps = { gmail: [account] };
      saw();
      await minutes(1);
    }
    expect(store.bot(bot.id)!.connectorScopes).toEqual({ apps: { gmail: "read" }, accounts: { gmail: ["ca_3"] } });
    expect(w.carried).toContain("events gmail ca_1 ca_3 -");
  });

  it("takes along what can go while the automations on a schedule can't be read, and those once they can", async () => {
    const { w, signOut, saw, minutes, onEvent } = world();
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    w.routinesUnreadable = true;
    w.apps = { gmail: [active("ca_new")] };
    saw();
    await minutes(1);
    expect(new Set(w.carried)).toEqual(new Set(["checks gmail ca_1 ca_new", "events gmail ca_1 ca_new -"]));
    w.routinesUnreadable = false;
    await minutes(1);
    expect(w.carried).toContain("routines gmail ca_1 ca_new");
    const { length } = w.carried;
    await minutes(3);
    expect(w.carried).toHaveLength(length);
  });

  it("removes the signed-out account from its own card first, and never one that works again", async () => {
    const { w, signedOut, signOut, onEvent } = world();
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1")], slack: [active("ca_2")] }, { gmail: [expired("ca_1")], slack: [expired("ca_2")] });
    expect(await signedOut.makeRoom({ slug: "gmail" })).toBe(true);
    expect(w.removed).toEqual(["ca_1"]);
    w.apps.slack = [active("ca_2")];
    expect(await signedOut.makeRoom({ slug: "slack" })).toBe(false);
    expect(w.removed).toEqual(["ca_1"]);
  });

  it("removes none from its own card that may work again, nor one of two that the card can't tell apart", async () => {
    const { w, signedOut, signOut } = world();
    await signOut({ gmail: [active("ca_1"), active("ca_2")], slack: [active("ca_3")] }, { gmail: [expired("ca_1"), expired("ca_2")], slack: [expired("ca_3")] });
    expect(await signedOut.makeRoom({ slug: "gmail" })).toBe(true);
    w.complete = false;
    w.now += MINUTE;
    expect(await signedOut.makeRoom({ slug: "slack" })).toBe(true);
    expect(w.removed).toEqual([]);
  });
});

describe("a signed-out account the person removed", () => {
  it("is gone for good when nobody signed in to it again within the hour", async () => {
    const { w, signedOut, saw, signOut, minutes, onEvent } = world();
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1")] }, { gmail: [expired("ca_1")] });
    expect(signedOut.removed("gmail", "ca_1")).toBe(true);
    w.apps = {};
    saw();
    await minutes(59);
    expect(w.gone).toEqual([]);
    await minutes(5);
    expect(w.gone).toEqual(["gmail ca_1"]);
  });

  it("is not when they signed in again", async () => {
    const { w, signedOut, saw, signOut, minutes, onEvent } = world();
    onEvent("ca_1");
    await signOut({ gmail: [active("ca_1", "Work")] }, { gmail: [expired("ca_1", "Work")] });
    signedOut.removed("gmail", "ca_1");
    w.apps = { gmail: [active("ca_new", "Work")] };
    saw();
    await minutes(90);
    expect(w.gone).toEqual([]);
    expect(w.carried).toContain("events gmail ca_1 ca_new Work");
  });

  it("is given up just the same when it was removed in another place with the same accounts", async () => {
    const { w, saw, signOut, minutes, onSchedule, ran } = world();
    const routine = onSchedule();
    ran(routine, ["GMAIL_FETCH_EMAILS"]);
    await signOut({ gmail: [active("ca_1")], slack: [active("ca_2")] }, { gmail: [expired("ca_1")], slack: [active("ca_2")] });
    expect(waitsFor(routine)).toEqual(["Gmail"]);
    delete w.apps.gmail;
    saw();
    await minutes(90);
    expect([waitsFor(routine), w.gone]).toEqual([[], ["gmail ca_1"]]);
  });
});

describe("the accounts", () => {
  it("are read here every six hours when nothing else reads them and something runs by itself", async () => {
    const { w, minutes, onEvent, saw } = world();
    await minutes(60 * 9);
    expect(w.reads).toBe(0);
    onEvent("ca_1");
    await minutes(1);
    expect(w.reads).toBe(1);
    for (let hours = 0; hours < 24; hours += 1) { saw(); await minutes(60); }
    expect(w.reads).toBe(1);
    await minutes(60 * 8);
    expect(w.reads).toBe(2);
  });

  it("are not asked for again at once after a failed read", async () => {
    const { w, minutes, onEvent } = world();
    onEvent("ca_1");
    w.readFails = true;
    await minutes(15 + 29);
    expect(w.reads).toBe(2);
  });
});
