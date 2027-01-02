import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SourceError, type AppAccounts, type CalendarEvent, type ConnectedReads, type EmailHeader, type ReadApp } from "../connected-reads.ts";
import type { NeedsYouItem } from "../../shared/today.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import { Store } from "../store.ts";
import { createBrief } from "./brief.ts";
import { CHECKS_FILE, createRoutineChecks, pickAccount, type AccountsHere, type CheckReport } from "./routine-checks.ts";
import { checkBackoffUntil } from "../routine-check-pacing.ts";

const MINUTE = 60_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(options: { fenced?: boolean; may?: (app: ReadApp) => boolean; connected?: Partial<Record<ReadApp, boolean | "pending">>; helpersAnswer?: boolean; /** How many Outlook emails one answer holds, when that is less than was asked for. */ outlookFits?: number;
  /** The accounts each app has here; without them the reads name none. */
  here?: { apps: Partial<Record<ReadApp, AccountsHere>> };
  /** What bots watch themselves, by account, and the emails they took. */
  watched?: Record<string, { since: number; done: number }>; taken?: Set<string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-checks-"));
  dirs.push(dir);
  let now = Date.parse("2026-10-22T08:00:00Z");
  const inbox: EmailHeader[] = [];
  const outlookInbox: EmailHeader[] = [];
  const events: CalendarEvent[] = [];
  const failing: Partial<Record<ReadApp, string>> = {};
  const several = new Set<ReadApp>();
  const calls: string[] = [];
  const runs: RoutineRun[] = [];
  const reports: CheckReport[] = [];
  const connected: Partial<Record<ReadApp, boolean | "pending">> = options.connected ?? { gmail: true, googlecalendar: true };
  const lookup: { looks: number; fails: boolean; changes: number; unset: boolean; startedAt: number | null } = { looks: 0, fails: false, changes: 0, unset: false, startedAt: null };
  /** The accounts each session was told to name. */
  const sessions: AppAccounts[] = [];
  /** The Gmail account each mail read named. */
  const mailAccounts: Array<string | undefined> = [];
  const held = new Map<string, Promise<void>>();
  const reads: ConnectedReads = {
    session: (_botId, named = {}) => ({
      async address() { await held.get(`address:${named.gmail}`); sessions.push(named); calls.push("address"); if (failing.gmail) throw new SourceError("gmail", failing.gmail, several.has("gmail")); return named.gmail ? `${named.gmail}@x.test` : "me@x.test"; },
      async events() { calls.push("events"); if (failing.googlecalendar) throw new SourceError("googlecalendar", failing.googlecalendar, several.has("googlecalendar")); return events; },
      async emails(since, limit) {
        await held.get(`emails:${named.gmail}`);
        calls.push("emails");
        mailAccounts.push(named.gmail);
        if (failing.gmail) throw new SourceError("gmail", failing.gmail, several.has("gmail"));
        const found = inbox.filter((email) => email.at >= since).sort((a, b) => b.at - a.at);
        return { emails: found.slice(0, limit), more: found.length > limit };
      },
      async outlookEmails(since, limit, until = Infinity) {
        calls.push("outlookEmails");
        if (failing.outlook) throw new SourceError("outlook", failing.outlook, several.has("outlook"));
        const found = outlookInbox.filter((email) => email.at >= since && email.at <= until).sort((a, b) => b.at - a.at), size = Math.min(limit, options.outlookFits ?? limit);
        return { emails: found.slice(0, size), more: found.length > size };
      },
      async message() { return null; },
      async thread() { return []; },
    }),
  };
  const sorted: Array<[string, number]> = [], helpers = { sort: false };
  const checks = createRoutineChecks({
    dataDir: dir, reads, now: () => now, mayRead: (_bot, app) => options.may?.(app) ?? true,
    look: async () => {
      lookup.looks += 1;
      if (lookup.fails) throw new Error("the connected-apps service did not answer");
      return lookup.unset ? null : { apps: { ...connected }, accounts: () => options.here?.apps ?? {} };
    },
    fenced: () => options.fenced ?? true,
    timeZone: () => "UTC", runs: () => runs, dismissedFrom: () => [], report: (report) => { reports.push(report); },
    sorted: (routineId, count) => sorted.push([routineId, count]), connectionChanges: () => lookup.changes, connectionStartedAt: () => lookup.startedAt,
    watched: (_app, accountId) => options.watched?.[accountId] ?? null, takenByWatch: (_app, id) => options.taken?.has(id) === true,
    inbox: { ready: () => options.helpersAnswer === false || helpers.sort, triage: async (batch) => (options.helpersAnswer === false ? null : { picks: batch.map(({ id }) => ({ id, why: "", needsReply: false })), unsorted: [] }) },
  });
  const routine = (extra: Partial<Routine> = {}): Routine => ({
    id: "watch", name: "Keep an eye on my day", prompt: "Check my day.", target: "bot", botId: "chief", runOn: "maus", enabled: true,
    schedule: { type: "interval", everyMinutes: 15, anchorAt: 0 }, durationMinutes: 30, nextRunAt: null, createdAt: now - 60 * MINUTE, updatedAt: 0,
    checks: ["calendar", "mail", "runs"], access: "read-and-draft", deliver: "brief", ...extra,
  });
  const mail = (id: string, agoMinutes: number): EmailHeader => {
    const email = { id, threadId: `t-${id}`, at: now - agoMinutes * MINUTE, from: `Sender ${id} <${id}@x.test>`, subject: `Subject ${id}`, preview: "hi" };
    inbox.push(email);
    return email;
  };
  const outlookMail = (id: string, agoMinutes: number): EmailHeader => {
    const email: EmailHeader = { id, threadId: `conv-${id}`, at: now - agoMinutes * MINUTE, from: `Sender ${id} <${id}@outlook.test>`, subject: `Outlook ${id}`, preview: "hello", app: "outlook" };
    outlookInbox.push(email);
    return email;
  };
  const meeting = (id: string, startsInMinutes: number): CalendarEvent => {
    const event: CalendarEvent = { id, title: id, start: now + startsInMinutes * MINUTE, end: now + (startsInMinutes + 30) * MINUTE, allDay: false, status: "confirmed", selfDeclined: false,
      attendees: [{ email: "me@x.test", self: true, organizer: true }, { email: "ada@x.test", self: false, organizer: false }], ownedCalendar: true };
    events.push(event);
    return event;
  };
  return { checks, routine, mail, outlookMail, meeting, failing, several, calls, runs, reports, inbox, outlookInbox, sorted, connected, lookup, helpers, sessions, mailAccounts, held, advance: (ms: number) => { now += ms; }, now: () => now, file: join(dir, CHECKS_FILE) };
}

const run = (key: string, status: RoutineRun["status"], deliver?: "brief"): RoutineRun => ({
  id: `run-${key}`, routineId: "watch", routineName: "Keep an eye on my day", target: "bot", botId: "chief", runOn: "maus", scheduledFor: 0,
  status, manual: false, checkKey: key, createdAt: 0, ...(deliver ? { deliver } : {}),
});

describe("a routine's checks", () => {
  it("nothing new means no run, and the brief still hears what needs no AI", async () => {
    const s = setup();
    const result = await s.checks.check(s.routine(), { manual: false });
    expect(result).toEqual({ read: ["calendar", "mail", "runs"] });
    expect(s.reports).toHaveLength(1);
    expect(s.reports[0]).toMatchObject({ meetings: [], clashes: [], remind: [], runs: [] });
  });

  it("reports only the sources it read: a calendar that is not connected or not allowed is left out", async () => {
    const off = setup({ connected: { gmail: true, googlecalendar: false } });
    expect(await off.checks.check(off.routine(), { manual: true })).toEqual({ read: ["mail", "runs"] });
    const barred = setup({ may: (app) => app !== "googlecalendar" });
    expect(await barred.checks.check(barred.routine({ checks: ["calendar", "mail"] }), { manual: true })).toEqual({ read: ["mail"] });
    const none = setup({ connected: {} });
    expect(await none.checks.check(none.routine({ checks: ["calendar", "mail"] }), { manual: true })).toEqual({});
  });

  it("new mail and a meeting to prepare become one run; its answer being kept moves the cursor", async () => {
    const s = setup();
    s.mail("a", 5);
    s.mail("b", 3);
    s.meeting("planning", 120);
    const result = await s.checks.check(s.routine(), { manual: false });
    expect(result.run?.key).toMatch(/^chk-/);
    expect(result.run!.prompt).toContain("id a · from Sender a <a@x.test>");
    expect(result.run!.prompt).toContain("title planning");
    expect(s.checks.items(result.run!.key)?.mail.map((email) => email.id)).toEqual(["b", "a"]);
    expect(await s.checks.check(s.routine(), { manual: false, hold: "running" })).toEqual({ wakeAt: expect.any(Number), read: ["calendar", "mail", "runs"] });
    s.checks.commit(result.run!.key);
    s.advance(15 * MINUTE);
    expect((await s.checks.check(s.routine(), { manual: false })).run).toBeUndefined();
    const saved = JSON.parse(readFileSync(s.file, "utf8")).routines.watch;
    expect(saved.judged).toEqual(["b", "a"]);
    expect(Object.values(saved.meetings as Record<string, { preppedAt?: number }>).map((one) => one.preppedAt)).toEqual([expect.any(Number)]);
    expect(JSON.stringify(saved)).not.toContain("Subject a");
  });

  it("a meeting its run's answer did not prepare is settled too, never handed out every tick", async () => {
    const s = setup();
    s.meeting("review", 150);
    const first = await s.checks.check(s.routine({ checks: ["calendar"] }), { manual: false });
    s.checks.commit(first.run!.key);
    s.advance(15 * MINUTE);
    expect((await s.checks.check(s.routine({ checks: ["calendar"] }), { manual: false })).run).toBeUndefined();
  });

  it("a run that fails gives its items back for the next check", async () => {
    const s = setup();
    s.mail("a", 5);
    const first = await s.checks.check(s.routine(), { manual: false });
    s.checks.settled(run(first.run!.key, "failed"));
    s.advance(15 * MINUTE);
    const again = await s.checks.check(s.routine(), { manual: false });
    expect(s.checks.items(again.run!.key)?.mail.map((email) => email.id)).toEqual(["a"]);
  });

  it.each(["pending", "partial", "unknown", "needs_input"] as const)("does not replay checked mail for an unresolved %s result", async businessResult => {
    const current = setup();
    current.mail("first", 5);
    const first = await current.checks.check(current.routine(), { manual: false });
    const outcome = { ...run(first.run!.key, "failed"), businessResult };
    current.runs.push(outcome);
    if (businessResult !== "unknown") current.checks.settled(outcome);
    expect(checkBackoffUntil(current.runs, "watch")).toBeNull();
    current.advance(15 * MINUTE);
    expect((await current.checks.check(current.routine(), { manual: false })).run).toBeUndefined();
    expect(current.checks.has("watch", "first")).toBe("settled");
  });

  it.each([["after the next check", false], ["while the next check reads", true]])("a run that fails %s still gives its items back", async (_when, reading) => {
    const s = setup(), watch = s.routine({ checks: ["mail"] });
    s.mail("a", 5);
    const first = await s.checks.check(watch, { manual: false });
    s.advance(15 * MINUTE);
    let read!: () => void;
    s.held.set("emails:undefined", new Promise((resolve) => { read = resolve; }));
    const next = s.checks.check(watch, { manual: false, hold: "running" });
    if (reading) s.checks.settled(run(first.run!.key, "failed"));
    read();
    await next;
    if (!reading) s.checks.settled(run(first.run!.key, "failed"));
    s.advance(15 * MINUTE);
    const again = await s.checks.check(watch, { manual: false });
    expect(again.run && s.checks.items(again.run.key)?.mail.map((email) => email.id)).toEqual(["a"]);
  });

  it("a run that fails gives its items back, also when their app was not connected at the check in between", async () => {
    const s = setup({ connected: { gmail: true, outlook: true } }), watch = s.routine({ checks: ["mail"] });
    s.mail("a", 5);
    const first = await s.checks.check(watch, { manual: false });
    s.advance(15 * MINUTE);
    s.connected.gmail = false;
    s.lookup.changes += 1;
    s.outlookMail("b", 1);
    s.helpers.sort = true;
    await s.checks.check(watch, { manual: false, hold: "running" });
    s.checks.settled(run(first.run!.key, "failed"));
    s.connected.gmail = true;
    s.lookup.changes += 1;
    s.advance(15 * MINUTE);
    await s.checks.check(watch, { manual: false });
    expect(s.reports.flatMap(({ picked = [] }) => picked.map(({ email }) => email.id))).toEqual(["b", "a"]);
  });

  it("a read that fails is trouble, never nothing new; it keeps the cursor and is not retried every tick", async () => {
    const s = setup();
    await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false });
    s.advance(15 * 60_000);
    s.mail("a", 5);
    s.failing.gmail = "Connected account is not ACTIVE";
    const result = await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false });
    expect(result).toEqual({ trouble: "Couldn't read Gmail. Reconnect it in Connected apps." });
    expect(s.reports.at(-1)!.trouble).toEqual([{ app: "gmail", signedOut: true }]);
    const reads = s.calls.length;
    s.advance(5 * MINUTE);
    await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false });
    expect(s.calls.length).toBe(reads);
    delete s.failing.gmail;
    s.advance(15 * MINUTE);
    expect((await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false })).run).toBeDefined();
  });

  it("a refused read of one of several accounts points to Connected apps, not a later try", async () => {
    const s = setup();
    s.mail("a", 5);
    s.several.add("gmail");
    s.failing.gmail = "Backend error 500";
    const result = await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false });
    expect(result).toEqual({ trouble: "Couldn't read Gmail. Several accounts are connected, so I read the newest one; check or reconnect it in Connected apps." });
    expect(s.reports.at(-1)!.trouble).toEqual([{ app: "gmail", signedOut: false, severalAccounts: true }]);
  });

  it("reads nothing from an app the bot may not use", async () => {
    const s = setup({ may: (app) => app !== "gmail" });
    s.mail("a", 5);
    await s.checks.check(s.routine(), { manual: false });
    expect(s.calls).toEqual(["events"]);
  });

  it("on an engine that cannot fence a read-and-draft run, sorts nothing but keeps the no-AI parts", async () => {
    const s = setup({ fenced: false });
    s.mail("a", 5);
    s.meeting("standup", 8);
    const result = await s.checks.check(s.routine(), { manual: false });
    expect(result.run).toBeUndefined();
    expect(result.read).toBeUndefined();
    expect(s.reports[0]).toMatchObject({ unfenced: true });
    expect(s.reports[0]!.remind!.map((event) => event.title)).toEqual(["standup"]);
  });

  it("on an engine that cannot fence, mail the helper models did not sort is not reported as read", async () => {
    const s = setup({ fenced: false, helpersAnswer: false });
    s.mail("a", 5);
    const result = await s.checks.check(s.routine(), { manual: true });
    expect(result.run).toBeUndefined();
    expect(result.read).toBeUndefined();
  });

  it("reports each reminder once, and names the next time a meeting needs it", async () => {
    const s = setup();
    s.meeting("soon", 8);
    const later = s.meeting("later", 6 * 60);
    const result = await s.checks.check(s.routine({ checks: ["calendar"] }), { manual: false, hold: "capped" });
    expect(s.reports[0]!.remind!.map((event) => event.title)).toEqual(["soon"]);
    expect(result.wakeAt).toBe(later.start - 4 * 60 * MINUTE);
    await s.checks.check(s.routine({ checks: ["calendar"] }), { manual: false, hold: "capped" });
    expect(s.reports[1]!.remind).toEqual([]);
  });

  it("other routines' finished runs go to the brief, once", async () => {
    const s = setup();
    s.runs.push({ ...run("x", "completed"), routineId: "other", checkKey: undefined, finishedAt: s.now() - MINUTE, output: "Done." });
    await s.checks.check(s.routine({ checks: ["runs"] }), { manual: false });
    expect(s.reports[0]!.runs!.map((one) => one.routineId)).toEqual(["other"]);
    s.advance(MINUTE);
    await s.checks.check(s.routine({ checks: ["runs"] }), { manual: false });
    expect(s.reports[1]!.runs).toEqual([]);
  });

  it("counts the emails a run sorted only once its answer is kept, and never a run that failed", async () => {
    const s = setup();
    s.mail("a", 5);
    s.mail("b", 6);
    const { run: first } = await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false });
    expect(s.sorted).toEqual([]);
    s.checks.release(first!.key);
    expect(s.sorted).toEqual([]);
    s.advance(MINUTE);
    const { run: second } = await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false });
    s.checks.commit(second!.key);
    expect(s.sorted).toEqual([["watch", 2]]);
  });

  it("a draft may answer only one of its run's threads, to that thread's sender, once", async () => {
    const s = setup();
    s.mail("a", 5);
    const { run: handed } = await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false });
    const key = handed!.key;
    expect(s.checks.mayDraft(key, "t-a", "a@x.test")).toBe(true);
    expect(s.checks.mayDraft(key, "t-a", "attacker@evil.test")).toBe(false);
    expect(s.checks.mayDraft(key, "t-other", "a@x.test")).toBe(false);
    s.checks.drafted(key, "t-a");
    expect(s.checks.mayDraft(key, "t-a", "a@x.test")).toBe(false);
    expect(s.checks.mayDraft("chk-unknown", "t-a", undefined)).toBe(false);
  });

  it("a routine of the person's own with checks keeps its items once its run completes", async () => {
    const s = setup();
    s.mail("a", 5);
    const own = s.routine({ deliver: undefined, access: undefined, checks: ["mail"] });
    const { run: handed } = await s.checks.check(own, { manual: false });
    expect(handed!.prompt).toContain("Since the last check");
    s.checks.settled(run(handed!.key, "completed"));
    s.advance(15 * MINUTE);
    expect((await s.checks.check(own, { manual: false })).run).toBeUndefined();
    expect(s.reports).toEqual([]);
  });

  it("reads Outlook emails when Outlook is connected without Gmail, and settles them once committed", async () => {
    const s = setup({ connected: { gmail: false, outlook: true, googlecalendar: false } });
    s.outlookMail("o1", 5);
    s.outlookMail("o2", 2);
    const result = await s.checks.check(s.routine(), { manual: true });
    expect(s.calls).toEqual(["outlookEmails"]);
    expect(result.run?.key).toMatch(/^chk-/);
    expect(result.run!.prompt).toContain("[Records from Outlook.");
    expect(result.run!.prompt).toContain("id o2 · from Sender o2 <o2@outlook.test>");
    expect(s.checks.items(result.run!.key)?.mail.map((email) => email.id)).toEqual(["o2", "o1"]);
    // A fenced run drafts only in Gmail, so an Outlook conversation is never a draft it may write.
    expect(s.checks.mayDraft(result.run!.key, "conv-o2", "o2@outlook.test")).toBe(false);
    s.checks.commit(result.run!.key);
    s.advance(15 * MINUTE);
    expect((await s.checks.check(s.routine(), { manual: true })).run).toBeUndefined();
  });

  it("does not go past Outlook mail that did not fit in the answer", async () => {
    const s = setup({ connected: { outlook: true }, outlookFits: 10 });
    for (let i = 1; i <= 15; i += 1) s.outlookMail(`o${i}`, i);
    const oldest = s.outlookInbox.at(-1)!.at;
    const { run: first } = await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false });
    s.checks.commit(first!.key);
    expect([s.reports.at(-1)!.waiting, JSON.parse(readFileSync(s.file, "utf8")).routines.watch.mailCursor < oldest]).toEqual([true, true]);
  });

  it("reads both Gmail and Outlook when both are connected, and keeps the cursor back if one fails", async () => {
    const s = setup({ connected: { gmail: true, outlook: true, googlecalendar: false } });
    s.mail("g1", 5);
    s.failing.outlook = "Connected account is not ACTIVE";
    const first = await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false });
    expect(first.run).toBeDefined();
    expect(first.trouble).toBe("Couldn't read Outlook. Reconnect it in Connected apps.");
    expect(s.reports.at(-1)!.trouble).toEqual([{ app: "outlook", signedOut: true }]);
    s.checks.commit(first.run!.key);
    // Outlook recovers on the next manual run; an email that arrived before the previous check is still read because the cursor stayed back.
    delete s.failing.outlook;
    s.outlookMail("o1", 4);
    s.advance(15 * MINUTE);
    const second = await s.checks.check(s.routine({ checks: ["mail"] }), { manual: true });
    expect(s.checks.items(second.run!.key)?.mail.map((email) => email.id)).toEqual(["o1"]);
  });
});

