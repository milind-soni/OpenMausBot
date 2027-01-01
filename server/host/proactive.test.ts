import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectorScopes } from "../../shared/connector-scopes.ts";
import { EMAIL_FROM, WATCH_SEND } from "../app-watch/card.ts";
import type { AppConfig } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { AccountsRead } from "../connected-accounts.ts";
import { CHECK_WAKE_MS, UNSEEN_CHECK_WAKE_MS } from "../routine-due.ts";
import { RoutineManager } from "../routines.ts";
import { Store } from "../store.ts";
import { createProactive, WATCH_NAME, type ProactiveDeps } from "./proactive.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Services = Record<string, { connected: boolean; pending?: boolean; accounts?: Array<{ id: string; status: string }> }>;

function setup(options: { appWatch?: ProactiveDeps["appWatch"]; suggestions?: ProactiveDeps["suggestions"]; signedOut?: ProactiveDeps["signedOut"]; onInventoryRead?: ProactiveDeps["composio"]["onInventoryRead"]; frozen?: () => boolean; maintenance?: () => boolean; team?: boolean; driver?: string; configured?: () => boolean; cloud?: boolean; services?: Services; connectedServices?: () => Promise<Services>; connectionChanges?: () => number; connectionStartedAt?: () => number | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-proactive-"));
  dirs.push(dir);
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const chief = store.createBot({ name: "Chief" });
  store.setChiefOfStaff(chief.id);
  const reads: string[] = [];
  const accounts: Array<string | undefined> = [];
  const relay = async (_cfg: AppConfig, payload: never) => {
    const frame = payload as { method: string; params?: { arguments?: { tools?: Array<{ tool_slug: string; account?: string }> } } };
    if (frame.method === "tools/call") reads.push(frame.params!.arguments!.tools![0]!.tool_slug);
    if (frame.method === "tools/call") accounts.push(frame.params!.arguments!.tools![0]!.account);
    return { status: 200, bytes: new TextEncoder().encode("{}"), transportSessionId: "s" };
  };
  let routines: RoutineManager | null = null;
  const make = () => createProactive({
    store, cfg: {} as AppConfig, dataDir: dir, team: options.team ?? false, routines: () => routines,
    composio: { configured: options.configured ?? (() => true), connectedServices: options.connectedServices ?? (async () => options.services ?? { gmail: { connected: true }, googlecalendar: { connected: true } }), relayMcp: relay, ...(options.connectionChanges ? { connectionChanges: options.connectionChanges } : {}), ...(options.connectionStartedAt ? { connectionStartedAt: options.connectionStartedAt } : {}), ...(options.onInventoryRead ? { onInventoryRead: options.onInventoryRead } : {}) },
    registry: { get: () => ({ driverKind: options.driver ?? "claudeAgent", adapter: {} as never }) },
    mainThread: (botId) => store.bot(botId)?.threadId, threadBusy: () => false, notify: () => {}, engineName: () => "Claude", needsYou: () => [],
    hostTimeZone: () => "UTC", decide: () => {}, stale: () => false, release: () => {}, owned: () => {},
    ...(options.cloud !== undefined ? { cloud: options.cloud } : {}),
    ...(options.appWatch ? { appWatch: options.appWatch } : {}), ...(options.suggestions ? { suggestions: options.suggestions } : {}), ...(options.signedOut ? { signedOut: options.signedOut } : {}), ...(options.frozen ? { frozen: options.frozen } : {}), ...(options.maintenance ? { maintenance: options.maintenance } : {}),
  });
  const proactive = make();
  routines = new RoutineManager({ file: join(dir, "routines.json"), botState: () => "ready", createTask: () => ({ threadId: "t" }), startTurn: async () => {}, checks: proactive.checks });
  return { store, chief, proactive, make, reads, accounts, routines: () => routines!, dirOf: () => dir };
}

describe("the Chief's default watch", () => {
  it("is made once on a personal install, and never made again once it is deleted", () => {
    const s = setup();
    const watch = s.proactive.ensureWatch()!;
    expect(watch).toMatchObject({ name: WATCH_NAME, botId: s.chief.id, checks: ["calendar", "mail", "runs"], access: "read-and-draft", deliver: "brief", enabled: true });
    expect(s.proactive.ensureWatch()).toBeNull();
    s.routines().remove(watch.id);
    expect(s.make().ensureWatch()).toBeNull();
    expect(s.routines().listRoutines()).toEqual([]);
  });

  it("waits for connected apps: none on an install that cannot reach them, and made within a minute once it can", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let configured = false;
    const s = setup({ configured: () => configured });
    expect(s.proactive.ensureWatch()).toBeNull();
    s.proactive.start();
    vi.advanceTimersByTime(60_000);
    expect(s.routines().listRoutines()).toEqual([]);
    configured = true;
    vi.advanceTimersByTime(60_000);
    s.proactive.stop();
    expect(s.routines().listRoutines().map((routine) => routine.name)).toEqual([WATCH_NAME]);
  });

  it("is never made on a hosted team workspace or a Team Cloud", () => {
    const s = setup({ team: true });
    expect(s.proactive.ensureWatch()).toBeNull();
    expect(s.routines().listRoutines()).toEqual([]);
  });

  it("is not made twice when one arrived with the Chief", () => {
    const s = setup();
    s.routines().create({ name: "Moved watch", prompt: "Watch.", botId: s.chief.id, schedule: { type: "interval", everyMinutes: 15, anchorAt: Date.now() + 60_000 },
      checks: ["mail"], access: "read-and-draft", deliver: "brief" });
    expect(s.proactive.ensureWatch()!.name).toBe("Moved watch");
    expect(s.routines().listRoutines()).toHaveLength(1);
  });
});

