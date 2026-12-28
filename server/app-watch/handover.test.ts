// The engine and the inbox check on one mailbox: whatever becomes of a watch, one of the two tells each email, once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectedReads, EmailHeader } from "../connected-reads.ts";
import { createRoutineChecks, type CheckReport } from "../host/routine-checks.ts";
import type { Routine } from "../routines.ts";
import { at, ME, world, type Mail, type World } from "./testing/world.ts";

const ROUTINE = { id: "brief", name: "My day", prompt: "Check my day.", target: "bot", botId: "chief", checks: ["mail"], access: "read-and-draft", deliver: "brief", createdAt: 0 } as unknown as Routine;
let w: World, checks: ReturnType<typeof createRoutineChecks>;
let inbox: Mail[], told: string[], helpers: boolean, whileSorting: () => void;

function load(): void {
  const reads = { session: () => ({
    address: async () => ME,
    async emails(since: number, limit: number) {
      const found = inbox.filter((one) => one.at >= since).map((one): EmailHeader => ({ id: one.id, threadId: one.threadId, at: one.at, from: one.from, subject: one.subject, preview: "" }));
      return { emails: found.slice(0, limit), more: found.length > limit };
    },
  }) } as unknown as ConnectedReads;
  checks = createRoutineChecks({
    dataDir: w.dir, reads, mayRead: () => true, fenced: () => true, timeZone: () => w.zone, runs: () => [], dismissedFrom: () => [],
    look: async () => ({ apps: { gmail: true }, accounts: () => ({ gmail: { active: ["ca_1"], listed: ["ca_1"] } }) }),
    report: ({ picked }: CheckReport) => { told.push(...(picked ?? []).map(({ email }) => email.subject)); },
    watched: (app, accountId) => w.engine.watched(app, accountId), takenByWatch: (app, accountId, itemId) => w.engine.state.seen({ app, accountId, itemId }),
    inbox: { ready: () => helpers, triage: async (batch) => { whileSorting(); return { picks: batch.map(({ id }) => ({ id, why: "", needsReply: false })), unsorted: [] }; } },
  });
  w.elsewhere = { has: (id: string) => checks.has("brief", id) } as unknown as Set<string>;
}
/** The inbox check at this time; without the helper models, a run is given what it found, and settles it. */
async function check(local: string): Promise<void> {
  await w.until(local);
  const { run } = await checks.check(ROUTINE, { manual: false });
  if (!run) return;
  told.push(...checks.items(run.key)!.mail.map(({ subject }) => subject));
  checks.commit(run.key);
}
const mail = (subject: string, more: Partial<Mail> = {}) => { const one = w.mail(subject, more); inbox.push(one); return one; };
const byBot = () => w.allSaid().filter((one) => /Untold|Held/.test(one));

beforeEach(() => {
  w = world({ start: "08:00" });
  [inbox, told, helpers, whileSorting] = [[], [], true, () => {}];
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

  it("is told by the inbox check when it answers what another bot sent, came before the watch began, and is not followed any more", async () => {
    await check("08:00");
    w.bot("scout");
    await w.send("scout", "scout-main", "t1");
    await w.until("08:05");
    w.event(mail("Held", { threadId: "t1" }));
    await w.until("08:10");
    w.watcher();
    await check("08:15");
    w.engine.switchOff(w.saved().followed[0]!.id);
    await check("08:30");
    expect([told, byBot()]).toEqual([["Held"], []]);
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
