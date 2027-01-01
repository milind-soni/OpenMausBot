// The engine and the inbox check on one mailbox: whatever becomes of a watch, one of the two tells each email, once.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectedReads, EmailHeader, MailApp } from "../connected-reads.ts";
import { CHECKS_FILE, createRoutineChecks, type CheckReport } from "../host/routine-checks.ts";
import type { Routine } from "../routines.ts";
import { listenerFor } from "./sift.ts";
import { at, ME, world, type Mail, type World } from "./testing/world.ts";

const ROUTINE = { id: "brief", name: "My day", prompt: "Check my day.", target: "bot", botId: "chief", checks: ["mail"], access: "read-and-draft", deliver: "brief", createdAt: 0 } as unknown as Routine;
let w: World, checks: ReturnType<typeof createRoutineChecks>;
const reports: CheckReport[] = [];
let inbox: Mail[], told: string[], helpers: boolean, whileReading: () => unknown, whileSorting: (batch: readonly { id: string }[]) => unknown;
/** Where the mailbox is; Outlook has no events. */
let app: MailApp = "gmail";
/** Its id at the service now. */
let account = "ca_1";

/** The brief shows these emails. */
function tells(emails: readonly EmailHeader[]): void {
  told.push(...emails.map(({ subject }) => subject));
  for (const email of emails) w.engine.told(app, account, email);
}
/** A run is over. */
function settles(key: string, works = true): void {
  if (!works) return checks.release(key);
  const { mail: given } = checks.items(key)!;
  checks.commit(key);
  tells(given);
}
/** `alone`: as before bots could watch anything. */
function load(alone = false): void {
  async function emails(since: number, limit: number, until = Infinity) {
    whileReading();
    const found = inbox.filter((one) => one.at >= since && one.at <= until).sort((a, b) => b.at - a.at).map((one): EmailHeader => ({ id: one.id, threadId: one.threadId, at: one.at, from: one.from, subject: one.subject, preview: "", ...(app === "outlook" ? { app } : {}) }));
    return { emails: found.slice(0, limit), more: found.length > limit };
  }
  const reads = { session: () => ({ address: async () => ME, emails, outlookEmails: emails }) } as unknown as ConnectedReads;
  checks = createRoutineChecks({
    dataDir: w.dir, reads, mayRead: () => true, fenced: () => true, timeZone: () => w.zone, runs: () => [], dismissedFrom: () => [],
    async look() {
      const active = (w.connected[app] ?? []).map((one) => one.id);
      if (!alone) await w.engine.goOn();
      return { apps: { [app]: active.length > 0 }, accounts: () => ({ [app]: { active, listed: active } }) };
    },
    report: (report) => { reports.push(report); tells((report.picked ?? []).map(({ email }) => email)); },
    ...(alone ? {} : { watched: (app, accountId) => w.engine.watched(app, accountId), takenByWatch: (app, itemId) => w.engine.state.seen({ app, itemId }), toFollower: (app, accountId, emails) => w.engine.toFollower(app, accountId, emails) }),
    inbox: { ready: () => helpers, triage: async (batch) => { await whileSorting(batch); return { picks: batch.filter(({ subject }) => subject !== "Dull").map(({ id }) => ({ id, why: "", needsReply: false })), unsorted: [] }; } },
  });
  w.elsewhere = (id) => checks.has("brief", id);
}
/** The inbox check at this time; without the helper models, a run is given what it found, and settles it. */
async function check(local: string): Promise<void> {
  await w.until(local);
  const { run } = await checks.check(ROUTINE, { manual: false });
  if (run) settles(run.key);
}
/** The same, but its run goes on: the key of it. */
async function given(local: string): Promise<string> {
  await w.until(local);
  return (await checks.check(ROUTINE, { manual: false })).run!.key;
}
const mail = (subject: string, more: Partial<Mail> = {}) => { const one = w.mail(subject, more, account); inbox.push(one); return one; };
const byBot = () => w.allSaid().filter((one) => /Untold|Held/.test(one));