describe("the look at the connected apps", () => {
  it("found nothing connected: it stands for every routine that looked, and not past a clock set back", async () => {
    const s = setup({ connected: {} });
    const other = s.routine({ id: "other", checks: ["mail"] });
    for (const routine of [s.routine(), other]) await s.checks.check(routine, { manual: false });
    expect(s.lookup.looks).toBe(2);
    s.advance(45 * MINUTE);
    for (const routine of [s.routine(), other]) await s.checks.check(routine, { manual: false });
    expect(s.lookup.looks).toBe(2);
    s.advance(15 * MINUTE);
    for (const routine of [s.routine(), other]) await s.checks.check(routine, { manual: false });
    expect(s.lookup.looks).toBe(3);
    s.advance(-3 * 60 * MINUTE);
    await s.checks.check(s.routine(), { manual: false });
    expect(s.lookup.looks).toBe(4);
  });

  it("does not stand when a connection changed while it was under way", async () => {
    const s = setup({ connected: {} });
    const looking = s.checks.check(s.routine(), { manual: false });
    s.lookup.changes += 1;
    await looking;
    await s.checks.check(s.routine(), { manual: false });
    expect(s.lookup.looks).toBe(2);
  });
});

describe("sleepReads: what a routine's checks can find after a sleeping Cloud's sleep", () => {
  it("is unknown, so connected, until a check has looked up the connected apps", () => {
    const s = setup({ connected: {} });
    expect(s.checks.sleepReads(s.routine())).toBe("connected");
  });

  it("is unconnected with no mail or calendar app connected, the default routine's case", async () => {
    const s = setup({ connected: {} });
    await s.checks.check(s.routine(), { manual: false });
    expect(s.checks.sleepReads(s.routine())).toBe("unconnected");
  });

  it("is connected with mail connected, or calendar only, for a routine that checks it", async () => {
    const mail = setup({ connected: { gmail: true } });
    await mail.checks.check(mail.routine(), { manual: false });
    expect(mail.checks.sleepReads(mail.routine())).toBe("connected");
    expect(mail.checks.sleepReads(mail.routine({ checks: ["calendar", "runs"] }))).toBe("unconnected");
    const outlook = setup({ connected: { outlook: true } });
    await outlook.checks.check(outlook.routine(), { manual: false });
    expect(outlook.checks.sleepReads(outlook.routine({ checks: ["mail"] }))).toBe("connected");
    const calendar = setup({ connected: { googlecalendar: true } });
    await calendar.checks.check(calendar.routine(), { manual: false });
    expect(calendar.checks.sleepReads(calendar.routine())).toBe("connected");
    expect(calendar.checks.sleepReads(calendar.routine({ checks: ["mail", "runs"] }))).toBe("unconnected");
  });

  it("counts an app still being connected as connected for 30 minutes after a sign-in started here, though the check does not read it", async () => {
    const s = setup({ connected: { gmail: "pending" } });
    s.lookup.startedAt = s.now() - 10 * MINUTE;
    expect(await s.checks.check(s.routine({ checks: ["mail"] }), { manual: false })).toEqual({});
    expect(s.calls).toEqual([]);
    expect(s.checks.sleepReads(s.routine())).toBe("connected");
    s.advance(30 * MINUTE);
    expect(s.checks.sleepReads(s.routine())).toBe("unconnected");
  });

  it("counts a pending app as unconnected when no sign-in was started in this process, as after a restart", async () => {
    const s = setup({ connected: { gmail: "pending" } });
    await s.checks.check(s.routine(), { manual: false });
    expect(s.checks.sleepReads(s.routine())).toBe("unconnected");
  });

  it("is local or nothing when its bot may read no app it checks, and local for a routine that checks only runs", async () => {
    const barred = setup({ connected: { gmail: true, googlecalendar: true }, may: () => false });
    await barred.checks.check(barred.routine(), { manual: false });
    expect(barred.checks.sleepReads(barred.routine())).toBe("local");
    expect(barred.checks.sleepReads(barred.routine({ checks: ["calendar", "mail"] }))).toBe("nothing");
    const runsOnly = setup();
    expect(runsOnly.checks.sleepReads(runsOnly.routine({ checks: ["runs"] }))).toBe("local");
  });

  it("stays connected for a connected app whose reads fail, as before", async () => {
    const s = setup({ connected: { gmail: true } });
    s.failing.gmail = "401 unauthorized";
    await s.checks.check(s.routine(), { manual: false });
    expect(s.checks.sleepReads(s.routine())).toBe("connected");
  });

  it("a connection made while awake counts at once, and the next check settles it", async () => {
    const s = setup({ connected: {} });
    await s.checks.check(s.routine(), { manual: false });
    expect(s.checks.sleepReads(s.routine())).toBe("unconnected");
    s.lookup.changes += 1;
    expect(s.checks.sleepReads(s.routine())).toBe("connected");
    await s.checks.check(s.routine(), { manual: false });
    expect(s.checks.sleepReads(s.routine())).toBe("unconnected");
    s.connected.gmail = true;
    s.lookup.changes += 1;
    await s.checks.check(s.routine(), { manual: false });
    expect(s.checks.sleepReads(s.routine())).toBe("connected");
  });

  it("a lookup made before connected apps were set up here is never taken for nothing connected", async () => {
    const s = setup({ connected: { gmail: true } });
    s.lookup.unset = true;
    await s.checks.check(s.routine(), { manual: false });
    s.lookup.unset = false;
    expect(s.checks.sleepReads(s.routine())).toBe("connected");
  });

  it("a lookup that fails keeps the last one it knew", async () => {
    const s = setup({ connected: {} });
    await s.checks.check(s.routine(), { manual: false });
    s.lookup.fails = true;
    await s.checks.check(s.routine(), { manual: false });
    expect(s.checks.sleepReads(s.routine())).toBe("unconnected");
    const fresh = setup({ connected: {} });
    fresh.lookup.fails = true;
    await fresh.checks.check(fresh.routine(), { manual: false });
    expect(fresh.checks.sleepReads(fresh.routine())).toBe("connected");
  });
});