describe("the watch's checks", () => {
  it("read nothing from an app the Chief may not use", async () => {
    const s = setup();
    const watch = s.proactive.ensureWatch()!;
    s.store.patchBot(s.chief.id, { connectorScopes: { apps: { googlecalendar: "read" } } });
    await s.proactive.checks.check(watch, { manual: true });
    expect(s.reads.some((slug) => slug.startsWith("GMAIL_"))).toBe(false);
    s.store.patchBot(s.chief.id, { composio: false, connectorScopes: undefined });
    s.reads.length = 0;
    await s.proactive.checks.check(watch, { manual: true });
    expect(s.reads).toEqual([]);
  });

  it("read the newest active account of an app with several, and name the only one of an app with one", async () => {
    const s = setup({ services: {
      gmail: { connected: true, accounts: [{ id: "ca_expired", status: "EXPIRED" }, { id: "ca_newest", status: "ACTIVE" }, { id: "ca_older", status: "ACTIVE" }] },
      googlecalendar: { connected: true, accounts: [{ id: "ca_cal", status: "ACTIVE" }] },
    } });
    await s.proactive.checks.check(s.proactive.ensureWatch()!, { manual: true });
    const gmail = s.reads.flatMap((slug, index) => (slug.startsWith("GMAIL_") ? [s.accounts[index]] : []));
    expect(gmail.length).toBeGreaterThan(0);
    expect(new Set(gmail)).toEqual(new Set(["ca_newest"]));
    expect(new Set(s.reads.flatMap((slug, index) => (slug.startsWith("GOOGLECALENDAR_") ? [s.accounts[index]] : [])))).toEqual(new Set(["ca_cal"]));
  });

  it("read only an account the bot's limit allows, and name it even for an app with one account", async () => {
    const s = setup({ services: {
      gmail: { connected: true, accounts: [{ id: "ca_newest", status: "ACTIVE" }, { id: "ca_expired", status: "EXPIRED" }, { id: "ca_older", status: "ACTIVE" }] },
      googlecalendar: { connected: true, accounts: [{ id: "ca_cal", status: "ACTIVE" }] },
    } });
    const limited: ConnectorScopes = { apps: { gmail: "read", googlecalendar: "read" }, accounts: { gmail: ["ca_expired", "ca_older"], googlecalendar: ["ca_cal"] } };
    s.store.patchBot(s.chief.id, { connectorScopes: limited });
    await s.proactive.checks.check(s.proactive.ensureWatch()!, { manual: true });
    const gmail = s.reads.flatMap((slug, index) => (slug.startsWith("GMAIL_") ? [s.accounts[index]] : []));
    expect(gmail.length).toBeGreaterThan(0);
    expect(new Set(gmail)).toEqual(new Set(["ca_older"]));
    const calendar = s.reads.flatMap((slug, index) => (slug.startsWith("GOOGLECALENDAR_") ? [s.accounts[index]] : []));
    expect(calendar.length).toBeGreaterThan(0);
    expect(new Set(calendar)).toEqual(new Set(["ca_cal"]));
  });

  it("never read as another account when none of the allowed accounts is active", async () => {
    const s = setup({ services: { gmail: { connected: true, accounts: [{ id: "ca_newest", status: "ACTIVE" }, { id: "ca_older", status: "ACTIVE" }] }, googlecalendar: { connected: false } } });
    const limited: ConnectorScopes = { apps: { gmail: "read" }, accounts: { gmail: ["ca_gone"] } };
    s.store.patchBot(s.chief.id, { connectorScopes: limited });
    await s.proactive.checks.check(s.proactive.ensureWatch()!, { manual: true });
    const gmail = s.reads.flatMap((slug, index) => (slug.startsWith("GMAIL_") ? [s.accounts[index]] : []));
    expect(gmail.length).toBeGreaterThan(0);
    expect(new Set(gmail)).toEqual(new Set(["ca_gone"]));
  });

  it("take what is connected and the accounts to read from one lookup, and read nothing while it fails", async () => {
    let lookups = 0;
    const s = setup({ connectedServices: async () => {
      if (++lookups === 1) throw new Error("composio down");
      return {
        gmail: { connected: true, accounts: [{ id: "ca_newest", status: "ACTIVE" }, { id: "ca_older", status: "ACTIVE" }] },
        googlecalendar: { connected: true, accounts: [{ id: "ca_cal_newest", status: "ACTIVE" }, { id: "ca_cal_older", status: "ACTIVE" }] },
      };
    } });
    const limited: ConnectorScopes = { apps: { gmail: "read", googlecalendar: "read" }, accounts: { gmail: ["ca_older"] } };
    s.store.patchBot(s.chief.id, { connectorScopes: limited });
    const watch = s.proactive.ensureWatch()!;
    await s.proactive.checks.check(watch, { manual: true });
    expect(s.reads).toEqual([]);
    await s.proactive.checks.check(watch, { manual: true });
    expect(lookups).toBe(2);
    const named = (prefix: string) => new Set(s.reads.flatMap((slug, index) => (slug.startsWith(prefix) ? [s.accounts[index]] : [])));
    expect(named("GMAIL_")).toEqual(new Set(["ca_older"]));
    expect(named("GOOGLECALENDAR_")).toEqual(new Set(["ca_cal_newest"]));
  });

  it("belong to the main agent only: a briefing routine of another bot reads nothing", async () => {
    const s = setup();
    const other = s.store.createBot({ name: "Scout" });
    const routine = s.routines().create({ name: "Scout brief", prompt: "Watch.", botId: other.id, schedule: { type: "interval", everyMinutes: 15, anchorAt: Date.now() + 60_000 },
      checks: ["mail"], deliver: "brief" });
    expect(await s.proactive.checks.check(routine, { manual: true })).toEqual({});
    expect(s.reads).toEqual([]);
  });
});