beforeEach(() => {
  w = world({ start: "08:00" });
  [inbox, told, helpers, whileReading, whileSorting, reports.length] = [[], [], true, () => {}, () => {}, 0];
  [app, account] = ["gmail", "ca_1"];
  w.bot("mailer");
  load();
});
afterEach(() => { w.end(); });

const ends: Record<string, () => void> = {
  "is stopped": () => { w.engine.stop("w-mailer-ca_1"); },
  "ends with the setting switched off": () => { w.on = false; },
  "goes with its bot": () => { w.remove("mailer"); },
};
const lose = () => { vi.spyOn(console, "warn").mockImplementation(() => {}); w.down.add("ca_1"); w.engine.lost("ca_1"); };
const cases = Object.keys(ends).flatMap((end) => [[end, "", ""], [end, "after a restart", ""], [end, "", "and a run sorts the mail"]] as const);

describe("an email no bot was told of when its watch ends", () => {
  async function untold(end: () => void, restart: string, run: string): Promise<void> {
    helpers = !run;
    await check("08:00");
    await w.until("08:10");
    w.watcher();
    await w.until("08:12");
    mail("Untold");
    await w.until("08:14");
    // Something for a run to settle.
    mail("Before", { at: at("08:05") });
    await check("08:15");
    expect(told).toEqual(["Before"]);
    await w.until("08:20");
    if (restart) { w.restart(); load(); }
    end();
    await check("08:30");
    await check("08:45");
    expect([told, byBot()]).toEqual([["Before", "Untold"], []]);
  }
  it.each(cases)("is told by the inbox check when it %s %s %s", (end, restart, run) => untold(ends[end]!, restart, run));
  it("is told by the inbox check when its account is lost", () => untold(lose, "", ""));
});

describe("an email its bot holds and cannot tell", () => {
  async function held(cannot: () => void, end: () => void, restart: string, run: string): Promise<void> {
    helpers = !run;
    w.verdict = () => "roundup";
    await check("08:00");
    w.watcher();
    await w.until("08:32");
    w.event(mail("Held"));
    await check("08:35");
    cannot();
    await w.until("08:38");
    mail("New");
    await check("08:40");
    expect(told).toEqual(["New"]);
    if (restart) { w.restart(); load(); }
    await w.until("08:42");
    end();
    await check("08:45");
    await check("09:05");
    expect([told, byBot()]).toEqual([["New", "Held"], []]);
  }
  const pause = () => { w.paused.add("mailer"); };
  it.each(cases)("is told by the inbox check when it %s %s %s", (end, restart, run) => held(pause, ends[end]!, restart, run));
  it("is told by the inbox check when its account was lost", () => held(lose, ends["is stopped"]!, "", ""));

  it("is told once, by the bot that watches, when it answers what another bot sent, came before the watch began, and is not followed any more", async () => {
    await check("08:00");
    w.bot("scout");
    await w.send("scout", "scout-main", "t1");
    await w.until("08:05");
    w.event(mail("Held", { threadId: "t1" }));
    await w.until("08:10");
    w.watcher();
    await check("08:15");
    w.unfollow("scout-main");
    await check("08:30");
    await check("09:15");
    expect([told, byBot().length]).toEqual([[], 1]);
  });

  it.each([["first", 0], ["second", 1]])("is told once when the setting is switched off and the %s save fails", async (_which, fails) => {
    w.verdict = () => "roundup";
    await check("08:00");
    w.watcher();
    await w.until("08:32");
    w.event(mail("Held"));
    await w.until("08:35");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { set } = w.engine.state;
    let saves = 0;
    w.engine.state.set = (data) => { if (saves++ === fails) throw new Error("disk full"); set(data); };
    w.on = false;
    await check("08:45");
    await check("09:00");
    expect([told, byBot(), w.saved().items]).toEqual([["Held"], [], []]);
  });

  it("is told by the bot, and by nobody else, when that works again", async () => {
    w.verdict = () => "roundup";
    await check("08:00");
    w.watcher();
    await w.until("08:32");
    w.event(mail("Held"));
    await w.until("08:50");
    pause();
    await check("09:00");
    await w.until("09:10");
    w.paused.clear();
    await check("09:15");
    await check("20:00");
    expect(told).toEqual([]);
    expect(byBot()).toHaveLength(1);
  });
});