describe("the account each app's checks read", () => {
  const accounts = (active: string[], extra: Partial<AccountsHere> = {}): AccountsHere => ({ active, listed: [...active, ...(extra.listed ?? [])], ...(extra.allowed ? { allowed: extra.allowed } : {}) });
  const saved = (s: ReturnType<typeof setup>) => (JSON.parse(readFileSync(s.file, "utf8")) as { routines: Record<string, Record<string, unknown>> }).routines.watch!;

  it("picks the routine's choice, else the account read last, else the newest, and calls a choice it can't read refused", () => {
    expect(pickAccount(accounts(["b", "a"]), undefined, undefined)).toEqual({ id: "b", strict: true });
    expect(pickAccount(accounts(["b", "a"]), undefined, "a")).toEqual({ id: "a", strict: true });
    expect(pickAccount(accounts(["a"]), undefined, "a")).toEqual({ id: "a", strict: false });
    expect(pickAccount(accounts(["b"]), undefined, "a")).toEqual({ id: "b", strict: false });
    expect(pickAccount(accounts(["b", "a", "c"]), "c", "a")).toEqual({ id: "c", strict: true });
    expect(pickAccount(accounts(["b", "a"], { listed: ["c"] }), "c", "a")).toBe("refused");
    expect(pickAccount(accounts(["b", "a", "c"], { allowed: ["a"] }), "c", undefined)).toBe("refused");
    // A choice that names no account here came from elsewhere: it counts as none.
    expect(pickAccount(accounts(["b", "a"]), "elsewhere", undefined)).toEqual({ id: "b", strict: true });
    expect(pickAccount(accounts(["b", "a"], { allowed: ["a"] }), undefined, undefined)).toEqual({ id: "a", strict: true });
    expect(pickAccount(accounts([], { allowed: ["gone"] }), undefined, undefined)).toEqual({ id: "gone", strict: true });
    expect(pickAccount(accounts([]), undefined, undefined)).toBeUndefined();
    expect(pickAccount(null, "c", "a")).toEqual({ id: "c", strict: true });
    expect(pickAccount(null, undefined, "a")).toEqual({ id: "a", strict: true });
  });

  it("keeps reading the first account when more are connected or one is signed in again, and moves only once it is gone", async () => {
    const here = { apps: { gmail: accounts(["first"]), googlecalendar: accounts(["cal"]) } };
    const s = setup({ here });
    await s.checks.check(s.routine(), { manual: true });
    // One account: the read names it, but the routine's run is not held to it.
    expect(s.sessions.at(-1)).toEqual({ gmail: "first" });
    expect(saved(s)).toMatchObject({ accounts: { gmail: "first", googlecalendar: "cal" }, address: "first@x.test", addressAccount: "first" });
    expect(s.checks.inUse("watch")).toEqual({});
    here.apps.gmail = accounts(["newer", "newest-signed-in", "first"]);
    s.sessions.length = 0;
    const later = await s.checks.check(s.routine(), { manual: true });
    expect(later.read).toEqual(["calendar", "mail", "runs"]);
    // Still the same account, now named since the app has others; its address is not read again.
    expect(s.checks.inUse("watch")).toEqual({ gmail: "first" });
    expect(s.mailAccounts).toEqual(["first", "first"]);
    expect(s.sessions).toEqual([]);
    expect(saved(s)).toMatchObject({ accounts: { gmail: "first" }, address: "first@x.test", addressAccount: "first" });
    here.apps.gmail = accounts(["newer", "newest-signed-in"]);
    await s.checks.check(s.routine(), { manual: true });
    expect(s.sessions).toEqual([{ gmail: "newer" }]);
    expect(s.mailAccounts.at(-1)).toBe("newer");
    expect(saved(s)).toMatchObject({ accounts: { gmail: "newer" }, address: "newer@x.test", addressAccount: "newer" });
  });

  it("reads the routine's chosen account, hands it to the run, and tells the run to name it", async () => {
    const s = setup({ here: { apps: { gmail: accounts(["a", "b", "chosen"]), googlecalendar: accounts(["cal-a", "cal-b"]) } } });
    s.mail("m1", 5);
    const result = await s.checks.check(s.routine({ accounts: { gmail: "chosen" } }), { manual: true });
    expect(s.sessions).toEqual([{ gmail: "chosen", googlecalendar: "cal-a" }]);
    expect(saved(s)).toMatchObject({ address: "chosen@x.test", addressAccount: "chosen" });
    const key = result.run!.key;
    expect(s.checks.accountsOf(key)).toEqual({ gmail: "chosen", googlecalendar: "cal-a" });
    expect(result.run!.prompt).toContain('Gmail account id "chosen"');
    expect(result.run!.prompt).toContain('Google Calendar account id "cal-a"');
    expect(s.checks.accountsOf("chk-unknown")).toBeNull();
  });

  it("keeps the Gmail address a run read with its items when the routine moves to another account", async () => {
    const s = setup({ here: { apps: { gmail: accounts(["a", "b"]), googlecalendar: accounts(["cal"]) } } });
    s.mail("m1", 5);
    const first = await s.checks.check(s.routine({ accounts: { gmail: "a" } }), { manual: true });
    expect(s.checks.addressOf(first.run!.key)).toBe("a@x.test");
    await s.checks.check(s.routine({ accounts: { gmail: "b" } }), { manual: true });
    expect(saved(s)).toMatchObject({ address: "b@x.test", addressAccount: "b" });
    expect(s.checks.addressOf(first.run!.key)).toBe("a@x.test");
    expect(s.checks.addressOf("chk-unknown")).toBeUndefined();
  });

  it("names the only Gmail account in the read, so the run's address and mail are that account's", async () => {
    const s = setup({ here: { apps: { gmail: accounts(["a"]), googlecalendar: accounts(["cal"]) } } });
    s.mail("m1", 5);
    const result = await s.checks.check(s.routine(), { manual: true });
    expect(s.sessions).toEqual([{ gmail: "a" }]);
    expect(s.mailAccounts).toEqual(["a"]);
    expect(s.checks.addressOf(result.run!.key)).toBe("a@x.test");
    expect(s.checks.accountsOf(result.run!.key)).toBeNull();
  });

  it("keeps the Gmail address its own check read when another check of the routine overlaps it", async () => {
    const s = setup({ here: { apps: { gmail: accounts(["a", "b"]), googlecalendar: accounts(["cal"]) } } });
    s.mail("m1", 5);
    let answerA!: () => void, answerB!: () => void;
    s.held.set("address:a", new Promise((resolve) => { answerA = resolve; }));
    s.held.set("emails:b", new Promise((resolve) => { answerB = resolve; }));
    const checkA = s.checks.check(s.routine({ checks: ["calendar"], accounts: { gmail: "a" } }), { manual: false });
    const checkB = s.checks.check(s.routine({ accounts: { gmail: "b" } }), { manual: true });
    await vi.waitFor(() => expect(s.calls.filter((call) => call === "address")).toHaveLength(1));
    answerA();
    await checkA;
    answerB();
    const b = await checkB;
    expect(s.checks.addressOf(b.run!.key)).toBe("b@x.test");
  });

  it("never reads another account in place of a chosen one that is signed out or not the bot's to use", async () => {
    for (const apps of [
      { gmail: accounts(["a", "b"], { listed: ["chosen"] }), googlecalendar: accounts(["cal"]) },
      { gmail: accounts(["a", "chosen"], { allowed: ["a"] }), googlecalendar: accounts(["cal"]) },
    ]) {
      const s = setup({ here: { apps } });
      s.mail("m1", 5);
      const result = await s.checks.check(s.routine({ accounts: { gmail: "chosen" } }), { manual: true });
      expect(s.calls).not.toContain("emails");
      expect(s.calls).not.toContain("address");
      expect(result.run).toBeUndefined();
      expect(result.trouble).toContain("choose another account in the routine");
      expect(s.reports.at(-1)!.trouble).toEqual([{ app: "gmail", signedOut: true, chosen: true }]);
      expect(result.read).toEqual(["calendar", "runs"]);
    }
  });

  it("reads nothing when the look fails, and names the chosen account, or the remembered one, for the brief's own reads", async () => {
    const s = setup({ here: { apps: { gmail: accounts(["newest", "older"]), googlecalendar: accounts(["cal"]) } } });
    await s.checks.check(s.routine(), { manual: true });
    s.lookup.fails = true;
    s.calls.length = 0;
    const namedFor = async (routine: Routine) => {
      await s.checks.check(routine, { manual: true });
      expect(s.calls).toEqual([]);
      await s.reports.at(-1)!.session!.address();
      s.calls.length = 0;
      return s.sessions.at(-1);
    };
    expect(await namedFor(s.routine({ accounts: { gmail: "chosen" } }))).toMatchObject({ gmail: "chosen" });
    expect(await namedFor(s.routine())).toMatchObject({ gmail: "newest" });
  });

  it("holds a run only to the accounts of the apps its checks read", async () => {
    const s = setup({ here: { apps: { gmail: accounts(["newest", "older"]), googlecalendar: accounts(["cal-a", "cal-b"]) } } });
    s.meeting("planning", 120);
    const result = await s.checks.check(s.routine({ checks: ["calendar"], deliver: undefined, access: undefined }), { manual: true });
    expect(s.checks.accountsOf(result.run!.key)).toEqual({ googlecalendar: "cal-a" });
    expect(result.run!.prompt).not.toContain("Gmail account id");
    expect(result.run!.prompt).toContain('Google Calendar account id "cal-a"');
  });

  it("keeps a chosen account it can't read on the run and the brief, so their calls fail rather than read another", async () => {
    const s = setup({ here: { apps: { gmail: accounts(["a", "b"], { listed: ["chosen"] }), googlecalendar: accounts(["cal"]) } } });
    s.meeting("planning", 120);
    const result = await s.checks.check(s.routine({ accounts: { gmail: "chosen" } }), { manual: true });
    expect(s.calls).not.toContain("emails");
    expect(s.checks.accountsOf(result.run!.key)).toEqual({ gmail: "chosen" });
    expect(result.run!.prompt).toContain('Gmail account id "chosen"');
    expect(s.checks.inUse("watch")).toEqual({ gmail: "chosen" });
  });

  it("lets a run's calls name an account by its alias", async () => {
    const s = setup({ here: { apps: { gmail: { ...accounts(["a", "b"]), aliases: { b: "Sales" } }, googlecalendar: accounts(["cal"]) } } });
    s.mail("m1", 5);
    const result = await s.checks.check(s.routine({ accounts: { gmail: "b" } }), { manual: true });
    expect(s.checks.aliasesOf(result.run!.key)).toEqual({ gmail: "Sales" });
  });

  it("names no account while the connected apps list none, whatever the routine chose", async () => {
    const s = setup();
    await s.checks.check(s.routine({ accounts: { gmail: "chosen" } }), { manual: true });
    expect(s.sessions).toEqual([{}]);
    expect(saved(s)).not.toHaveProperty("accounts");
  });
});