describe("the brief's own reads", () => {
  it.each([["ca_older", false], ["ca_gone", true]])("name %s of the accounts its bot is limited to (the accounts can't be looked up: %s)", async (account, down) => {
    const s = setup({ connectedServices: async () => {
      if (down) throw new Error("composio down");
      return { gmail: { connected: true, accounts: [{ id: "ca_newest", status: "ACTIVE" }, { id: "ca_older", status: "ACTIVE" }] } };
    } });
    const limited: ConnectorScopes = { apps: { gmail: "read" }, accounts: { gmail: ["ca_gone", "ca_older"] } };
    s.store.patchBot(s.chief.id, { connectorScopes: limited });
    s.proactive.ensureWatch();
    const at = Date.now();
    writeFileSync(join(s.dirOf(), "brief.json"), JSON.stringify({ version: 1, important: [{ messageId: "m1", threadId: "t1", at, judgedAt: at, needsReply: true }], dismissed: [], preps: [] }));
    await s.make().brief.active("desktop", "UTC");
    expect(s.reads).toEqual(["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"]);
    expect(s.accounts).toEqual([account]);
  });
});

describe("a sleeping Cloud's wake for the watch", () => {
  it("is hourly only while a mail or calendar app is connected or being connected, else six-hourly, and hourly again once a connection changes", async () => {
    let services: Services = {};
    let changes = 0;
    const s = setup({ connectedServices: async () => services, connectionChanges: () => changes });
    const watch = s.proactive.ensureWatch()!;
    const dueWithin = (every: number) => {
      const before = Date.now(), due = s.routines().nextDueAt()!, after = Date.now();
      expect(due).toBeGreaterThanOrEqual(Math.max(before + every, watch.nextRunAt!));
      expect(due).toBeLessThanOrEqual(Math.max(after + every, watch.nextRunAt!));
    };
    await s.proactive.checks.check(watch, { manual: false });
    expect(s.proactive.checks.sleepReads!(watch)).toBe("unconnected");
    dueWithin(UNSEEN_CHECK_WAKE_MS);
    services = { gmail: { connected: true } };
    changes += 1;
    dueWithin(CHECK_WAKE_MS);
    await s.proactive.checks.check(watch, { manual: false });
    expect(s.proactive.checks.sleepReads!(watch)).toBe("connected");
    dueWithin(CHECK_WAKE_MS);
  });

  it("counts a pending sign-in as connected only within 30 minutes of starting it here", async () => {
    const pendingSince = async (startedAt: number | null) => {
      const s = setup({ services: { gmail: { connected: false, pending: true } }, connectionStartedAt: () => (startedAt === null ? null : Date.now() - startedAt) });
      const watch = s.proactive.ensureWatch()!;
      await s.proactive.checks.check(watch, { manual: false });
      const before = Date.now(), due = s.routines().nextDueAt()!;
      return Math.round((due - before) / 60_000);
    };
    expect(await pendingSince(10 * 60_000)).toBe(60);
    expect(await pendingSince(40 * 60_000)).toBe(6 * 60);
    expect(await pendingSince(null)).toBe(6 * 60);
  });

  it("is never dropped for an install whose connected apps were not set up when it last looked", async () => {
    let configured = false;
    const s = setup({ configured: () => configured });
    configured = true;
    const watch = s.proactive.ensureWatch()!;
    configured = false;
    await s.proactive.checks.check(watch, { manual: false });
    expect(s.proactive.checks.sleepReads!(watch)).toBe("local");
    configured = true;
    expect(s.proactive.checks.sleepReads!(watch)).toBe("connected");
  });

  it("is never asked for a routine whose checks read nothing: a team's, or another bot's brief", async () => {
    const team = setup({ team: true });
    const routine = team.routines().create({ name: "Brief", prompt: "Watch.", botId: team.chief.id, schedule: { type: "interval", everyMinutes: 15, anchorAt: Date.now() + 60_000 },
      checks: ["mail", "runs"], deliver: "brief" });
    expect(team.proactive.checks.sleepReads!(routine)).toBe("nothing");
    const s = setup();
    const other = s.store.createBot({ name: "Scout" });
    const scout = s.routines().create({ name: "Scout brief", prompt: "Watch.", botId: other.id, schedule: { type: "interval", everyMinutes: 15, anchorAt: Date.now() + 60_000 },
      checks: ["mail", "runs"], deliver: "brief" });
    expect(s.proactive.checks.sleepReads!(scout)).toBe("nothing");
  });
});