describe("a watch that goes on while the inbox check sorts mail", () => {
  async function during(then: () => void): Promise<void> {
    await check("08:00");
    w.watcher();
    w.paused.add("mailer");
    await w.until("08:32");
    const late = mail("Held");
    whileSorting = () => { whileSorting = () => {}; w.paused.clear(); w.event(late); then(); };
    await check("08:40");
    await w.until("08:42");
  }

  it("tells what it took then, and the check does not", async () => {
    await during(() => {});
    await check("09:15");
    expect([told, byBot().length]).toEqual([[], 1]);
  });

  it("leaves it to the next check when it is stopped before it told it", async () => {
    await during(() => { w.engine.stop("w-mailer-ca_1"); });
    await check("09:15");
    expect([told, byBot()]).toEqual([["Held"], []]);
  });
});

it("a paused bot's mail is told by the inbox check, also where another bot follows a conversation, and not again later", async () => {
  await check("10:00");
  w.watcher();
  w.bot("scout");
  await w.send("scout", "scout-main", "t1");
  w.paused.add("mailer");
  await w.until("10:30");
  mail("Held");
  await check("11:30");
  expect([told, w.saved().items]).toEqual([["Held"], []]);
  w.paused.clear();
  await check("13:30");
  expect([told, byBot()]).toEqual([["Held"], []]);
});

describe("an email a run of the inbox check holds when its bot goes on", () => {
  async function holds(works: boolean): Promise<void> {
    helpers = false;
    await check("10:00");
    w.watcher();
    await w.until("10:05");
    w.paused.add("mailer");
    const late = mail("Held");
    const run = await given("10:15");
    w.paused.clear();
    w.event(late);
    await w.until("11:06");
    expect([told, byBot()]).toEqual([[], []]);
    settles(run, works);
    await check("11:15");
    await check("13:30");
  }
  it("is told by the bot when that run fails", async () => {
    await holds(false);
    expect([told, byBot().length]).toEqual([[], 1]);
  });
  it("is told by the check when that run works", async () => {
    await holds(true);
    expect([told, byBot()]).toEqual([["Held"], []]);
  });
});