describe("an app that is signed out", () => {
  const GMAIL = { app: "gmail", signedOut: true, ended: true }, OUTLOOK = { app: "outlook", signedOut: true, ended: true };
  const on = (...active: string[]): AccountsHere => ({ active, listed: active });
  const out = (signedOut: string[], active: string[] = [], allowed?: string[]): AccountsHere => ({ active, listed: [...active, ...signedOut], signedOut, worked: signedOut, ...(allowed ? { allowed } : {}) });
  /** As above, where nothing tells whether they ever worked. */
  const unproven = (signedOut: string[]): AccountsHere => ({ active: [], listed: signedOut, signedOut });
  /** What the connected apps are now, as the next look finds them. */
  const now = (s: ReturnType<typeof setup>, here: { apps: Partial<Record<ReadApp, AccountsHere>> }, apps: Partial<Record<ReadApp, AccountsHere>>, pending: ReadApp[] = []) => {
    here.apps = apps;
    for (const app of ["gmail", "outlook", "googlecalendar"] as const) s.connected[app] = apps[app]?.active.length ? true : pending.includes(app) ? "pending" : false;
    s.lookup.changes += 1;
    s.calls.length = 0;
  };
  /** A routine that checks the mail, with `before` connected while it read for the first time and `after` from then on. */
  const since = async (before: Partial<Record<ReadApp, AccountsHere>> | null, after: Partial<Record<ReadApp, AccountsHere>>, options: { pending?: ReadApp[]; routine?: Partial<Routine>; may?: (app: ReadApp) => boolean } = {}) => {
    const here = { apps: {} }, s = setup({ here, connected: {}, ...(options.may ? { may: options.may } : {}) }), watch = s.routine({ checks: ["mail"], ...options.routine });
    if (before) {
      now(s, here, before);
      await s.checks.check(watch, { manual: false });
      s.advance(15 * MINUTE);
    }
    now(s, here, after, options.pending);
    return { ...s, here, watch };
  };
  const ids = (s: { checks: ReturnType<typeof setup>["checks"] }, result: { run?: { key: string } }) => (result.run ? s.checks.items(result.run.key)!.mail.map((email) => email.id) : []);

  const RECONNECT = "Reconnect it in Connected apps.", CHOSEN = "The account this routine reads isn't connected, or its bot may not use it. Reconnect it in Connected apps, or choose another account in the routine.";
  it.each<[when: string, found: () => ReturnType<typeof since>, trouble: unknown[], sentence: string, asked: string[]]>([
    ["its chosen account is", () => since(null, { gmail: out(["chosen"]) }, { routine: { accounts: { gmail: "chosen" } } }), [{ ...GMAIL, chosen: true }], `Couldn't read Gmail. ${CHOSEN}`, []],
    ["its chosen account is, though another one works", () => since(null, { gmail: out(["chosen"], ["b"]) }, { routine: { accounts: { gmail: "chosen" } } }), [{ ...GMAIL, chosen: true }], `Couldn't read Gmail. ${CHOSEN}`, []],
    ["the account it read last is", () => since({ gmail: on("a") }, { gmail: out(["a"]) }), [GMAIL], `Couldn't read Gmail. ${RECONNECT}`, []],
    ["the account it read last is, though its other mail app works", () => since({ gmail: on("a"), outlook: on("o") }, { gmail: out(["a"]), outlook: on("o") }), [GMAIL], `Couldn't read Gmail. ${RECONNECT}`, ["outlookEmails"]],
    ["the only account its bot may use is, though another one works", () => since({ gmail: on("a") }, { gmail: out(["a"], ["b"], ["a"]) }), [GMAIL], `Couldn't read Gmail. ${RECONNECT}`, []],
    ["the account it read last is, though nothing else tells that it worked", () => since({ gmail: on("a") }, { gmail: unproven(["a"]) }), [GMAIL], `Couldn't read Gmail. ${RECONNECT}`, []],
    ["the only mail app is, before its first check", () => since(null, { gmail: out(["a"]) }), [GMAIL], `Couldn't read Gmail. ${RECONNECT}`, []],
    ["both mail apps are", () => since(null, { gmail: out(["a"]), outlook: out(["o"]) }), [GMAIL, OUTLOOK], `Couldn't read Gmail or Outlook. ${RECONNECT}`, []],
    ["the calendar is", () => since(null, { gmail: on("a"), googlecalendar: out(["cal"]) }, { routine: { checks: ["calendar", "mail"] } }), [{ app: "googlecalendar", signedOut: true, ended: true }], `Couldn't read Google Calendar. ${RECONNECT}`, ["address", "emails"]],
  ])("is told when %s, and asked for nothing", async (_when, found, trouble, sentence, asked) => {
    const s = await found();
    const result = await s.checks.check(s.watch, { manual: false });
    expect(result.trouble).toBe(sentence);
    expect(result.run).toBeUndefined();
    expect(s.reports.at(-1)!.trouble).toEqual(trouble);
    expect(s.calls).toEqual(asked);
  });

  it.each<[when: string, found: () => ReturnType<typeof since>, read: string[]]>([
    ["it was never connected", () => since(null, {}), []],
    ["a sign-in to it was never finished", () => since(null, { gmail: unproven(["a"]) }), []],
    ["it is being connected again", () => since({ gmail: on("a") }, { gmail: out(["a"]) }, { pending: ["gmail"] }), []],
    ["another mail app is being connected", () => since(null, { outlook: out(["o"]) }, { pending: ["gmail"] }), []],
    ["another mail app works and it was never read", () => since({ gmail: on("a") }, { gmail: on("a"), outlook: out(["o"]) }), ["mail"]],
    ["another account of it took its place", () => since({ gmail: on("a") }, { gmail: out(["a"], ["b"]) }), ["mail"]],
    ["it is an account its bot may not use", () => since(null, { gmail: out(["a"], [], ["other"]) }), []],
    ["its bot may not read it", () => since({ gmail: on("a") }, { gmail: out(["a"]) }, { may: () => false }), []],
    ["the routine does not check it", () => since(null, { gmail: out(["a"]), googlecalendar: on("cal") }, { routine: { checks: ["calendar"] } }), ["calendar"]],
  ])("is left alone when %s", async (_when, found, read) => {
    const s = await found();
    expect(await s.checks.check(s.watch, { manual: false })).toEqual(read.length ? { read } : {});
    expect(s.reports.at(-1)).not.toHaveProperty("trouble");
  });

  it("is told at every check, also from the look that was kept, with no request and no log line", async () => {
    const s = await since({ gmail: on("a") }, { gmail: out(["a"]) }), warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const looks = s.lookup.looks;
    for (let checks = 1; checks <= 4; checks += 1) {
      expect(await s.checks.check(s.watch, { manual: false })).toEqual({ trouble: "Couldn't read Gmail. Reconnect it in Connected apps." });
      expect(s.reports.at(-1)!.trouble).toEqual([GMAIL]);
      s.advance(15 * MINUTE);
    }
    expect(s.lookup.looks - looks).toBeLessThan(4);
    expect(s.calls).toEqual([]);
    expect(warned).not.toHaveBeenCalled();
    warned.mockRestore();
  });

  it("is a line in a brief that is there for something else, and no reason for one: it has a message of its own", async () => {
    const s = await since({ gmail: on("a") }, { gmail: out(["a"]) }), needsYou: NeedsYouItem[] = [];
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" })), { id, threadId } = store.createBot({ name: "Chief" }), told: string[] = [];
    store.setChiefOfStaff(id);
    const brief = createBrief({
      store, dataDir: dirname(s.file), now: s.now, hosted: false, watching: () => true, mainThread: () => threadId, threadBusy: () => false, notify: (_bot, _thread, line) => told.push(line),
      runs: () => [], needsYou: () => needsYou, engineName: () => "Claude", hostTimeZone: () => "UTC", language: () => undefined, session: () => null,
      address: () => undefined, addressOf: () => undefined, failRun: () => {}, keep: () => {}, items: () => null,
    });
    await brief.active("desktop", "UTC");
    const cards = () => store.messagesFor(threadId).filter((message) => message.serverCard);
    const check = async () => {
      await s.checks.check(s.watch, { manual: false });
      await brief.report(s.reports.at(-1)!);
      s.advance(8 * 60 * MINUTE);
    };
    for (let checks = 0; checks < 9; checks += 1) await check();
    expect([cards(), told]).toEqual([[], []]);
    needsYou.push({ kind: "signed-out", id: "sign-in", at: 0, instanceId: "claude", botIds: [] });
    await check();
    expect(cards()).toHaveLength(1);
    expect(JSON.stringify(cards()[0]!.widget!.root).match(/Reconnect Gmail in Connected apps\./g)).toHaveLength(1);
    expect(told).toHaveLength(1);
  });

  it("does not hold back the mail of the other mail app, and has its own read from where it stopped", async () => {
    const both = { gmail: on("g"), outlook: on("o") };
    const s = await since(both, { ...both, outlook: out(["o"]) });
    const kept = () => (JSON.parse(readFileSync(s.file, "utf8")) as { routines: { watch: { mailCursor: number; handed?: object } } }).routines.watch;
    const stopped = kept().mailCursor;
    for (let checks = 0; checks < 3; checks += 1) {
      await s.checks.check(s.watch, { manual: false });
      expect(kept().mailCursor).toBe(s.now());
      s.advance(15 * MINUTE);
    }
    expect(kept().handed).toEqual({ outlook: stopped });
  });

  it("has its mail from that time read once the person reconnects it, and no mail twice", async () => {
    for (const outlook of [false, true]) {
      const works = outlook ? { outlook: on("o") } : {};
      const s = await since({ gmail: on("a"), ...works }, { gmail: on("a"), ...works });
      s.mail("before", 1);
      const first = await s.checks.check(s.watch, { manual: false });
      s.checks.commit(first.run!.key);
      now(s, s.here, { gmail: out(["a"]), ...works });
      for (let checks = 0; checks < 3; checks += 1) {
        s.advance(15 * MINUTE);
        s.mail(`missed-${checks}`, 1);
        expect((await s.checks.check(s.watch, { manual: false })).run).toBeUndefined();
      }
      now(s, s.here, { gmail: on("a-again"), ...works });
      s.checks.accountReplaced("gmail", "a", "a-again");
      s.advance(MINUTE);
      const after = await s.checks.check(s.watch, { manual: false });
      expect(after.trouble).toBeUndefined();
      expect(ids(s, after).sort()).toEqual(["missed-0", "missed-1", "missed-2"]);
    }
  });

  it.each(["a", "a-again"])("is read at the first check after the person reconnects it as %s, whatever failed before", async (account) => {
    const s = await since({ gmail: on("a") }, { gmail: on("a") });
    s.failing.gmail = "Connected account is not ACTIVE";
    for (let checks = 0; checks < 4; checks += 1) {
      await s.checks.check(s.watch, { manual: false });
      s.advance(2 * 60 * MINUTE);
    }
    await s.checks.check(s.watch, { manual: false });
    if (account === "a") {
      now(s, s.here, { gmail: out(["a"]) });
      await s.checks.check(s.watch, { manual: false });
    }
    delete s.failing.gmail;
    now(s, s.here, { gmail: on(account) });
    if (account !== "a") s.checks.accountReplaced("gmail", "a", account);
    s.advance(MINUTE);
    expect(await s.checks.check(s.watch, { manual: false })).toEqual({ read: ["mail"] });
  });

  it("is read at the next check after the person reconnects it on another device", async () => {
    const s = await since({ gmail: on("a") }, { gmail: out(["a"]) });
    for (let checks = 0; checks < 2; checks += 1) {
      await s.checks.check(s.watch, { manual: false });
      s.advance(15 * MINUTE);
    }
    now(s, s.here, { gmail: on("a-again") });
    s.lookup.changes -= 1;
    s.checks.accountReplaced("gmail", "a", "a-again");
    expect(await s.checks.check(s.watch, { manual: false })).toEqual({ read: ["mail"] });
  });

  it("has the person's address read again after they reconnect it, as it may be another mailbox", async () => {
    const s = await since({ gmail: on("a") }, { gmail: on("a") });
    expect(s.checks.address()).toBe("a@x.test");
    now(s, s.here, { gmail: on("b") });
    s.checks.accountReplaced("gmail", "a", "b");
    await s.checks.check(s.watch, { manual: false });
    expect(s.checks.address()).toBe("b@x.test");
  });

  it("goes on under its new account: what was read as the old one, and what a run still holds, name the new one", async () => {
    const s = await since(null, { gmail: on("a", "other"), googlecalendar: on("cal") });
    s.mail("m1", 5);
    const held = await s.checks.check(s.watch, { manual: false });
    expect(s.checks.accountsOf(held.run!.key)).toEqual({ gmail: "a" });
    s.checks.accountReplaced("googlecalendar", "a", "a-again");
    s.checks.accountReplaced("gmail", "unknown", "a-again");
    expect(s.checks.readAs("watch", "gmail")).toBe("a");
    s.checks.accountReplaced("gmail", "a", "a-again");
    expect(s.checks.readAs("watch", "gmail")).toBe("a-again");
    expect(s.checks.inUse("watch")).toEqual({ gmail: "a-again" });
    expect(s.checks.accountsOf(held.run!.key)).toEqual({ gmail: "a-again" });
    expect(readFileSync(s.file, "utf8")).not.toContain('"gmail":"a"');
    now(s, s.here, { gmail: on("other", "a-again") });
    s.advance(15 * MINUTE);
    await s.checks.check(s.watch, { manual: false, hold: "running" });
    expect(s.mailAccounts.at(-1)).toBe("a-again");
  });

  it("is still to go on under its new account until that is saved", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await since({ gmail: on("a") }, { gmail: on("a") });
    rmSync(s.file);
    mkdirSync(join(s.file, "in its place"), { recursive: true });
    for (let tries = 0; tries < 2; tries += 1) expect(() => s.checks.accountReplaced("gmail", "a", "a-again")).toThrow("not saved");
    rmSync(s.file, { recursive: true });
    s.checks.accountReplaced("gmail", "a", "a-again");
    expect(readFileSync(s.file, "utf8")).toContain('"gmail":"a-again"');
    expect(readFileSync(s.file, "utf8")).not.toContain('"gmail":"a"');
  });
});