describe("the suggestion to add a helper-model key", () => {
  const suggested = async (options: { cloud?: boolean; team?: boolean }) => {
    const s = setup(options);
    const watch = s.proactive.ensureWatch() ?? { id: "none", botId: s.chief.id, deliver: "brief", checks: ["mail"] } as never;
    await s.proactive.checks.check(watch, { manual: true });
    return s.store.messagesFor(s.store.bot(s.chief.id)!.threadId).filter((message) => message.setupSuggestion);
  };

  it("is posted once on a desktop with Gmail connected and no helper model", async () => {
    expect(await suggested({ cloud: false })).toHaveLength(1);
  });

  it("is never posted on Cloud, nor on a hosted team workspace or a Team Cloud", async () => {
    expect(await suggested({ cloud: true })).toEqual([]);
    expect(await suggested({ cloud: false, team: true })).toEqual([]);
    expect(await suggested({})).toEqual([]);
  });
});

describe("the account a routine's checks read", () => {
  const several: Services = {
    gmail: { connected: true, accounts: [{ id: "ca_newest", status: "ACTIVE" }, { id: "ca_chosen", status: "ACTIVE" }, { id: "ca_expired", status: "EXPIRED" }] },
    googlecalendar: { connected: true, accounts: [{ id: "ca_cal", status: "ACTIVE" }] },
  };
  const gmailAccounts = (s: ReturnType<typeof setup>) => s.reads.flatMap((slug, index) => (slug.startsWith("GMAIL_") ? [s.accounts[index]] : []));

  it("reads the account chosen on the routine, not the newest", async () => {
    const s = setup({ services: several });
    const watch = s.routines().update(s.proactive.ensureWatch()!.id, { accounts: { gmail: "ca_chosen" } })!;
    expect(watch.accounts).toEqual({ gmail: "ca_chosen" });
    await s.proactive.checks.check(watch, { manual: true });
    expect(gmailAccounts(s).length).toBeGreaterThan(0);
    expect(new Set(gmailAccounts(s))).toEqual(new Set(["ca_chosen"]));
  });

  it("reads no other Gmail account when the chosen one is signed out or outside the bot's limit", async () => {
    const expired = setup({ services: several });
    const watch = expired.routines().update(expired.proactive.ensureWatch()!.id, { accounts: { gmail: "ca_expired" } })!;
    const result = await expired.proactive.checks.check(watch, { manual: true });
    expect(gmailAccounts(expired)).toEqual([]);
    expect(result.trouble).toContain("Reconnect it in Connected apps");
    const limited = setup({ services: several });
    const scopes: ConnectorScopes = { apps: { gmail: "read", googlecalendar: "read" }, accounts: { gmail: ["ca_newest"] } };
    limited.store.patchBot(limited.chief.id, { connectorScopes: scopes });
    const held = limited.routines().update(limited.proactive.ensureWatch()!.id, { accounts: { gmail: "ca_chosen" } })!;
    await limited.proactive.checks.check(held, { manual: true });
    expect(gmailAccounts(limited)).toEqual([]);
  });

  it("tells a checked run's call that names another account which account to name", () => {
    const s = setup({ services: several });
    const watch = s.proactive.ensureWatch()!;
    writeFileSync(join(s.dirOf(), "routine-checks.json"), JSON.stringify({ version: 1, routines: { [watch.id]: { pending: { "chk-1": { at: Date.now(), mail: [], prep: [], replies: [], accounts: { gmail: "ca_chosen" } } } } } }));
    const proactive = s.make();
    const run = { id: "r1", routineId: watch.id, threadId: "run-thread", checkKey: "chk-1" } as never;
    s.routines().runForThread = (threadId: string) => (threadId === "run-thread" ? run : null);
    expect(proactive.accountRefusal("run-thread", [{ slug: "GMAIL_FETCH_EMAILS", account: "ca_newest" }])).toBe('This routine reads one Gmail account. Name account id "ca_chosen" in the account field of every Gmail call.');
    expect(proactive.accountRefusal("run-thread", [{ slug: "GMAIL_FETCH_EMAILS" }])).toContain("ca_chosen");
    expect(proactive.accountRefusal("run-thread", [{ slug: "GMAIL_FETCH_EMAILS", account: "ca_chosen" }])).toBeNull();
    expect(proactive.accountRefusal("run-thread", [{ slug: "GOOGLECALENDAR_EVENTS_LIST" }])).toBeNull();
    expect(proactive.accountRefusal("another-thread", [{ slug: "GMAIL_FETCH_EMAILS" }])).toBeNull();
  });
});