describe("a reply in a conversation a bot follows", () => {
  /** It came with no event, so the inbox check finds it before the bot does. `paused`: when the bot may not tell it. */
  async function reply({ subject = "Held", paused = true } = {}): Promise<Mail> {
    await check("10:00");
    w.bot("scout");
    await w.send("scout", "scout-main", "t1", { app });
    await w.until("10:10");
    if (paused) w.paused.add("scout");
    return mail(subject, { threadId: "t1" });
  }
  const answered = () => w.saved().followed[0]!.answeredAt !== undefined;

  it.each([["Outlook", "the helper models", true], ["Outlook", "a run", false], ["Gmail", "the helper models", true], ["Gmail", "a run", false]])(
    "is told by the bot, with its answer, when the check finds it first in %s and %s would sort it", async (where, _what, sorts) => {
      [app, helpers] = [where === "Outlook" ? "outlook" : "gmail", sorts];
      w.connected = { [app]: [{ id: "ca_1" }] };
      await reply({ paused: false });
      await check("10:15");
      await w.until("10:16");
      const said = w.allSaid().filter((one) => one.includes("Held"));
      expect([told, said.length, said[0]?.includes("Thanks for Held."), answered()]).toEqual([[], 1, true, true]);
      await check("10:30");
      await check("12:00");
      expect([told, byBot().length]).toEqual([[], 1]);
    });

  it("is told by the check when the bot's part of it cannot be saved", async () => {
    await reply({ paused: false });
    const save = vi.spyOn(w.engine.state, "set").mockImplementationOnce(() => { throw new Error("disk full"); });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await check("10:15");
    expect([save.mock.calls.length > 1, told]).toEqual([true, ["Held"]]);
    await check("12:00");
    expect([told, byBot()]).toEqual([["Held"], []]);
  });

  it("is only what came after the bot wrote: an email from before is the check's", async () => {
    await check("10:00");
    w.bot("scout");
    await w.send("scout", "scout-main", "t9");
    await w.until("10:05");
    mail("Held", { threadId: "t1" });
    await w.until("10:10");
    await w.send("scout", "scout-main", "t1");
    await check("10:15");
    await check("12:00");
    expect([told, byBot()]).toEqual([["Held"], []]);
  });

  it.each([["the helper models", true], ["a run", false]])("is told by the check, by %s, when the bot is paused, and counts as answered: the bot does not tell it again", async (_what, sorts) => {
    helpers = sorts;
    const late = await reply();
    await check("10:15");
    expect([told, answered()]).toEqual([["Held"], true]);
    w.paused.clear();
    w.event(late);
    await check("12:00");
    // A follow-up would be due by then.
    await w.until("2026-12-31T12:00");
    expect([told, byBot(), w.count("quiet")]).toEqual([["Held"], [], 0]);
  });

  it("is told by the bot when that was paused and the check found it not worth telling", async () => {
    await reply({ subject: "Dull" });
    await check("10:15");
    w.paused.clear();
    await check("12:00");
    expect([told, w.allSaid().filter((one) => one.includes("Dull")).length]).toEqual([[], 1]);
  });

  it.each([["works", true], ["fails", false]])("is told by the bot, and not by the check's run that holds it, when that %s", async (_what, works) => {
    helpers = false;
    const late = await reply();
    const run = await given("10:15");
    w.paused.clear();
    w.event(late);
    await w.until("10:20");
    settles(run, works);
    await check("10:30");
    await check("12:00");
    expect([told, byBot().length]).toEqual([[], 1]);
  });

  it.each([["ends", 0], ["ended", 1]])("is told by the check when the bot took it from its run, and cannot tell it when that %s", async (_what, first) => {
    helpers = false;
    const late = await reply();
    const run = await given("10:15");
    w.paused.clear();
    w.event(late);
    expect(w.saved().items).toHaveLength(1);
    const steps = [() => { settles(run); }, () => { w.unfollow("scout-main"); }];
    if (first) steps.reverse();
    for (const step of steps) step();
    await check("10:30");
    await check("10:45");
    expect([told, byBot()]).toEqual([["Held"], []]);
  });

  it.each([
    ["is not followed any more", () => { w.unfollow("scout-main"); }],
    ["may not be read by that bot any more", () => { w.noAccess.add("scout"); }],
  ])("is told by the bot that watches the account when the other bot could not, and it %s", async (_what, ends) => {
    await check("10:00");
    w.watcher();
    w.bot("scout");
    await w.send("scout", "scout-main", "t1");
    await w.until("10:05");
    w.paused.add("scout");
    mail("Held", { threadId: "t1" });
    await check("11:15");
    expect(w.saved().items).toHaveLength(1);
    ends();
    w.reads.length = 0;
    await check("12:00");
    expect([told, byBot().length, w.reads.filter((one) => one.includes("list")).length < 3]).toEqual([[], 1, true]);
  });

  it("is not told again when the bot answered it, and so follows it, after the check told it", async () => {
    await check("10:00");
    w.bot("scout");
    await w.send("scout", "scout-main", "t9");
    await w.until("10:10");
    mail("Held", { threadId: "t1" });
    await check("10:15");
    await w.until("10:20");
    await w.send("scout", "scout-main", "t1");
    await check("12:00");
    expect([told, byBot()]).toEqual([["Held"], []]);
  });
});