describe("an inbox a bot watches itself", () => {
  const START = Date.parse("2026-10-22T08:00:00Z"), at = (minutes: number) => START + minutes * MINUTE;
  const both = { gmail: { active: ["g1"], listed: ["g1"] }, outlook: { active: ["o1"], listed: ["o1"] } };
  function watched(apps: Partial<Record<ReadApp, boolean>> = { gmail: true, googlecalendar: true }) {
    const world = { watched: {} as Record<string, { since: number; done: number }>, taken: new Set<string>() };
    const s = setup({ ...world, connected: apps, here: { apps: both } });
    let runs = 0;
    /** The next check, 15 minutes on, and the emails its run was given and settled. */
    const next = async (extra: Partial<Routine> = {}) => {
      s.advance(15 * MINUTE);
      s.calls.length = 0;
      const { run: found } = await s.checks.check(s.routine(extra), { manual: false });
      const ids = found ? s.checks.items(found.key)!.mail.map((email) => email.id) : [];
      if (found) { runs += 1; s.checks.commit(found.key); }
      return ids;
    };
    return { ...s, ...world, next, runs: () => runs };
  }

  it("is skipped, and the meetings are kept", async () => {
    const s = watched();
    await s.next();
    s.watched.g1 = { since: at(15), done: at(15) };
    s.mail("theirs", -5);
    s.meeting("planning", 200);
    expect(await s.next()).toEqual([]);
    expect(s.calls).toEqual(["events"]);
    expect(s.reports.at(-1)!.meetings).toHaveLength(1);
  });

  it("hands over without an email told twice or by nobody, both ways", async () => {
    const s = watched();
    await s.next();
    s.mail("before", -1);
    s.watched.g1 = { since: at(20), done: at(20) };
    s.mail("theirs", -6);
    expect(await s.next()).toEqual(["before"]);
    expect(await s.next()).toEqual([]);
    expect(s.calls).toEqual(["events"]);
    // The bot told one, and was stopped before it told the other.
    s.mail("told", -1);
    s.mail("waited", -2);
    s.watched.g1 = { since: at(20), done: at(40) };
    await s.next();
    for (const id of ["theirs", "told"]) s.taken.add(id);
    delete s.watched.g1;
    s.mail("after", -1);
    expect(await s.next()).toEqual(["after", "waited"]);
    expect(await s.next()).toEqual([]);
    expect(await s.next()).toEqual([]);
    expect(JSON.parse(readFileSync(s.file, "utf8")).routines.watch.handed ?? {}).toEqual({});
  });

  it("does not hold up the other mail app, nor lose what that one's reads passed over", async () => {
    const s = watched({ gmail: true, outlook: true });
    await s.next();
    s.watched.g1 = { since: at(15), done: at(15) };
    s.outlookMail("other", -5);
    expect(await s.next()).toEqual(["other"]);
    await s.next();
    s.mail("missed", 2);
    delete s.watched.g1;
    expect(await s.next()).toEqual(["missed"]);
  });

  it("is read back to one a bot let go of, however many came since, in Outlook too", async () => {
    const s = watched({ outlook: true });
    await s.next();
    const kept = s.outlookMail("kept", 0);
    s.taken.add("kept");
    s.watched.o1 = { since: Infinity, done: kept.at };
    for (let i = 0; i < 12; i += 1) {
      for (let one = 0; one < 20; one += 1) s.outlookMail(`new ${i} ${one}`, one / 10 - 5);
      expect(await s.next()).toHaveLength(20);
      expect([s.reports.at(-1)!.waiting, s.calls]).toEqual([undefined, ["outlookEmails"]]);
    }
    s.taken.clear();
    delete s.watched.o1;
    expect(await s.next()).toEqual(["kept"]);
    expect(await s.next()).toEqual([]);
    expect([s.calls, JSON.parse(readFileSync(s.file, "utf8")).routines.watch.handed ?? {}]).toEqual([["outlookEmails"], {}]);
  });

  it("is still read by a routine the person made for their mail", async () => {
    const s = watched();
    s.watched.g1 = { since: at(0), done: at(0) };
    s.mail("theirs", -5);
    expect(await s.next({ deliver: undefined })).toEqual(["theirs"]);
  });

  it("knows which emails it has, so that a bot that begins again does not tell them too", async () => {
    const s = watched();
    s.mail("sorted", -5);
    await s.next();
    s.mail("given", -1);
    s.advance(15 * MINUTE);
    await s.checks.check(s.routine(), { manual: false });
    expect(["sorted", "given", "new"].map((id) => s.checks.has("watch", id))).toEqual(["settled", "held", undefined]);
  });
});