describe("suggestions from the person's own chats", () => {
  const MINUTE = 60_000;
  // Midday tomorrow: what is written now is news, and the person has long been quiet.
  const midday = new Date().setUTCHours(36, 0, 0, 0);
  const saved = (dir: string) => join(dir, "suggestions.json");

  /** A chat with news, and an engine that answers nothing. */
  function withNews(more: { team?: boolean; frozen?: () => boolean; maintenance?: () => boolean; level?: "off" | "more" } = {}) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const asked: string[] = [];
    const reports = vi.fn(() => []);
    const generateText = vi.fn(async (prompt: string) => {
      asked.push(prompt);
      return '{"find": null, "dated": []}';
    });
    // The tests here share one store.
    const s: ReturnType<typeof setup> = setup({ team: more.team, frozen: more.frozen, maintenance: more.maintenance, configured: () => false, suggestions: {
      sleeps: false, level: () => more.level ?? "more", mayRead: (botId) => botId === s.chief.id, isOwner: () => true, anyBusy: () => false, reports,
      writer: () => ({ generateText }) as never, notes: () => "", memory: () => "", notify: () => {}, wrote: () => {}, now: () => midday,
    } });
    const { threadId } = s.chief;
    s.store.appendMessage(threadId, { role: "user", kind: "text", text: "I promised Dana the quote." });
    s.store.setTaskAskedAt(s.chief.id, threadId, Date.now());
    return { ...s, asked, reports, threadId };
  }

  it("are looked for once a minute, only between start and stop", async () => {
    const s = withNews();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(s.asked).toEqual([]);
    s.proactive.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]).toContain("I promised Dana the quote.");
    s.proactive.stop();
    s.store.appendMessage(s.threadId, { role: "user", kind: "text", text: "And the invoice." });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(s.asked).toHaveLength(1);
  });

  it("wait while the workspace is backed up or restored", async () => {
    let active = true;
    const s = withNews({ maintenance: () => active });
    s.proactive.start();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(s.asked).toEqual([]);
    expect(existsSync(saved(s.dirOf()))).toBe(false);
    active = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(s.asked).toHaveLength(1);
    s.proactive.stop();
  });

  it.each([["on a team's place", { team: true }], ["while the bots are moving", { frozen: () => true }], ["before the person asks for them", { level: "off" as const }]])("read nothing, make no call and keep no file %s", async (_where, more) => {
    const s = withNews(more);
    s.proactive.start();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await s.proactive.suggestions?.tick();
    expect(s.proactive.suggestions?.nextWakeAt() ?? null).toBeNull();
    s.proactive.stop();
    expect(s.asked).toEqual([]);
    expect(s.reports).not.toHaveBeenCalled();
    expect(existsSync(saved(s.dirOf()))).toBe(false);
    if ("team" in more) expect(s.proactive.suggestions).toBeNull();
  });

  it("never read the conversation of a run that only reads and drafts", async () => {
    const s = withNews();
    s.routines().create({ name: "Watch", prompt: "Watch.", botId: s.chief.id, schedule: { type: "interval", everyMinutes: 15, anchorAt: Date.now() + MINUTE }, access: "read-and-draft" });
    vi.spyOn(s.routines(), "runForThread").mockReturnValue({ access: "read-and-draft", threadId: s.threadId } as never);
    expect(s.proactive.fence.confines(s.threadId)).toBe(true);
    await s.proactive.suggestions!.tick();
    expect(s.asked).toEqual([]);
  });

  it("forget a deleted chat, and a deleted bot", () => {
    const s = withNews();
    const row = (botId: string, threadId: string) => ({ id: threadId, at: midday, botId, threadId, messageId: "m", instanceId: "claude", from: [], kind: "idea", summary: "A plan" });
    const scout = s.store.createBot({ name: "Scout" });
    const chat = s.store.createTask(scout.id, "The roof")!;
    writeFileSync(saved(s.dirOf()), JSON.stringify({ version: 1, looks: { day: "", count: 0 }, seen: {}, rows: [row(s.chief.id, s.threadId), row(scout.id, "scouts-first"), row(scout.id, chat.threadId)], dated: [] }));
    s.make();
    s.store.deleteTask(scout.id, chat.threadId);
    expect(readFileSync(saved(s.dirOf()), "utf8")).not.toContain(chat.threadId);
    expect(readFileSync(saved(s.dirOf()), "utf8")).toContain("scouts-first");
    s.store.deleteBot(scout.id);
    expect(readFileSync(saved(s.dirOf()), "utf8")).not.toContain(scout.id);
    expect(readFileSync(saved(s.dirOf()), "utf8")).toContain(s.threadId);
  });

  it("list the level saved, only where there are suggestions", () => {
    expect(withNews({ level: "off" }).proactive.suggestionStatus()).toEqual({ suggestions: "off" });
    expect(withNews({ team: true }).proactive.suggestionStatus()).toEqual({});
    // While the bots move nothing is looked for, and the saved level is still the person's.
    expect(withNews({ frozen: () => true }).proactive.suggestionStatus()).toEqual({ suggestions: "more" });
  });
});