describe("more emails than one check reads, while a bot holds one", () => {
  /** The bot holds one, and 120 newer ones come, a few at a time. */
  async function many(): Promise<void> {
    w.verdict = () => "roundup";
    await check("08:00");
    w.watcher();
    await w.until("09:02");
    w.event(mail("Held"));
    await w.until("09:04");
    w.paused.add("mailer");
    for (let i = 0; i < 8; i += 1) {
      for (let one = 0; one < 15; one += 1) mail(`New ${i}-${one}`);
      await check(`${9 + Math.floor((i + 1) / 4)}:${String(((i + 1) % 4) * 15).padStart(2, "0")}`.padStart(5, "0"));
    }
    expect(told).toHaveLength(120);
  }
  const waiting = () => reports.at(-1)!.waiting;

  it("are not said to wait once the check told them", async () => {
    await many();
    expect(waiting()).toBeUndefined();
  });

  it("do not hide the one from the check when the bot stops", async () => {
    await many();
    w.engine.stop("w-mailer-ca_1");
    await check("11:15");
    await check("11:30");
    expect([told.filter((one) => one === "Held"), new Set(told).size, told.length, waiting()]).toEqual([["Held"], 121, 121, undefined]);
  });

  it("do not make every later check read them again when the bot told it", async () => {
    await many();
    w.paused.clear();
    await w.until("13:05");
    expect(byBot()).toHaveLength(1);
    w.paused.add("mailer");
    await check("13:15");
    await check("13:30");
    expect([told.length, waiting(), JSON.parse(readFileSync(join(w.dir, CHECKS_FILE), "utf8")).routines.brief.handed ?? {}]).toEqual([120, undefined, {}]);
  });
});