describe("the apps bots watch", () => {
  const FILE = "app-watch.json";
  function watching(more: { team?: boolean; frozen?: () => boolean; maintenance?: () => boolean } = {}) {
    const changed = vi.fn();
    const s = setup({ ...more, configured: () => false, appWatch: {
      features: () => ({ appWatch: "on" }), personal: false, memoryBots: () => [], workingBots: () => s.store.bots, confinedWork: () => false, botApiThread: () => false, ownerOnlyThread: () => true,
      provenOwner: () => false, ownServer: () => ({ admin: null }), sessions: () => [], routines: () => null, ownersRoutine: () => true, botWorking: () => false, groupWorking: () => false,
      sideJobs: { text: () => null }, notify: () => {}, wrote: () => {}, appAllowed: () => true, watchesChanged: changed, turnedOn: () => {}, held: () => undefined, pressDraft: async () => ({ status: 200, body: { ok: true } }),
      connected: async () => ({ services: { gmail: { accounts: [{ id: "ca_1", status: "ACTIVE" }] } }, complete: true }),
    } });
    const thread = s.store.createTask(s.chief.id, "Offer")!.threadId;
    const send = async () => {
      const answer = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { id: "m1", threadId: "t1" } }) }] } };
      s.proactive.appWatch!.relayed(s.chief.id, thread, [{ slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "dana@x.com", subject: "Offer" } }], new TextEncoder().encode(JSON.stringify(answer)), 1);
      await vi.waitFor(() => { expect(s.proactive.appWatch!.wanted()).toHaveLength(1); });
    };
    return { ...s, changed, thread, send };
  }

  it("have a switch in the status only where bots can watch", () => {
    expect(watching().proactive.suggestionStatus()).toEqual({ appWatch: "on" });
    expect(watching({ team: true }).proactive.suggestionStatus()).toEqual({});
  });

  it("are watched by no engine on a team's place", () => {
    expect(watching({ team: true }).proactive.appWatch).toBeNull();
    expect(setup().proactive.appWatch).toBeNull();
  });

  it("have a message whose buttons do nothing on a team's place, and start no turn there", () => {
    const { proactive, store, chief, thread } = watching({ team: true });
    const { id } = store.appendMessage(thread, { role: "bot", kind: "text", text: "Dana says yes", watchCard: "c1" });
    const other = store.appendMessage(thread, { role: "bot", kind: "text", text: "Another card" });
    const press = (messageId: string, type = WATCH_SEND) => proactive.appWatchPress(chief, thread, messageId, { type, payload: { row: 0 } }, { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth);
    expect([press(id), press(other.id)]).toEqual(["handled", null]);
    const question = store.appendMessage(thread, { role: "bot", kind: "text", text: "Which address?", serverCard: true });
    expect([press(question.id, EMAIL_FROM), press(other.id, EMAIL_FROM)]).toEqual(["handled", null]);
  });

  it("are told of the emails the brief shows, so that no bot tells them again", async () => {
    const s = watching();
    const routine = s.routines().create({ name: "My day", prompt: "Check.", botId: s.chief.id, enabled: true, schedule: { type: "interval", everyMinutes: 15, anchorAt: 0 }, checks: ["mail"], access: "read-and-draft", deliver: "brief" });
    writeFileSync(join(s.dirOf(), "routine-checks.json"), JSON.stringify({ version: 1, routines: { [routine.id]: { accounts: { gmail: "ca_1" } } } }));
    const { brief, appWatch } = s.make();
    await brief.report({ routine, at: Date.now(), picked: [{ email: { id: "m9", threadId: "t9", at: Date.now(), from: "Dana <dana@x.com>", subject: "Offer", preview: "" }, why: "Due.", needsReply: true }] });
    expect(["m9", "m8"].map((itemId) => appWatch!.state.seen({ app: "gmail", itemId }))).toEqual([true, false]);
  });

  it("are told of a deleted chat and a deleted bot", async () => {
    const s = watching();
    await s.send();
    s.store.deleteTask(s.chief.id, s.thread);
    expect([s.proactive.appWatch!.wanted(), JSON.parse(readFileSync(join(s.dirOf(), FILE), "utf8")).followed]).toEqual([[], []]);
    const other = watching();
    await other.send();
    other.store.deleteBot(other.chief.id);
    expect(JSON.parse(readFileSync(join(other.dirOf(), FILE), "utf8")).followed).toEqual([]);
  });

  it.each([["on this place", {}, 1], ["not once the bots moved away", { frozen: () => true }, 0], ["not during a backup", { maintenance: () => true }, 0]])("are looked at once a minute %s", async (_when, more, ticks) => {
    const s = watching(more);
    await s.send();
    s.changed.mockClear();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    s.proactive.start();
    vi.advanceTimersByTime(60_000);
    s.proactive.stop();
    expect(s.changed).toHaveBeenCalledTimes(ticks);
  });
});