/** Whole days of chance on one mailbox: which emails nobody told, and which were told twice. */
describe("random days", () => {
  function chances(seed: number) {
    let state = seed;
    const roll = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
    return { roll, chance: (part: number) => roll() < part, pick: <T>(list: readonly T[]) => list[Math.floor(roll() * list.length)]! };
  }
  /** `minutes` after 08:00. */
  const later = (minutes: number) => new Date(at("08:00") + (minutes + 60) * 60_000).toISOString().slice(0, 16);
  function nextDay(alone = false): void {
    w.end();
    w = world({ start: "08:00" });
    [inbox, told, account] = [[], [], "ca_1"];
    w.bot("mailer");
    load(alone);
  }
  interface Day { helpers: boolean; follows: boolean; outlook?: boolean; /** Its sign-in runs out, and it is connected again. */ expires?: boolean }
  async function day(seed: number, { helpers: sorts, follows, outlook, expires }: Day): Promise<{ emails: number; lost: string[]; twice: string[]; sorted: string[] }> {
    const { roll, chance, pick } = chances(seed);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    w.bot("scout");
    [helpers, app] = [sorts, outlook ? "outlook" : "gmail"];
    w.connected = { [app]: [{ id: "ca_1" }] };
    w.verdict = (title) => (Number(title.split(" ")[1]) % 3 ? "now" : "roundup");
    const byBots: string[] = [], append = w.store.appendMessage;
    w.store.appendMessage = (threadId, message) => {
      if (message.watchCard) byBots.push(...(w.engine.state.get().sending?.items ?? []).map((key) => inbox.find(({ id }) => id === JSON.parse(key)[2])!.subject));
      return append(threadId, message);
    };
    let minute = 0, count = 0, threads = 0, events: { due: number; mail: Mail }[] = [], run: { key: string; ends: number; works: boolean } | undefined, failed = false;
    const watch = () => w.engine.state.get().watches.find((one) => one.state === "on");
    const end = (works: boolean) => {
      if (run) settles(run.key, works);
      failed = run !== undefined && !works;
      run = undefined;
    };
    /** The check sorts these; an answer to a bot that may tell it is that bot's. */
    const sorted: string[] = [], toSort = (batch: readonly { id: string }[]) => {
      for (const one of inbox.filter(({ id }) => batch.some((each) => each.id === id))) {
        const data = w.engine.state.get(), listener = listenerFor(data, { ...one, eventId: "", app, accountId: account, itemId: one.id, subjectId: one.threadId, title: one.subject, preview: "" }), check = data.checks[0];
        if (listener && "followed" in listener && listener.followed.startedAt <= one.at && w.on && !w.paused.has("scout") && !w.noAccess.has("scout") && check?.good && check.began <= one.at) sorted.push(one.subject);
      }
    };
    let ids = 1;
    const connect = () => { if (!w.connected[app]!.length) w.reconnect(account, account = `ca_${++ids}`); };
    const acts: (() => unknown)[] = [
      () => w.engine.start({ botId: "mailer", app, accountId: account }), () => w.engine.start({ botId: "mailer", app, accountId: account }),
      () => { const on = watch(); if (on) w.engine.stop(on.id); },
      () => { w.on = !w.on; if (chance(0.5)) void w.engine.tick(); }, () => { w.on = true; },
      () => { w.paused.add("mailer"); }, () => { w.paused.clear(); }, () => { w.paused.clear(); },
      () => { w.down.add(account); w.engine.lost(account); }, () => { w.down.clear(); },
      () => { w.restart(); load(); end(false); },
      () => { w.noAccess.add("mailer"); }, () => { w.noAccess.clear(); },
      ...(follows ? [
        () => w.send("scout", "scout-main", `c${chance(0.5) ? threads : ++threads}`, { app, accountId: account }), () => w.send("scout", "scout-main", `c${++threads}`, { app, accountId: account }),
        () => { w.paused.add("scout"); }, () => { w.noAccess.add("scout"); }, () => { w.unfollow("scout-main"); },
      ] : []),
      ...(expires ? Array(6).fill([() => { w.expire(account); }, connect, async () => { await w.engine.list(); await w.engine.start({ botId: "mailer", app, accountId: account }); }]).flat() : []),
    ];
    whileReading = () => { if (run && chance(0.3)) end(run.works); };
    whileSorting = (batch) => (toSort(batch), chance(0.3) ? pick(acts.filter((_, i) => i !== 10))() : undefined);
    const pass = async (busy: boolean) => {
      minute += 1;
      await w.until(later(minute));
      if (busy && chance(0.2)) {
        const one = mail(`Mail ${++count}`, follows && threads && chance(0.4) ? { threadId: `c${1 + Math.floor(roll() * threads)}` } : {});
        if (!outlook && chance(0.7)) events.push({ due: minute + Math.floor(roll() * 3), mail: one });
      }
      for (const one of events.filter(({ due }) => due <= minute)) if (w.connected[app]!.length) w.event(one.mail, { accountId: account });
      events = events.filter(({ due }) => due > minute);
      if (busy && chance(0.06)) await pick(acts)();
      if (run && run.ends <= minute) end(run.works);
      if (minute % 15) return;
      const hold = run ? "running" as const : failed && chance(0.5) ? "backoff" as const : undefined;
      failed = false;
      const found = await checks.check(ROUTINE, { manual: false, ...(hold ? { hold } : {}) });
      if (found.run) toSort(checks.items(found.run.key)!.mail);
      if (found.run) run = { key: found.run.key, ends: minute + 1 + Math.floor(roll() * 40), works: !busy || chance(0.6) };
    };
    while (minute < 360) await pass(true);
    connect();
    w.on = true;
    w.paused.clear();
    w.down.clear();
    while (minute < 750) await pass(false);
    const times = new Map<string, number>();
    for (const one of [...told, ...byBots]) times.set(one, (times.get(one) ?? 0) + 1);
    return { emails: count, lost: inbox.map(({ subject }) => subject).filter((one) => !times.has(one)), twice: [...times].filter(([, n]) => n > 1).map(([one]) => one), sorted };
  }

  /** From this day on. More by hand: HANDOVER_SEEDS=30 HANDOVER_FIRST=1, about a minute. */
  const kinds: [string, number, Day][] = [
    ["sorted by the helper models", 1, { helpers: true, follows: false }], ["sorted by runs", 5, { helpers: false, follows: false }],
    ["with followed conversations", 1, { helpers: true, follows: true }], ["with followed conversations, sorted by runs", 18, { helpers: false, follows: true }],
    ["with followed conversations in Outlook", 1, { helpers: true, follows: true, outlook: true }], ["with followed conversations in Outlook, sorted by runs", 1, { helpers: false, follows: true, outlook: true }],
    ["while its account is connected again", 1, { helpers: true, follows: true, expires: true }], ["while its account is connected again, sorted by runs", 1, { helpers: false, follows: true, expires: true }],
  ];
  const seeds = Number(process.env.HANDOVER_SEEDS ?? 3);
  it.each(kinds)("tell each email once, %s", async (kind, from, options) => {
    const first = Number(process.env.HANDOVER_FIRST ?? from);
    const wrong: string[] = [];
    let emails = 0, lost = 0, twice = 0, sorted = 0;
    for (let seed = first; seed < first + seeds; seed += 1) {
      const one = await day(seed, options);
      emails += one.emails; lost += one.lost.length; twice += one.twice.length; sorted += one.sorted.length;
      if (one.lost.length || one.twice.length || one.sorted.length) wrong.push(`day ${seed}: lost ${one.lost.join(", ") || "none"}; twice ${one.twice.join(", ") || "none"}; a bot's, sorted by the check ${one.sorted.join(", ") || "none"}`);
      nextDay();
    }
    if (process.env.HANDOVER_SEEDS) console.log(`${kind}: ${emails} emails, ${lost} lost, ${twice} told twice, ${sorted} of a bot sorted by the check`);
    expect(wrong).toEqual([]);
  }, 600_000);

  it.each([["the helper models", true], ["runs", false]])("are as before for people who never switched it on, sorted by %s", async (_what, sorts) => {
    async function ordinary(seed: number, alone: boolean) {
      nextDay(alone);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { roll, chance } = chances(seed), prompts: string[] = [];
      [w.on, helpers] = [false, sorts];
      for (let minute = 1; minute <= 300; minute += 1) {
        w.time(later(minute));
        for (let n = chance(0.03) ? 130 : chance(0.3) ? 1 : 0; n > 0; n -= 1) w.event(mail(chance(0.2) ? "Dull" : `Mail ${roll()}`));
        if (minute % 15) continue;
        await w.engine.tick();
        const { run } = await checks.check(ROUTINE, { manual: false, ...(chance(0.2) ? { hold: "backoff" as const } : {}) });
        if (chance(0.1)) { w.restart(); load(alone); }
        if (!run) continue;
        prompts.push(run.prompt);
        if (checks.items(run.key)) settles(run.key, chance(0.6));
        else checks.release(run.key);
      }
      return { told, prompts, waiting: reports.splice(0).map((one) => one.waiting), state: readFileSync(join(w.dir, CHECKS_FILE), "utf8").replace(/chk-[\w-]+/g, "chk"), watching: existsSync(join(w.dir, "app-watch.json")) };
    }
    for (const seed of [1, 2, 3]) {
      const now = await ordinary(seed, false);
      expect(now.told.length).toBeGreaterThan(20);
      expect(now).toEqual({ ...await ordinary(seed, true), watching: false });
    }
  });
});