describe("an app its provider signed out", () => {
  const MINUTE = 60_000;
  const cards = (s: ReturnType<typeof setup>) => s.store.messagesFor(s.chief.threadId).filter((message) => message.connector);
  function world(more: { team?: boolean; maintenance?: () => boolean } = {}) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: Date.parse("2027-01-04T12:00:00Z") });
    const readers = new Set<(read: AccountsRead) => void>();
    const s = setup({ ...more, configured: () => false, onInventoryRead: (reader) => { readers.add(reader); return () => void readers.delete(reader); }, signedOut: {
      appName: async () => "Gmail", read: async () => {}, remove: async () => {}, calls: () => [], cards: { since: () => [], settle: () => {} }, ownChat: () => true, wrote: () => {}, gone: () => {},
      automations: () => ({ list: () => [{ id: "t1", name: "New email", botId: s.chief.id, enabled: true, app: "gmail", accountId: "ca_1" } as never], accountReplaced: async () => [] }),
    } });
    const listed = (status: string) => { for (const reader of readers) reader({ owner: "me", services: { gmail: { accounts: [{ id: "ca_1", status }] } }, complete: true, all: true }); };
    return { ...s, readers, listed };
  }

  it("is told once, in the chat of the bot that needs it, from a read anything made", async () => {
    const s = world();
    s.proactive.start();
    s.listed("ACTIVE");
    s.listed("EXPIRED");
    vi.advanceTimersByTime(MINUTE);
    await vi.waitFor(() => expect(cards(s)).toHaveLength(1));
    expect(cards(s)[0]!.connector).toMatchObject({ slug: "gmail", label: "Gmail", status: "required", signedOut: true });
    s.listed("EXPIRED");
    vi.advanceTimersByTime(MINUTE);
    await new Promise((resolve) => setTimeout(resolve, 20));
    s.proactive.stop();
    expect(cards(s)).toHaveLength(1);
  });

  it("is listened for from start until stop", () => {
    const s = world();
    expect(s.readers.size).toBe(0);
    s.proactive.start();
    expect(s.readers.size).toBe(1);
    s.proactive.stop();
    expect(s.readers.size).toBe(0);
  });

  it("is not told while the workspace is backed up or restored", async () => {
    let paused = false;
    const s = world({ maintenance: () => paused });
    s.proactive.start();
    s.listed("ACTIVE");
    s.listed("EXPIRED");
    paused = true;
    vi.advanceTimersByTime(MINUTE);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cards(s)).toEqual([]);
    paused = false;
    vi.advanceTimersByTime(MINUTE);
    await vi.waitFor(() => expect(cards(s)).toHaveLength(1));
    s.proactive.stop();
  });

  it.each([
    ["an account that worked", ["ACTIVE"], "Couldn't read Google Calendar. Reconnect it in Connected apps."],
    ["a sign-in nobody finished", ["INITIATED"], undefined],
    ["an account nobody here ever saw work", [], undefined],
  ])("is what the checks of an automation say of %s", async (_which, before, trouble) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const readers = new Set<(read: AccountsRead) => void>();
    let status = "EXPIRED";
    const connectedServices = async (): Promise<Services> => {
      const services = { googlecalendar: { connected: status === "ACTIVE", accounts: [{ id: "ca_cal", status }] } };
      for (const reader of readers) reader({ owner: "me", services, complete: true, all: true });
      return services;
    };
    const s = setup({ connectedServices, onInventoryRead: (reader) => { readers.add(reader); return () => void readers.delete(reader); }, signedOut: {
      appName: async () => "Google Calendar", read: async () => {}, remove: async () => {}, calls: () => [], cards: { since: () => [], settle: () => {} }, ownChat: () => true, wrote: () => {}, gone: () => {}, automations: () => null,
    } });
    s.proactive.start();
    const watch = s.proactive.ensureWatch()!;
    for (status of [...before, "EXPIRED"]) await connectedServices();
    expect((await s.proactive.checks.check(watch, { manual: true })).trouble).toBe(trouble);
    s.proactive.stop();
  });

  it("is nobody's to hear of on a team's place", () => {
    const s = world({ team: true });
    s.proactive.start();
    expect(s.proactive.signedOut).toBeNull();
    expect(s.readers.size).toBe(0);
  });
});
