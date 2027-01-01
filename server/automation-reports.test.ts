import { rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ROUTINE_HANDOFF_WAIT, ROUTINE_PERSON_WAIT, type RoutineRunReport } from "../shared/routines.ts";
import "./server-line-packs.ts";
import { clipRunOutput } from "./routine-lines.ts";
import { automationContextText, createAutomationReports, newestAutomationLines, readRunReply, recoveredText, routineRunNeedsReview, routineRunPushLine } from "./automation-reports.ts";
import { prepareWidgetPress, reopenCancelledPress } from "./chat-widgets.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { RoutineManager, type RoutineRun } from "./routines.ts";
import { Store, type BotRecord, type Message } from "./store.ts";
import { ThreadCache } from "./thread-cache.ts";

const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("readRunReply", () => {
  it.each(["NOTHING NEW", "Nothing new.", "**NOTHING NEW**", "Checked 14 emails.\n\nNOTHING NEW", "  nothing new  "])("keeps %j quiet", (text) => {
    expect(readRunReply(text)).toEqual({ quiet: true });
  });

  it.each(['{"quiet": true}', '{"quiet":true}', 'Checked 3 feeds.\n{ "quiet": true }', '`{"quiet": true}`'])("keeps the JSON quiet answer %j quiet", (text) => {
    expect(readRunReply(text)).toEqual({ quiet: true });
  });

  it("reports a JSON answer that is not only quiet", () => {
    expect(readRunReply('{"quiet": false}')).toMatchObject({ quiet: false });
    expect(readRunReply('{"quiet": true, "important": ["Acme"]}')).toMatchObject({ quiet: false });
  });

  it("reports anything else, including a sentence that only mentions nothing new", () => {
    expect(readRunReply("Acme replied about the order.")).toEqual({ quiet: false, text: "Acme replied about the order." });
    expect(readRunReply("There is nothing new from Acme, but Bob wrote twice.")).toMatchObject({ quiet: false });
  });

  it("is quiet when a run said nothing at all, unless it attached something", () => {
    expect(readRunReply("  ")).toEqual({ quiet: true });
    expect(readRunReply("", true)).toEqual({ quiet: false, text: "" });
  });

  it("turns a NEEDS INPUT line into the question the person answers", () => {
    expect(readRunReply("I drafted a reply to Acme.\nNEEDS INPUT: Should I send it?")).toEqual({
      quiet: false, text: "I drafted a reply to Acme.\nShould I send it?", question: "Should I send it?",
    });
  });
});

describe("routineRunPushLine", () => {
  it("gives the person's line only to a run that fully succeeded and posts its own report", () => {
    expect(routineRunPushLine({ pushLine: "Stock check done" })).toBe("Stock check done");
    expect(routineRunPushLine({ pushLine: "Stock check done", partial: true })).toBeUndefined();
    expect(routineRunPushLine({ pushLine: "Stock check done", deliver: "brief" })).toBeUndefined();
    expect(routineRunPushLine({})).toBeUndefined();
  });
});

describe("routineRunNeedsReview", () => {
  it("is true only when the person is needed: a failed or missed run, a wait on them, or a closing question", () => {
    expect(routineRunNeedsReview({ status: "completed", output: "Acme replied about the order." })).toBe(false);
    expect(routineRunNeedsReview({ status: "completed", output: "I drafted a reply.\nNEEDS INPUT: Send it?" })).toBe(true);
    expect(routineRunNeedsReview({ status: "completed", output: "Short." }, "A longer reply.\nNEEDS INPUT: Send it?")).toBe(true);
    expect(routineRunNeedsReview({ status: "failed" })).toBe(true);
    expect(routineRunNeedsReview({ status: "missed" })).toBe(true);
    expect(routineRunNeedsReview({ status: "waiting", attention: "Approve: Bash" })).toBe(true);
    expect(routineRunNeedsReview({ status: "waiting", attention: ROUTINE_HANDOFF_WAIT })).toBe(false);
    expect(routineRunNeedsReview({ status: "waiting", attention: ROUTINE_PERSON_WAIT })).toBe(true);
    expect(routineRunNeedsReview({ status: "running" })).toBe(false);
    expect(routineRunNeedsReview({ status: "completed", output: clipRunOutput(`${"Long report. ".repeat(300)}\nNEEDS INPUT: Send it?`, 2_000) })).toBe(true);
    // The source chat is synced from the stored output alone: a closing question over half of it, or over all of it, still counts.
    for (const words of [150, 300]) {
      const reply = `${"Long report. ".repeat(300)}\nNEEDS INPUT: ${"Which one? ".repeat(words)}\ndefault: wait`;
      expect(routineRunNeedsReview({ status: "completed", output: clipRunOutput(reply, 2_000) })).toBe(routineRunNeedsReview({ status: "completed" }, reply));
      expect(routineRunNeedsReview({ status: "completed", output: clipRunOutput(reply, 2_000) })).toBe(true);
    }
    const bare = `${"Long report. ".repeat(300)}\nNEEDS INPUT:\ndefault: ${"wait ".repeat(500)}`;
    expect(routineRunNeedsReview({ status: "completed", output: clipRunOutput(bare, 2_000) })).toBe(routineRunNeedsReview({ status: "completed" }, bare));
    expect(routineRunNeedsReview({ status: "completed", output: clipRunOutput(bare, 2_000) })).toBe(true);
    const spaced = `${"Long report. ".repeat(300)}\nNEEDS INPUT:\n${"\n".repeat(2_000)}default: ${"wait ".repeat(500)}`;
    expect(routineRunNeedsReview({ status: "completed", output: clipRunOutput(spaced, 2_000) })).toBe(routineRunNeedsReview({ status: "completed" }, spaced));
    expect(routineRunNeedsReview({ status: "completed", output: clipRunOutput(spaced, 2_000) })).toBe(true);
    const indented = `${"Long report. ".repeat(300)}\nNEEDS INPUT:\n${" ".repeat(2_000)}default: wait`;
    expect(routineRunNeedsReview({ status: "completed", output: clipRunOutput(indented, 2_000) })).toBe(routineRunNeedsReview({ status: "completed" }, indented));
    expect(routineRunNeedsReview({ status: "completed", output: clipRunOutput(indented, 2_000) })).toBe(true);
    expect(routineRunNeedsReview({ status: "cancelled" })).toBe(false);
  });
});

describe("what the chat's own session reads", () => {
  it("names and dates each line as the automation's own", () => {
    const line = { routineId: "r1", runId: "run", name: "Inbox brief", trigger: "schedule" as const, executionThreadId: "x", scheduledFor: 0 };
    expect(automationContextText(line, Date.UTC(2026, 9, 21, 9, 0), "Acme replied.")).toMatch(/^\[From routine "Inbox brief" · run, reported at 2026-10-21 \d\d:\d\d · information only\]\nAcme replied\.$/);
    expect(automationContextText({ ...line, needsYou: true }, 0, "Send it?")).toContain('routine "Inbox brief" · run, asked at');
    expect(automationContextText({ ...line, failed: true }, 0, "Signed out.")).toContain('routine "Inbox brief" · run, could not finish at');
    expect(automationContextText({ ...line, recovered: true }, 0, "Recovered.")).toContain('routine "Inbox brief" · run, recovered at');
  });

  it("always carries the newest line of each automation", () => {
    const line = (id: string, routineId: string) => ({ id, automation: { routineId, runId: id, name: routineId, trigger: "schedule" as const, executionThreadId: "x", scheduledFor: 0 } });
    expect([...newestAutomationLines([line("a1", "a"), { id: "talk" }, line("b1", "b"), line("a2", "a")])].sort()).toEqual(["a2", "b1"]);
  });
});

/** A real Store; the routine runs live in a stand-in for the RoutineManager, which keeps their report states. */
function fixture(options: { allowReport?: () => boolean; threadLanguage?: (threadId: string) => string | undefined; notes?: Map<string, string> } = {}) {
  const store = new Store(selection);
  const bot = store.createBot({ name: "Pepper" });
  const main = bot.threadId;
  const runs = new Map<string, RoutineRun>();
  const busy = new Set<string>();
  const notified: Array<{ kind: string; threadId: string; detail: string }> = [];
  const notifiedRuns: string[] = [];
  const notifiedLines: (string | undefined)[] = [];
  const wrote: string[] = [];
  const routines = {
    listRuns: () => [...runs.values()].map((run) => ({ ...run })).reverse(),
    noteReport: (id: string, report: RoutineRunReport | undefined) => {
      const run = runs.get(id);
      if (!run) return null;
      if (report) run.report = report;
      else delete run.report;
      return { ...run };
    },
    runForThread: (threadId: string) => {
      const run = [...runs.values()].findLast((candidate) => candidate.threadId === threadId);
      return run ? { ...run } : null;
    },
  };
  let manager: typeof routines | null = routines;
  const create = (from: Store = store) => createAutomationReports({
    store: from, allowReport: options.allowReport, routines: () => manager, busy: (_botId, threadId) => busy.has(threadId),
    wrote: (_bot: BotRecord, threadId) => wrote.push(threadId),
    notify: (kind, _bot, threadId, detail, run) => { notified.push({ kind, threadId, detail }); notifiedRuns.push(run.id); notifiedLines.push(run.pushLine); },
    ...(options.threadLanguage ? { threadLanguage: options.threadLanguage } : {}),
    ...(options.notes ? { notes: { has: (runId: string) => options.notes!.has(runId), take: (runId: string) => { const note = options.notes!.get(runId) ?? null; options.notes!.delete(runId); return note; } } } : {}),
  });
  const reports = create();
  let serial = 0;
  /** One run of an automation, finished in its own hidden conversation with `said` as its last reply. */
  const finished = (said: string | null, name = "Inbox brief", extra: Partial<RoutineRun> = {}) => {
    const id = `run-${++serial}`;
    const threadId = store.createTask(bot.id, `${name} run`, false)!.threadId;
    store.patchTask(bot.id, threadId, { routineRunId: id });
    if (said !== null) store.appendMessage(threadId, { role: "bot", kind: "text", text: said, turnId: `turn-${id}`, turnTerminal: true });
    const run: RoutineRun = {
      id, routineId: `routine-${name}`, routineName: name, target: "bot", botId: bot.id, runOn: "maus", scheduledFor: Date.now() + serial,
      status: "completed", manual: false, triggerSource: "schedule", threadId, resultsThreadId: main, createdAt: Date.now(), ...extra,
    };
    runs.set(id, run);
    return run;
  };
  const lines = () => store.messagesFor(main).filter((message) => message.automation);
  const greeting = new Set(store.messagesFor(main).map((message) => message.id));
  /** Everything written into the chat since the bot said hello. */
  const added = () => store.messagesFor(main).filter((message) => !greeting.has(message.id));
  return {
    store, bot, main, runs, busy, notified, notifiedRuns, notifiedLines, wrote, reports, finished, lines, added, create,
    offline: () => { manager = null; },
    online: () => { manager = routines; },
  };
}

describe("automation reports", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("settles a blocked report quietly without carrying its delivery flags forward", () => {
    let allowed = false;
    const f = fixture({ allowReport: () => allowed });
    const run = f.finished("Result");
    f.reports.postedElsewhere(run);
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.runs.get(run.id)?.report).toEqual({ state: "quiet" });
    expect(f.lines()).toHaveLength(0);
    allowed = true;
    const next = f.finished("Next result");
    f.reports.runSettled(next, `turn-${next.id}`);
    expect(f.lines().map(line => line.text)).toEqual(["Next result"]);
  });

  it("writes a run's reply into the chat it reports to as one bot line named after the automation", () => {
    const f = fixture();
    const run = f.finished("Acme replied about the order.");
    f.store.patchTask(f.bot.id, f.main, { unread: false });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.store.taskByThread(f.bot.id, f.main)?.unread, "a report that needs nothing from the person leaves the chat out of To review").toBe(false);
    expect(f.lines()).toEqual([expect.objectContaining({
      role: "bot", kind: "text", text: "Acme replied about the order.",
      automation: { routineId: "routine-Inbox brief", runId: run.id, name: "Inbox brief", trigger: "schedule", executionThreadId: run.threadId, scheduledFor: run.scheduledFor },
    })]);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.lines()[0]!.id });
    expect(f.wrote).toEqual([f.main]);
    expect(f.notified).toEqual([{ kind: "done", threadId: f.main, detail: "Inbox brief: Acme replied about the order." }]);
    expect(f.notifiedRuns, "the notice knows which run it reports on").toEqual([run.id]);
    expect(f.store.messagesFor(f.main).some((message) => message.kind === "routine.run")).toBe(false);
  });

  it("ends the person's own unread mark on the chat with a report, and keeps it through a run with nothing new", () => {
    const f = fixture();
    const held = () => f.store.taskByThread(f.bot.id, f.main)?.heldUnread;
    f.store.patchTask(f.bot.id, f.main, { unread: true, heldUnread: f.store.activePath(f.main).at(-1)!.id });
    const quiet = f.finished("NOTHING NEW");
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    expect(held(), "nothing was written").toBeDefined();
    const run = f.finished("Acme replied about the order.");
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.store.taskByThread(f.bot.id, f.main)).toMatchObject({ unread: true });
    expect(held(), "a report the person has not read yet is news").toBeUndefined();
  });

  it("writes nothing, marks nothing and notifies nobody for a run with nothing new", () => {
    const f = fixture();
    const run = f.finished("Checked 14 emails.\nNOTHING NEW");
    f.store.patchTask(f.bot.id, f.main, { unread: false });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.added()).toEqual([]);
    expect(f.store.taskByThread(f.bot.id, f.main)?.unread).toBe(false);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "quiet" });
    expect(f.wrote).toEqual([]);
    expect(f.notified).toEqual([]);
  });

  it("posts no second copy in the chat of a run that already posted its report into a room or another thread", () => {
    const f = fixture();
    const run = f.finished("Posted today's plan in #family.", "Keep an eye on my day", { status: "running" });
    f.reports.postedElsewhere({ ...run });
    f.runs.get(run.id)!.status = "completed";
    f.store.patchTask(f.bot.id, f.main, { unread: false });
    f.reports.runSettled({ ...f.runs.get(run.id)! }, `turn-${run.id}`);
    expect(f.added()).toEqual([]);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "quiet", postedElsewhere: true });
    expect(f.notified).toEqual([]);
    expect(f.store.taskByThread(f.bot.id, f.main)?.unread).toBe(false);
    const next = f.finished("Nothing posted anywhere: here is the plan.", "Keep an eye on my day");
    f.reports.runSettled(next, `turn-${next.id}`);
    expect(f.lines().map((line) => line.text), "a later run that posted nowhere reports as before").toEqual(["Nothing posted anywhere: here is the plan."]);
  });

  it("still asks the person, and writes a report held behind a busy chat quietly, for a run that posted elsewhere", () => {
    const f = fixture();
    const asks = f.finished("Posted the plan in #family.\nNEEDS INPUT: Book the dentist?", "Keep an eye on my day", { status: "running" });
    f.reports.postedElsewhere({ ...asks });
    f.runs.get(asks.id)!.status = "completed";
    f.reports.runSettled({ ...f.runs.get(asks.id)! }, `turn-${asks.id}`);
    expect(f.lines().map((line) => line.text)).toEqual(["Posted the plan in #family.\nBook the dentist?"]);
    const done = f.finished("Posted the plan in #family.", "Keep an eye on my day", { status: "running" });
    f.reports.postedElsewhere({ ...done });
    f.runs.get(done.id)!.status = "completed";
    f.busy.add(f.main);
    f.reports.runSettled({ ...f.runs.get(done.id)! }, `turn-${done.id}`);
    expect(f.lines()).toHaveLength(1);
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.lines(), "nothing new is written once the chat frees up").toHaveLength(1);
    expect(f.runs.get(done.id)!.report).toEqual({ state: "quiet", postedElsewhere: true });
  });

  it("ignores a post from a conversation that is not a running automation run", () => {
    const f = fixture();
    const run = f.finished("Acme replied about the order.");
    f.reports.postedElsewhere({ ...run });
    f.reports.postedElsewhere(null);
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.lines().map((line) => line.text)).toEqual(["Acme replied about the order."]);
  });

  it("marks only the run that made the post, not a newer run on the same conversation", () => {
    const f = fixture();
    const poster = f.finished("Posted the plan in #family.", "Keep an eye on my day", { status: "running" });
    const caller = { ...poster };
    f.runs.get(poster.id)!.status = "completed";
    const newer = f.finished("Here is today's plan.", "Keep an eye on my day", { status: "running" });
    f.reports.postedElsewhere(caller);
    f.runs.get(newer.id)!.status = "completed";
    f.reports.runSettled({ ...f.runs.get(newer.id)! }, `turn-${newer.id}`);
    expect(f.lines().map((line) => line.text), "the newer run posted nowhere, so it reports").toEqual(["Here is today's plan."]);
  });

  it("posts the run's own reply when a later room post was refused and it was told to say it in its reply", () => {
    const f = fixture();
    const run = f.finished("Posted the short plan in #family. The full detail: dentist at 4, groceries after.", "Keep an eye on my day", { status: "running" });
    f.reports.postedElsewhere({ ...run });
    f.reports.keepReply({ ...run });
    f.reports.postedElsewhere({ ...run });
    f.runs.get(run.id)!.status = "completed";
    f.reports.runSettled({ ...f.runs.get(run.id)! }, `turn-${run.id}`);
    expect(f.lines().map((line) => line.text)).toEqual(["Posted the short plan in #family. The full detail: dentist at 4, groceries after."]);
  });

  it("settles an older run's question in the chat once a later run of the same automation has nothing new", () => {
    const f = fixture();
    const asks = f.finished("NEEDS INPUT: Reconnect Gmail?");
    f.reports.runSettled(asks, `turn-${asks.id}`);
    const other = f.finished("NEEDS INPUT: Which folder?", "Drive tidy");
    f.reports.runSettled(other, `turn-${other.id}`);
    const quiet = f.finished("NOTHING NEW");
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    expect(f.lines().map((line) => [line.text, line.automation?.needsYou ?? false])).toEqual([["Reconnect Gmail?", false], ["Which folder?", true]]);
  });

  it("writes an older question still held behind a busy chat without Needs you once a later run has nothing new", () => {
    const f = fixture();
    f.busy.add(f.main);
    const asks = f.finished("NEEDS INPUT: Reconnect Gmail?");
    f.reports.runSettled(asks, `turn-${asks.id}`);
    const quiet = f.finished("NOTHING NEW");
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.lines().map((line) => [line.text, line.automation?.needsYou ?? false])).toEqual([["Reconnect Gmail?", false]]);
    expect(f.notified.map((one) => one.kind)).not.toContain("question");
  });

  it("settles a question from a run scheduled for the same moment but started before the quiet run, and only that one", () => {
    const f = fixture();
    const at = Date.now() + 1000;
    const asks = f.finished("NEEDS INPUT: Reconnect Gmail?", "Inbox brief", { scheduledFor: at, startedAt: 1 });
    f.reports.runSettled(asks, `turn-${asks.id}`);
    const quiet = f.finished("NOTHING NEW", "Inbox brief", { scheduledFor: at, startedAt: 2 });
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    const newer = f.finished("NEEDS INPUT: Which label?", "Inbox brief", { scheduledFor: at, startedAt: 4 });
    f.reports.runSettled(newer, `turn-${newer.id}`);
    const late = f.finished("NOTHING NEW", "Inbox brief", { scheduledFor: at, startedAt: 3 });
    f.reports.runSettled(late, `turn-${late.id}`);
    expect(f.lines().map((line) => [line.text, line.automation?.needsYou ?? false])).toEqual([["Reconnect Gmail?", false], ["Which label?", true]]);
  });

  it("keeps a held question asking when the later quiet run reports to another chat", () => {
    const f = fixture();
    const other = f.store.createTask(f.bot.id, "Reports", false)!.threadId;
    f.busy.add(f.main);
    const asks = f.finished("NEEDS INPUT: Reconnect Gmail?");
    f.reports.runSettled(asks, `turn-${asks.id}`);
    const quiet = f.finished("NOTHING NEW", "Inbox brief", { resultsThreadId: other });
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.lines().map((line) => [line.text, line.automation?.needsYou ?? false])).toEqual([["Reconnect Gmail?", true]]);
  });

  it("leaves the chat out of To review when a held question was settled before it was written", () => {
    const f = fixture();
    f.store.patchTask(f.bot.id, f.main, { unread: false });
    f.busy.add(f.main);
    const asks = f.finished("NEEDS INPUT: Reconnect Gmail?");
    f.reports.runSettled(asks, `turn-${asks.id}`);
    const quiet = f.finished("NOTHING NEW");
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.store.taskByThread(f.bot.id, f.main)?.unread).toBe(false);
  });

  it("still settles a held question after a restart when a later run had nothing new before it", () => {
    const f = fixture();
    f.busy.add(f.main);
    const asks = f.finished("NEEDS INPUT: Reconnect Gmail?");
    f.reports.runSettled(asks, `turn-${asks.id}`);
    const quiet = f.finished("NOTHING NEW");
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    const restarted = f.create();
    f.busy.delete(f.main);
    restarted.flush();
    expect(f.lines().map((line) => [line.text, line.automation?.needsYou ?? false])).toEqual([["Reconnect Gmail?", false]]);
    expect(f.notified.map((one) => one.kind)).not.toContain("question");
  });

  it("lists a question held behind a busy chat and writes it without Needs you once it is settled", () => {
    const f = fixture();
    f.busy.add(f.main);
    const asks = f.finished("NEEDS INPUT: Reconnect Gmail?");
    f.reports.runSettled(asks, `turn-${asks.id}`);
    const done = f.finished("Acme replied.", "Drive tidy");
    f.reports.runSettled(done, `turn-${done.id}`);
    expect(f.reports.heldAsks()).toEqual([{ runId: asks.id, text: "Reconnect Gmail?" }]);
    f.reports.settleHeld(asks.id);
    expect(f.reports.heldAsks()).toEqual([]);
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.lines().map((line) => [line.text, line.automation?.needsYou ?? false])).toEqual([["Reconnect Gmail?", false], ["Acme replied.", false]]);
  });

  it("keeps a newer run's question when an older run of the same automation ends with nothing new", () => {
    const f = fixture();
    const older = f.finished("NOTHING NEW");
    const newer = f.finished("NEEDS INPUT: Reconnect Gmail?");
    f.reports.runSettled(newer, `turn-${newer.id}`);
    f.reports.runSettled(older, `turn-${older.id}`);
    expect(f.lines().map((line) => [line.text, line.automation?.needsYou ?? false])).toEqual([["Reconnect Gmail?", true]]);
  });

  it("asks the person in the chat, as a normal line they can answer, when the run needs them", () => {
    const f = fixture();
    const run = f.finished("I drafted a reply to Acme.\nNEEDS INPUT: Should I send it?");
    f.store.patchTask(f.bot.id, f.main, { unread: false });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.store.taskByThread(f.bot.id, f.main)?.unread, "a question puts the chat under To review").toBe(true);
    expect(f.lines()).toEqual([expect.objectContaining({ kind: "text", text: "I drafted a reply to Acme.\nShould I send it?", automation: expect.objectContaining({ needsYou: true, question: "Should I send it?" }) })]);
    expect(f.notified).toEqual([{ kind: "question", threadId: f.main, detail: "Inbox brief: Should I send it?" }]);
  });

  it("reports the last reply of the turn that finished the run, not an earlier progress note", () => {
    const f = fixture();
    const run = f.finished("Looking at the inbox now.");
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "Two new orders from Acme.", turnId: "final" });
    f.reports.runSettled(run, "final");
    expect(f.lines().map((line) => line.text)).toEqual(["Two new orders from Acme."]);
  });

  it("holds a report while a turn runs in the chat and writes it once, right after that turn", () => {
    const f = fixture();
    f.busy.add(f.main);
    const run = f.finished("Acme replied.");
    f.reports.runSettled(run, `turn-${run.id}`);
    f.reports.flush();
    expect(f.lines()).toEqual([]);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "pending", replyId: f.store.activePath(run.threadId!).at(-1)!.id });
    expect(f.notified).toEqual([]);
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.lines().map((line) => line.text)).toEqual(["Acme replied."]);
    f.reports.flush();
    f.reports.runSettled(f.runs.get(run.id)!, `turn-${run.id}`);
    expect(f.lines()).toHaveLength(1);
    expect(f.notified).toHaveLength(1);
  });

  it("leaves a run that began before reports existed to the status card it already has", () => {
    const f = fixture();
    const run = f.finished("Acme replied.");
    const card = f.store.appendMessage(f.main, { role: "bot", kind: "routine.run", text: "Routine “Inbox brief” completed", routineRun: { runId: run.id, routineId: run.routineId, routineName: run.routineName, status: "completed" } });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.lines()).toEqual([]);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: card.id });
    expect(f.notified).toEqual([]);
  });

  it("writes reports that waited on the same chat in the order their runs finished", () => {
    const f = fixture();
    f.busy.add(f.main);
    for (const said of ["First result.", "Second result.", "Third result."]) {
      const run = f.finished(said, `Watch ${said.split(" ")[0]}`);
      f.reports.runSettled(run, `turn-${run.id}`);
    }
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.lines().map((line) => line.text)).toEqual(["First result.", "Second result.", "Third result."]);
  });

  it("writes a report that was still waiting when the server stopped once, after it starts again", () => {
    const f = fixture();
    f.busy.add(f.main);
    const run = f.finished("Acme replied.");
    f.reports.runSettled(run, `turn-${run.id}`);
    f.busy.delete(f.main);
    const restarted = f.create();
    restarted.flush();
    expect(f.lines().map((line) => line.text)).toEqual(["Acme replied."]);
    f.runs.get(run.id)!.report = { state: "pending" };
    f.create().flush();
    expect(f.lines()).toHaveLength(1);
    expect(f.runs.get(run.id)!.report).toMatchObject({ state: "posted", messageId: f.lines()[0]!.id });
  });

  it("says once in the chat that a run failed, and stays out of chats a run does not report to", () => {
    const f = fixture();
    const failed = f.finished(null, "Inbox brief", { status: "failed", error: "Signed out" });
    f.store.patchTask(f.bot.id, f.main, { unread: false });
    f.reports.runFailed(failed, "This bot's engine is signed out. Sign in again in Settings → Model providers.");
    expect(f.store.taskByThread(f.bot.id, f.main)?.unread, "a failed run puts the chat under To review").toBe(true);
    expect(f.lines()).toEqual([expect.objectContaining({
      text: "This run didn't finish: This bot's engine is signed out. Sign in again in Settings → Model providers.",
      automation: expect.objectContaining({ failed: true }),
    })]);
    expect(f.runs.get(failed.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.lines()[0]!.id, notice: "failure" });
    expect(f.notified).toEqual([]);
    f.reports.runFailed(f.runs.get(failed.id)!, "again");
    const joined = f.finished("Picked up where I stopped.", "Continue", { threadId: f.main });
    f.reports.runSettled(joined);
    const nowhere = f.finished("Done.", "Orphan", { resultsThreadId: undefined });
    f.reports.runSettled(nowhere, `turn-${nowhere.id}`);
    const quietly = f.finished("NOTHING NEW", "Orphan", { resultsThreadId: undefined });
    f.reports.runSettled(quietly, `turn-${quietly.id}`);
    expect(f.lines()).toHaveLength(1);
    expect(f.notified.map((entry) => entry.threadId)).toEqual([f.main, nowhere.threadId]);
  });

  it("marks a posted question report as a question, including after settlement and on a rewritten pending report", () => {
    const f = fixture();
    const asked = f.finished("I need you to sign in.\nNEEDS INPUT: Sign in again?");
    f.reports.runSettled(asked, `turn-${asked.id}`);
    expect(f.runs.get(asked.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.lines()[0]!.id, notice: "question" });
    f.runs.get(asked.id)!.report = { state: "pending" };
    f.create().flush();
    expect(f.runs.get(asked.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.lines()[0]!.id, notice: "question" });
    const settled = f.finished("I need you to sign in.\nNEEDS INPUT: Sign in?");
    f.reports.settleHeld(settled.id);
    f.reports.runSettled(settled, `turn-${settled.id}`);
    const settledLine = f.lines().at(-1)!;
    expect(settledLine.automation?.question).toBeUndefined();
    expect(f.runs.get(settled.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: settledLine.id, notice: "question" });
  });

  it("keeps posted elsewhere on a pending report through a restart so its recovery line is not classified as a recovery notice", () => {
    const f = fixture();
    const failed = f.finished(null, "Inbox brief", { status: "failed", error: "Timed out" });
    f.reports.runFailed(failed, "it ran past its 25-minute limit.");
    f.busy.add(f.main);
    const finishedAt = Date.UTC(2026, 9, 26, 2, 40);
    const ok = f.finished("Checked 14 emails.\nNOTHING NEW", "Inbox brief", { status: "running", finishedAt });
    f.reports.postedElsewhere({ ...ok });
    f.runs.get(ok.id)!.status = "completed";
    f.reports.runSettled({ ...f.runs.get(ok.id)! }, `turn-${ok.id}`);
    expect(f.runs.get(ok.id)!.report).toEqual({ state: "pending", postedElsewhere: true, replyId: f.store.activePath(ok.threadId!).at(-1)!.id });
    const restarted = f.create();
    f.busy.delete(f.main);
    restarted.flush();
    const last = f.lines().at(-1)!;
    expect(last).toMatchObject({ text: recoveredText("Inbox brief", finishedAt), automation: expect.objectContaining({ recovered: true }) });
    expect(f.runs.get(ok.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: last.id });
  });

  const interruptedReport = async (note: string | null, said: string | null = note === null ? "Acme replied about the order." : "NOTHING NEW") => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Pepper" });
    const main = bot.threadId;
    let now = Date.parse("2026-12-01T08:00:00Z");
    const manager = new RoutineManager({
      file: join(DATA_DIR, `routines-interrupted-${note === null ? "alert" : said === null ? "silent" : "note"}.json`),
      now: () => now,
      emit: () => {},
      botState: () => "ready",
      goalState: () => "ready",
      createTask: (botId, title, run) => {
        const task = store.createTask(botId, title, false);
        if (!task) return null;
        if (run) store.patchTask(botId, task.threadId, { routineRunId: run.id });
        return { threadId: task.threadId };
      },
      resolveResultsThread: () => ({ threadId: main, main: true }),
      startTurn: async () => {},
      interruptTurn: async () => {},
      interruptGoal: async () => {},
    });
    const routine = manager.create({ name: "Inbox brief", prompt: "Check the inbox", botId: bot.id, pauseAfterFiring: true,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: now } });
    now = routine.nextRunAt!;
    await manager.tick();
    const run = manager.listRuns().find((candidate) => candidate.routineId === routine.id && candidate.status === "running")!;
    expect(run).toBeDefined();
    manager.handleRuntimeEvent({ eventId: "done", provider: "fake", threadId: run.threadId!, createdAt: new Date(now).toISOString(), type: "turn.completed", ok: true });
    const turnId = `turn-${run.id}`;
    const saidMessage = said !== null ? store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: said, turnId, turnTerminal: true }) : undefined;
    const finished = manager.listRuns().find((candidate) => candidate.id === run.id)!;
    const notes = new Map<string, string>();
    if (note !== null) notes.set(run.id, note);
    const make = () => createAutomationReports({
      store, routines: () => manager, busy: () => false, wrote: () => {}, notify: () => {},
      ...(note === null ? {} : { notes: { has: (id: string) => notes.has(id), take: (id: string) => { const value = notes.get(id) ?? null; notes.delete(id); return value; } } }),
    });
    const reports = make();
    const append = store.appendMessage.bind(store);
    store.appendMessage = ((threadId: string, message: Parameters<Store["appendMessage"]>[1]) => {
      const added = append(threadId, message);
      if (message.automation?.runId === run.id) throw new Error("interrupted after append");
      return added;
    }) as Store["appendMessage"];
    expect(() => reports.runSettled(finished, turnId)).toThrow("interrupted after append");
    store.appendMessage = append;
    expect(manager.runById(run.id)?.report).toEqual({ state: "pending", replyId: saidMessage?.id ?? null });
    make().flush();
    return { manager, routine, report: manager.runById(run.id)?.report };
  };

  it("keeps an automation enabled when a note-only report was appended before an interrupted write, even after restart", async () => {
    const { manager, routine, report } = await interruptedReport("This note is the app's own, not the bot's reply.");
    expect(report).toMatchObject({ state: "posted", notice: "note" });
    expect(manager.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();
  });

  it("keeps an automation enabled when the run said nothing and only the app's note was appended before an interrupted write", async () => {
    const { manager, routine, report } = await interruptedReport("This note is the app's own, not the bot's reply.", null);
    expect(report).toMatchObject({ state: "posted", notice: "note" });
    expect(manager.routineById(routine.id)).toMatchObject({ enabled: true });
  });

  it("pauses an automation when a real alert was appended before an interrupted write, even after restart", async () => {
    const { manager, routine, report } = await interruptedReport(null);
    expect(report).toMatchObject({ state: "posted" });
    expect((report as { notice?: string }).notice).toBeUndefined();
    expect(manager.routineById(routine.id)).toMatchObject({ enabled: false });
    expect(manager.routineById(routine.id)?.pausedAfterFiringAt).toBeDefined();
  });

  it.each([
    ["NOTHING NEW", "nothing"],
    ["NEEDS INPUT: Should I send it?", "question"],
  ] as const)("keeps an earlier run's alert notice-free after a restart when a later run in the same conversation says %j", async (replyB, tag) => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Pepper" });
    const main = bot.threadId;
    let now = Date.parse("2026-12-01T08:00:00Z");
    let shared: string | undefined;
    const manager = new RoutineManager({
      file: join(DATA_DIR, `routines-same-conversation-${tag}.json`),
      now: () => now,
      emit: () => {},
      botState: () => "ready",
      goalState: () => "ready",
      createTask: (botId, title, run) => {
        const task = store.createTask(botId, title, false);
        if (!task) return null;
        if (run) store.patchTask(botId, task.threadId, { routineRunId: run.id });
        shared = task.threadId;
        return { threadId: task.threadId };
      },
      joinConversation: () => shared ?? null,
      resolveResultsThread: () => ({ threadId: main, main: true }),
      startTurn: async () => {},
      interruptTurn: async () => {},
      interruptGoal: async () => {},
    });
    const routine = manager.create({ name: "Inbox brief", prompt: "Check the inbox", botId: bot.id, pauseAfterFiring: true,
      sameConversation: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: now } });
    now = routine.nextRunAt!;
    await manager.tick();
    const runA = manager.listRuns().find((candidate) => candidate.routineId === routine.id && candidate.status === "running")!;
    expect(runA).toBeDefined();
    manager.handleRuntimeEvent({ eventId: "done-a", provider: "fake", threadId: runA.threadId!, createdAt: new Date(now).toISOString(), type: "turn.completed", ok: true });
    const turnA = `turn-${runA.id}`;
    store.appendMessage(runA.threadId!, { role: "bot", kind: "text", text: "Price dropped.", turnId: turnA, turnTerminal: true });
    const finishedA = manager.listRuns().find((candidate) => candidate.id === runA.id)!;
    const make = () => createAutomationReports({ store, routines: () => manager, busy: () => false, wrote: () => {}, notify: () => {} });
    const reports = make();
    const append = store.appendMessage.bind(store);
    store.appendMessage = ((threadId: string, message: Parameters<Store["appendMessage"]>[1]) => {
      const added = append(threadId, message);
      if (message.automation?.runId === runA.id) throw new Error("interrupted after append");
      return added;
    }) as Store["appendMessage"];
    expect(() => reports.runSettled(finishedA, turnA)).toThrow("interrupted after append");
    store.appendMessage = append;

    now = manager.routineById(routine.id)!.nextRunAt!;
    await manager.tick();
    const runB = manager.listRuns().find((candidate) => candidate.routineId === routine.id && candidate.id !== runA.id && candidate.threadId === shared)!;
    expect(runB, "a second run in the same conversation").toBeDefined();
    store.patchTask(bot.id, shared!, { routineRunId: runB.id });
    manager.handleRuntimeEvent({ eventId: "done-b", provider: "fake", threadId: runB.threadId!, createdAt: new Date(now).toISOString(), type: "turn.completed", ok: true });
    const turnB = `turn-${runB.id}`;
    store.appendMessage(runB.threadId!, { role: "bot", kind: "text", text: replyB, turnId: turnB, turnTerminal: true });
    const finishedB = manager.listRuns().find((candidate) => candidate.id === runB.id)!;
    make().runSettled(finishedB, turnB);

    make().flush();
    const lineA = store.messagesFor(main).find((message) => message.automation?.runId === runA.id)!;
    expect(lineA).toBeDefined();
    expect(manager.runById(runA.id)?.report).toEqual({ state: "posted", threadId: main, messageId: lineA.id });
    expect(manager.routineById(routine.id)).toMatchObject({ enabled: false });
    expect(manager.routineById(routine.id)?.pausedAfterFiringAt).toBeDefined();
  });

  it("keeps an automation enabled when a later run's widget in the same conversation follows a silent note-only report after a restart", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Pepper" });
    const main = bot.threadId;
    let now = Date.now();
    let shared: string | undefined;
    const manager = new RoutineManager({
      file: join(DATA_DIR, "routines-same-conversation-widget.json"),
      now: () => now,
      emit: () => {},
      botState: () => "ready",
      goalState: () => "ready",
      createTask: (botId, title, run) => {
        const task = store.createTask(botId, title, false);
        if (!task) return null;
        if (run) store.patchTask(botId, task.threadId, { routineRunId: run.id });
        shared = task.threadId;
        return { threadId: task.threadId };
      },
      joinConversation: () => shared ?? null,
      resolveResultsThread: () => ({ threadId: main, main: true }),
      startTurn: async () => {},
      interruptTurn: async () => {},
      interruptGoal: async () => {},
    });
    const routine = manager.create({ name: "Inbox brief", prompt: "Check the inbox", botId: bot.id, pauseAfterFiring: true,
      sameConversation: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: now } });
    now = routine.nextRunAt!;
    await manager.tick();
    const runA = manager.listRuns().find((candidate) => candidate.routineId === routine.id && candidate.status === "running")!;
    expect(runA).toBeDefined();
    manager.handleRuntimeEvent({ eventId: "done-a", provider: "fake", threadId: runA.threadId!, createdAt: new Date(now).toISOString(), type: "turn.completed", ok: true });
    const finishedA = manager.listRuns().find((candidate) => candidate.id === runA.id)!;
    const notes = new Map<string, string>([[runA.id, "A note from the app."]]);
    const make = () => createAutomationReports({
      store, routines: () => manager, busy: () => false, wrote: () => {}, notify: () => {},
      notes: { has: (id: string) => notes.has(id), take: (id: string) => { const value = notes.get(id) ?? null; notes.delete(id); return value; } },
    });
    const reports = make();
    const append = store.appendMessage.bind(store);
    store.appendMessage = ((threadId: string, message: Parameters<Store["appendMessage"]>[1]) => {
      const added = append(threadId, message);
      if (message.automation?.runId === runA.id) throw new Error("interrupted after append");
      return added;
    }) as Store["appendMessage"];
    expect(() => reports.runSettled(finishedA, `turn-${runA.id}`)).toThrow("interrupted after append");
    store.appendMessage = append;
    expect(manager.runById(runA.id)?.report).toEqual({ state: "pending", replyId: null });
    expect(store.messagesFor(main).filter((message) => message.automation?.runId === runA.id).map((message) => message.text)).toEqual(["A note from the app."]);

    const base = finishedA.finishedAt!;
    now = base + 2_000;
    const queuedB = manager.runNow(routine.id)!;
    await manager.tick();
    const runB = manager.listRuns().find((candidate) => candidate.id === queuedB.id)!;
    expect(runB.threadId).toBe(shared);
    store.patchTask(bot.id, shared!, { routineRunId: runB.id });
    store.appendMessage(shared!, { role: "bot", kind: "widget", text: "Next step", at: base + 3_000,
      widget: { v: 1, root: { type: "Card", title: "Next step", children: [] } as never } });
    const turnB = `turn-${runB.id}`;
    store.appendMessage(shared!, { role: "bot", kind: "text", text: "NOTHING NEW", turnId: turnB, turnTerminal: true });
    now = base + 4_000;
    manager.handleRuntimeEvent({ eventId: "done-b", provider: "fake", threadId: runB.threadId!, createdAt: new Date(now).toISOString(), type: "turn.completed", ok: true });
    const finishedB = manager.listRuns().find((candidate) => candidate.id === runB.id)!;
    make().runSettled(finishedB, turnB);

    make().flush();
    const lineA = store.messagesFor(main).find((message) => message.automation?.runId === runA.id)!;
    expect(manager.runById(runA.id)?.report).toEqual({ state: "posted", threadId: main, messageId: lineA.id, notice: "note" });
    expect(manager.routineById(routine.id)).toMatchObject({ enabled: true });
    expect(manager.routineById(routine.id)?.pausedAfterFiringAt).toBeUndefined();
  });

  it("recovers a pending report without replyId with the old fallback", () => {
    const f = fixture();
    f.busy.add(f.main);
    const run = f.finished("Acme replied about the order.");
    f.reports.runSettled(run, `turn-${run.id}`);
    f.runs.get(run.id)!.report = { state: "pending" };
    f.busy.delete(f.main);
    f.create().flush();
    expect(f.lines().map((line) => line.text)).toEqual(["Acme replied about the order."]);
    expect(f.runs.get(run.id)!.report).toMatchObject({ state: "posted", messageId: f.lines()[0]!.id });
  });

  it("keeps a run's null reply through a restart and does not pick up a later reply in the same conversation", () => {
    const f = fixture();
    const finishedAt = Date.UTC(2026, 9, 26, 2, 40);
    const failed = f.finished(null, "Inbox brief", { status: "failed", error: "Timed out" });
    f.reports.runFailed(failed, "it ran past its 25-minute limit.");
    f.busy.add(f.main);
    const run = f.finished(null, "Inbox brief", { finishedAt });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "pending", replyId: null });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "NEEDS INPUT: Which label?", turnId: "turn-later", turnTerminal: true });
    f.busy.delete(f.main);
    f.create().flush();
    const line = f.lines().at(-1)!;
    expect(line).toMatchObject({ text: recoveredText("Inbox brief", finishedAt), automation: expect.objectContaining({ recovered: true }) });
    expect(f.runs.get(run.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: line.id, notice: "recovery" });
  });

  it("pauses when a delivered room post is kept for the reply after a refused post and the results chat is archived", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Pepper" });
    const results = store.createTask(bot.id, "Results", false)!.threadId;
    store.patchTask(bot.id, results, { archivedAt: Date.now() });
    let now = Date.parse("2026-12-01T08:00:00Z");
    const manager = new RoutineManager({
      file: join(DATA_DIR, "routines-kept-archived.json"),
      now: () => now,
      emit: () => {},
      botState: () => "ready",
      goalState: () => "ready",
      createTask: (botId, title, run) => {
        const task = store.createTask(botId, title, false);
        if (!task) return null;
        if (run) store.patchTask(botId, task.threadId, { routineRunId: run.id });
        return { threadId: task.threadId };
      },
      resolveResultsThread: () => ({ threadId: results }),
      startTurn: async () => {},
      interruptTurn: async () => {},
      interruptGoal: async () => {},
    });
    const routine = manager.create({ name: "Inbox brief", prompt: "Check the inbox", botId: bot.id, pauseAfterFiring: true,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: now } });
    now = routine.nextRunAt!;
    await manager.tick();
    const run = manager.listRuns().find((candidate) => candidate.routineId === routine.id && candidate.status === "running")!;
    expect(run).toBeDefined();
    const reports = createAutomationReports({ store, routines: () => manager, busy: () => false, wrote: () => {}, notify: () => {} });
    reports.postedElsewhere({ ...run });
    reports.keepReply({ ...run });
    manager.handleRuntimeEvent({ eventId: "done", provider: "fake", threadId: run.threadId!, createdAt: new Date(now).toISOString(), type: "turn.completed", ok: true });
    const turnId = `turn-${run.id}`;
    store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "The plan: dentist at 4.", turnId, turnTerminal: true });
    const finished = manager.listRuns().find((candidate) => candidate.id === run.id)!;
    reports.runSettled(finished, turnId);
    expect(manager.runById(run.id)?.report).toEqual({ state: "quiet", postedElsewhere: true });
    expect(manager.routineById(routine.id)).toMatchObject({ enabled: false });
    expect(manager.routineById(routine.id)?.pausedAfterFiringAt).toBeDefined();
  });

  it("records a kept room post delivered for a live chat that says NOTHING NEW", () => {
    const f = fixture();
    const run = f.finished("NOTHING NEW", "Inbox brief", { status: "running" });
    f.reports.postedElsewhere({ ...run });
    f.reports.keepReply({ ...run });
    f.runs.get(run.id)!.status = "completed";
    f.reports.runSettled({ ...f.runs.get(run.id)! }, `turn-${run.id}`);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "quiet", postedElsewhere: true });
  });

  it.each([
    ["posted first", ["posted", "kept"]],
    ["kept first", ["kept", "posted"]],
  ] as const)("posts a kept room post's ordinary reply once (%s)", (_order, calls) => {
    const f = fixture();
    const run = f.finished("The plan: dentist at 4.", "Inbox brief", { status: "running" });
    for (const call of calls) {
      if (call === "posted") f.reports.postedElsewhere({ ...run });
      else f.reports.keepReply({ ...run });
    }
    f.runs.get(run.id)!.status = "completed";
    f.reports.runSettled({ ...f.runs.get(run.id)! }, `turn-${run.id}`);
    expect(f.lines().map((line) => line.text)).toEqual(["The plan: dentist at 4."]);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.lines()[0]!.id });
  });

  it("posts a kept room post's reply after a restart when the chat was busy", () => {
    const f = fixture();
    f.busy.add(f.main);
    const run = f.finished("The plan: dentist at 4.", "Inbox brief", { status: "running" });
    f.reports.postedElsewhere({ ...run });
    f.reports.keepReply({ ...run });
    f.runs.get(run.id)!.status = "completed";
    f.reports.runSettled({ ...f.runs.get(run.id)! }, `turn-${run.id}`);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "pending", postedElsewhere: true, replyKept: true, replyId: expect.any(String) });
    f.busy.delete(f.main);
    f.create().flush();
    expect(f.lines().map((line) => line.text)).toEqual(["The plan: dentist at 4."]);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.lines()[0]!.id });
  });

  it("still counts a report sent elsewhere when the busy chat its note waits for is archived", () => {
    const notes = new Map<string, string>();
    const f = fixture({ notes });
    const results = f.store.createTask(f.bot.id, "Results", false)!.threadId;
    f.busy.add(results);
    const waits = (elsewhere: boolean) => {
      const run = f.finished("NOTHING NEW", "Inbox brief", { resultsThreadId: results });
      if (elsewhere) f.reports.postedElsewhere({ ...run, status: "running" });
      notes.set(run.id, "A note from the app.");
      f.reports.runSettled({ ...run }, `turn-${run.id}`);
      expect(f.runs.get(run.id)!.report).toMatchObject({ state: "pending" });
      return run;
    };
    const sent = waits(true), plain = waits(false);
    f.store.patchTask(f.bot.id, results, { archivedAt: Date.now() });
    f.reports.flush();
    expect(f.runs.get(sent.id)!.report).toEqual({ state: "quiet", postedElsewhere: true });
    expect(f.runs.get(plain.id)!.report).toBeUndefined();
  });

  it("keeps a settled question a question when its write was interrupted before the report was recorded", () => {
    const f = fixture();
    const run = f.finished("I drafted a reply to Acme.\nNEEDS INPUT: Should I send it?");
    const reports = f.create();
    f.busy.add(f.main);
    reports.runSettled({ ...run }, `turn-${run.id}`);
    reports.settleHeld(run.id);
    const append = f.store.appendMessage.bind(f.store);
    f.store.appendMessage = ((threadId: string, message: Parameters<Store["appendMessage"]>[1]) => {
      append(threadId, message);
      throw new Error("interrupted after append");
    }) as Store["appendMessage"];
    f.busy.delete(f.main);
    expect(() => reports.flush()).toThrow("interrupted after append");
    f.store.appendMessage = append;
    expect(f.lines().at(-1)!.automation?.question).toBeUndefined();
    f.create().flush();
    expect(f.runs.get(run.id)!.report).toMatchObject({ state: "posted", notice: "question" });
  });

  it("counts a report sent elsewhere when the results chat is archived and the app adds a note", () => {
    const notes = new Map<string, string>();
    const f = fixture({ notes });
    const archived = f.store.createTask(f.bot.id, "Old results", false)!.threadId;
    f.store.patchTask(f.bot.id, archived, { archivedAt: Date.now() });
    const run = f.finished("NOTHING NEW", "Inbox brief", { resultsThreadId: archived });
    f.reports.postedElsewhere({ ...run, status: "running" });
    notes.set(run.id, "A note from the app.");
    f.reports.runSettled({ ...run }, `turn-${run.id}`);
    expect(f.notified).toHaveLength(1);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "quiet", postedElsewhere: true });
    const plain = f.finished("NOTHING NEW", "Inbox brief", { resultsThreadId: archived });
    notes.set(plain.id, "A note from the app.");
    f.reports.runSettled({ ...plain }, `turn-${plain.id}`);
    expect(f.runs.get(plain.id)!.report).toBeUndefined();
  });

  it("marks note-only reports as notes while a real reply with a note and an external note delivery remain alerts", () => {
    const notes = new Map<string, string>();
    const f = fixture({ notes });
    const SAID = "This note is the app's own, not the bot's reply.";
    const quietOnly = f.finished("NOTHING NEW");
    notes.set(quietOnly.id, SAID);
    f.reports.runSettled(quietOnly, `turn-${quietOnly.id}`);
    const quietLine = f.lines().at(-1)!;
    expect(quietLine.text).toBe(SAID);
    expect(f.runs.get(quietOnly.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: quietLine.id, notice: "note" });
    const replied = f.finished("Acme replied about the order.");
    notes.set(replied.id, SAID);
    f.reports.runSettled(replied, `turn-${replied.id}`);
    const repliedLine = f.lines().at(-1)!;
    expect(repliedLine.text).toBe(`Acme replied about the order.\n\n${SAID}`);
    expect(f.runs.get(replied.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: repliedLine.id });
    const external = f.finished("NOTHING NEW", "Inbox brief", { status: "running" });
    notes.set(external.id, SAID);
    f.reports.postedElsewhere({ ...external });
    f.runs.get(external.id)!.status = "completed";
    f.reports.runSettled({ ...f.runs.get(external.id)! }, `turn-${external.id}`);
    const externalLine = f.lines().at(-1)!;
    expect(externalLine.text).toBe(SAID);
    expect(f.runs.get(external.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: externalLine.id });
  });

  it("puts the app's own line under a completed run's reply, apart from the bot's words, and says it even when the reply is quiet", () => {
    const notes = new Map<string, string>();
    const f = fixture({ notes });
    const SAID = "\"Inbox brief\" can't use your PC because it isn't confirmed as yours: it was last changed or made outside your own chats. Open it and save it to make it yours again.";
    const replied = f.finished("No execution environment was mounted, so I couldn't check.");
    notes.set(replied.id, SAID);
    f.reports.runSettled(replied, `turn-${replied.id}`);
    const quiet = f.finished("NOTHING NEW");
    notes.set(quiet.id, SAID);
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    expect(f.lines().map((line) => [line.text, line.automation?.failed])).toEqual([
      [`No execution environment was mounted, so I couldn't check.\n\n${SAID}`, undefined],
      [SAID, undefined],
    ]);
    expect(f.notified.map((entry) => entry.detail)).toEqual([`Inbox brief: No execution environment was mounted, so I couldn't check.\n\n${SAID}`, `Inbox brief: ${SAID}`]);
    const nowhere = f.finished("Done.", "Orphan", { resultsThreadId: undefined });
    notes.set(nowhere.id, SAID);
    f.reports.runSettled(nowhere, `turn-${nowhere.id}`);
    expect(f.notified.at(-1)).toEqual({ kind: "done", threadId: nowhere.threadId, detail: `Done.\n\n${SAID}` });
    expect(notes.size).toBe(0);
  });

  it("says a run whose reply came back but a step failed was partly done, not that it didn't finish", () => {
    const f = fixture();
    const partly = f.finished(null, "Inbox brief", { status: "failed", error: "Stopped because the tool call failed.", partial: true });
    f.reports.runFailed(partly, "Stopped because the tool call failed.");
    expect(f.lines()).toEqual([expect.objectContaining({
      text: "This run was partly done: Stopped because the tool call failed.",
      automation: expect.objectContaining({ failed: true, partial: true }),
    })]);
    const broken = f.finished(null, "Other", { status: "failed", error: "Signed out" });
    f.reports.runFailed(broken, "Signed out");
    expect(f.lines()[1]).toMatchObject({ text: "This run didn't finish: Signed out" });
    expect(f.lines()[1]!.automation).not.toHaveProperty("partial");
  });

  it("posts one recovered line when a run with nothing new follows a failed run, and stays quiet after that", () => {
    const f = fixture();
    const failed = f.finished(null, "Inbox brief", { status: "failed", error: "Timed out" });
    f.reports.runFailed(failed, "it ran past its 25-minute limit.");
    const finishedAt = Date.UTC(2026, 9, 26, 2, 40);
    const ok = f.finished("Checked 14 emails.\nNOTHING NEW", "Inbox brief", { finishedAt });
    f.store.patchTask(f.bot.id, f.main, { unread: false });
    f.reports.runSettled(ok, `turn-${ok.id}`);
    expect(f.store.taskByThread(f.bot.id, f.main)?.unread, "a recovered line needs nothing from the person").toBe(false);
    for (let i = 0; i < 3; i++) {
      const later = f.finished("NOTHING NEW");
      f.reports.runSettled(later, `turn-${later.id}`);
      expect(f.runs.get(later.id)!.report).toEqual({ state: "quiet" });
    }
    expect(f.lines().map((line) => [line.text, line.automation?.runId, line.automation?.failed, line.automation?.recovered])).toEqual([
      ["This run didn't finish: it ran past its 25-minute limit.", failed.id, true, undefined],
      [recoveredText("Inbox brief", finishedAt), ok.id, undefined, true],
    ]);
    expect(f.lines()[1]!.textCode).toBeUndefined();
    expect(f.lines()[1]!.textParams).toBeUndefined();
    expect(f.runs.get(ok.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.lines()[1]!.id, notice: "recovery" });
    expect(f.wrote).toEqual([f.main, f.main]);
    expect(f.notified).toEqual([]);
  });

  it("keeps a run's alert posted elsewhere when a recovery line follows a prior failure", () => {
    const f = fixture();
    const failed = f.finished(null, "Inbox brief", { status: "failed", error: "Timed out" });
    f.reports.runFailed(failed, "it ran past its 25-minute limit.");
    const finishedAt = Date.UTC(2026, 9, 26, 2, 40);
    const ok = f.finished("Checked 14 emails.\nNOTHING NEW", "Inbox brief", { status: "running", finishedAt });
    f.reports.postedElsewhere({ ...ok });
    f.runs.get(ok.id)!.status = "completed";
    f.reports.runSettled({ ...f.runs.get(ok.id)! }, `turn-${ok.id}`);
    expect(f.lines().at(-1)).toMatchObject({ text: recoveredText("Inbox brief", finishedAt), automation: expect.objectContaining({ recovered: true }) });
    expect(f.runs.get(ok.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.lines().at(-1)!.id });
  });

  it("does not mark undelivered output as a report when its destination is missing or archived", () => {
    const f = fixture();
    const missing = f.finished("Acme replied.", "Orphan", { resultsThreadId: undefined });
    f.reports.runSettled(missing, `turn-${missing.id}`);
    expect(f.runs.get(missing.id)!.report).toBeUndefined();
    const archived = f.store.createTask(f.bot.id, "Archived reports", false)!.threadId;
    f.store.patchTask(f.bot.id, archived, { archivedAt: Date.now() });
    const archivedRun = f.finished("Acme replied again.", "Inbox brief", { resultsThreadId: archived });
    f.reports.runSettled(archivedRun, `turn-${archivedRun.id}`);
    expect(f.runs.get(archivedRun.id)!.report).toBeUndefined();
    expect(f.lines()).toEqual([]);
    expect(f.added()).toEqual([]);
    expect(f.notified).toHaveLength(2);
  });

  it("says a failed run and its recovery in the language of the chat's person", () => {
    const asked = new Set<string>();
    const f = fixture({ threadLanguage: (threadId) => { asked.add(threadId); return "de"; } });
    const failed = f.finished(null, "Posteingang", { status: "failed", error: "Timed out" });
    f.reports.runFailed(failed, "it ran past its 25-minute limit.");
    const finishedAt = Date.UTC(2026, 9, 26, 2, 40);
    const ok = f.finished("NOTHING NEW", "Posteingang", { finishedAt });
    f.reports.runSettled(ok, `turn-${ok.id}`);
    const plain = f.finished(null, "Posteingang", { status: "failed" });
    f.reports.runFailed(plain, "");
    expect(f.lines().map((line) => line.text)).toEqual([
      "Diese Ausführung wurde nicht beendet: it ran past its 25-minute limit.",
      recoveredText("Posteingang", finishedAt, "de"),
      "Diese Ausführung wurde nicht beendet.",
    ]);
    expect(recoveredText("Posteingang", finishedAt, "de")).toMatch(/^Wieder in Ordnung: Posteingang wurde um \d{1,2}:\d\d \S+ erfolgreich beendet$/);
    expect([...asked]).toEqual([f.main]);
  });

  it("says when a recovered run finished, in the host's clock", () => {
    expect(recoveredText("PAC flow driver", Date.UTC(2026, 9, 26, 2, 40))).toMatch(/^Recovered: PAC flow driver finished OK at \d{1,2}:\d\d [AP]M \S+$/);
  });

  it("posts no recovered line after another automation's failure, nor for a run with something to say, which posts only its reply", () => {
    const f = fixture();
    const other = f.finished(null, "Ops sweep", { status: "failed" });
    f.reports.runFailed(other, "");
    const quiet = f.finished("NOTHING NEW");
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    const failed = f.finished(null, "Inbox brief", { status: "failed" });
    f.reports.runFailed(failed, "");
    const spoke = f.finished("Acme replied.");
    f.reports.runSettled(spoke, `turn-${spoke.id}`);
    const after = f.finished("NOTHING NEW");
    f.reports.runSettled(after, `turn-${after.id}`);
    expect(f.lines().map((line) => line.text)).toEqual(["This run didn't finish.", "This run didn't finish.", "Acme replied."]);
    expect(f.lines().some((line) => line.automation?.recovered)).toBe(false);
  });

  it("still recovers when a card a later run copied into the chat came after the failure", () => {
    const f = fixture();
    const failed = f.finished(null, "Inbox brief", { status: "failed" });
    f.reports.runFailed(failed, "");
    const run = f.finished(null, "Inbox brief", { status: "running" });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card: { title: "Q", subtitle: "Which?", options: ["A"], requestId: "ask-1", requestType: "question" } });
    f.runs.get(run.id)!.status = "completed";
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "NOTHING NEW", turnId: "last", turnTerminal: true });
    f.reports.runSettled(f.runs.get(run.id)!, "last");
    expect(f.lines().map((line) => line.automation?.recovered ?? line.automation?.failed ?? line.automation?.needsYou)).toEqual([true, true, true]);
    expect(f.lines().at(-1)!.text).toMatch(/^Recovered: Inbox brief finished OK at /);
  });

  it("recovers from a failure of an overlapping run queued behind this run's own card copy", () => {
    const f = fixture();
    f.busy.add(f.main);
    const slow = f.finished(null, "Inbox brief", { status: "running" });
    f.store.appendMessage(slow.threadId!, { role: "bot", kind: "options", card: { title: "Q", subtitle: "Which?", options: ["A"], requestId: "ask-1", requestType: "question" } });
    const failed = f.finished(null, "Inbox brief", { status: "failed" });
    f.reports.runFailed(failed, "");
    f.runs.get(slow.id)!.status = "completed";
    f.store.appendMessage(slow.threadId!, { role: "bot", kind: "text", text: "NOTHING NEW", turnId: "last", turnTerminal: true });
    f.reports.runSettled(f.runs.get(slow.id)!, "last");
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.lines().map((line) => [line.automation?.runId, line.kind, line.automation?.failed ?? false, line.automation?.recovered ?? false])).toEqual([
      [slow.id, "options", false, false], [failed.id, "text", true, false], [slow.id, "text", false, true],
    ]);
  });

  it("recovers after a failure that is still waiting on a busy chat, in order, and after a restart", () => {
    const f = fixture();
    f.busy.add(f.main);
    const failed = f.finished(null, "Inbox brief", { status: "failed" });
    f.reports.runFailed(failed, "");
    const ok = f.finished("NOTHING NEW");
    f.reports.runSettled(ok, `turn-${ok.id}`);
    const failedAgain = f.finished(null, "Inbox brief", { status: "failed" });
    f.reports.runFailed(failedAgain, "");
    expect(f.runs.get(ok.id)!.report).toEqual({ state: "pending", replyId: f.store.activePath(ok.threadId!).at(-1)!.id });
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.lines().map((line) => [line.automation?.runId, line.automation?.failed ?? false, line.automation?.recovered ?? false])).toEqual([
      [failed.id, true, false], [ok.id, false, true], [failedAgain.id, true, false],
    ]);
    const quiet = f.finished("NOTHING NEW");
    f.runs.get(quiet.id)!.report = { state: "pending" };
    f.create().flush();
    expect(f.lines().at(-1)).toMatchObject({ automation: { runId: quiet.id, recovered: true } });
    expect(f.lines()).toHaveLength(4);
  });

  it("copies a card the run waits on into the chat, routes the answer to the run, and keeps the copy in step", () => {
    const f = fixture();
    const run = f.finished(null, "Inbox brief", { status: "running" });
    const card = { title: "Your bot has a question", subtitle: "Which account?", options: ["Work", "Home"], requestId: "ask-1", requestType: "question" as const };
    const original = f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card });
    const copy = f.store.messagesFor(f.main).find((message) => message.card?.requestId === "ask-1");
    expect(copy).toMatchObject({ kind: "options", card, automation: expect.objectContaining({ runId: run.id, needsYou: true, executionThreadId: run.threadId }) });
    expect(f.reports.answeredIn(f.main, "ask-1")).toBe(run.threadId);
    expect(f.reports.answeredIn(f.main, "other")).toBe(f.main);
    expect(f.reports.answeredIn(run.threadId!, "ask-1")).toBe(run.threadId);
    f.store.patchMessage(run.threadId!, original.id, { card: { ...card, answered: "answer", answeredText: "Work" } });
    expect(f.store.messagesFor(f.main).find((message) => message.id === copy!.id)?.card).toEqual({ ...card, answered: "answer", answeredText: "Work" });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card: { ...card, requestId: "ask-2", answered: "allow" } });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card: { ...card, requestId: "ask-3", autoApplied: true } });
    expect(f.store.messagesFor(f.main).filter((message) => message.kind === "options")).toHaveLength(1);
  });

  it("keeps an earlier run's card copy in step after a later run reuses its conversation", () => {
    const f = fixture();
    const first = f.finished(null, "Inbox brief", { status: "running" });
    const card = { title: "Update skill \"notes\"?", subtitle: "Keeps notes short.", options: ["Update", "Deny"], requestId: "skill-1", tool: "stage_skill" };
    const original = f.store.appendMessage(first.threadId!, { role: "bot", kind: "options", card });
    const copy = f.store.messagesFor(f.main).find((message) => message.card?.requestId === "skill-1")!;
    f.runs.get(first.id)!.status = "completed";
    const later = f.finished(null, "Inbox brief", { status: "running", threadId: first.threadId });
    f.store.patchTask(f.bot.id, first.threadId!, { routineRunId: later.id });
    f.store.patchMessage(first.threadId!, original.id, { card: { ...card, answered: "allow" } });
    const updated = f.store.messagesFor(f.main).find((message) => message.id === copy.id);
    expect(updated?.card).toEqual({ ...card, answered: "allow" });
    expect(updated?.automation).not.toHaveProperty("needsYou");
  });

  describe("widgets a run showed", () => {
    const widget = (name = "Pick a time") => ({ v: 1 as const, root: { type: "Card", title: name, children: [{ type: "Button", label: "8 PM", onClickAction: { type: "time", payload: {} } }] } as never });
    const show = (f: ReturnType<typeof fixture>, run: RoutineRun, title = "Pick a time", at?: number) =>
      f.store.appendMessage(run.threadId!, { role: "bot", kind: "widget", text: title, widget: widget(title), ...(at === undefined ? {} : { at }) });

    it("copies the card under the reply line, linked back to the original", () => {
      const f = fixture();
      const run = f.finished("Two new orders.");
      const original = show(f, run);
      f.reports.runSettled(run, `turn-${run.id}`);
      expect(f.added().map((message) => [message.kind, message.text])).toEqual([["text", "Two new orders."], ["widget", "Pick a time"]]);
      const copy = f.added()[1]!;
      expect(copy).toMatchObject({ role: "bot", widget: original.widget, automation: { runId: run.id, copyOf: original.id, name: "Inbox brief" } });
      expect(copy.automation?.needsYou).toBeUndefined();
      expect(f.runs.get(run.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.added()[0]!.id });
      expect(f.wrote).toEqual([f.main]);
    });

    it("reports a run that only showed a card with no empty text line", () => {
      const f = fixture();
      const run = f.finished(null);
      show(f, run);
      f.runs.get(run.id)!.status = "completed";
      f.reports.runSettled(run);
      expect(f.added().map((message) => message.kind)).toEqual(["widget"]);
      expect(f.runs.get(run.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: f.added()[0]!.id });
      expect(f.notified).toEqual([{ kind: "done", threadId: f.main, detail: "Inbox brief: Pick a time" }]);
    });

    it("does not copy a later run's widget under an earlier held alert", () => {
      const f = fixture();
      f.busy.add(f.main);
      const startedAt = Date.now();
      const first = f.finished("Price dropped.", "Inbox brief", { status: "running", startedAt });
      f.runs.get(first.id)!.finishedAt = startedAt + 1_000;
      f.runs.get(first.id)!.status = "completed";
      f.reports.runSettled({ ...f.runs.get(first.id)! }, `turn-${first.id}`);
      expect(f.runs.get(first.id)!.report).toMatchObject({ state: "pending" });
      const second = f.finished(null, "Inbox brief", { status: "running", threadId: first.threadId, startedAt: startedAt + 2_000 });
      f.store.patchTask(f.bot.id, first.threadId!, { routineRunId: second.id });
      const turnSecond = `turn-${second.id}`;
      const original = show(f, second, "Next step", startedAt + 3_000);
      f.store.appendMessage(first.threadId!, { role: "bot", kind: "text", text: "Here is the next step.", turnId: turnSecond, turnTerminal: true });
      f.runs.get(second.id)!.finishedAt = startedAt + 4_000;
      f.runs.get(second.id)!.status = "completed";
      f.reports.runSettled({ ...f.runs.get(second.id)! }, turnSecond);
      expect(f.runs.get(second.id)!.report).toMatchObject({ state: "pending" });
      expect(f.added()).toEqual([]);
      f.busy.delete(f.main);
      f.reports.flush();
      const copies = f.added().filter((message) => message.automation?.copyOf === original.id);
      expect(copies.map((copy) => copy.automation?.runId)).toEqual([second.id]);
      const firstLine = f.added().find((message) => message.automation?.runId === first.id && !message.automation.copyOf)!;
      expect(firstLine.text).toBe("Price dropped.");
      expect(f.runs.get(first.id)!.report).toEqual({ state: "posted", threadId: f.main, messageId: firstLine.id });
    });

    it("copies a run's own card after a restart", () => {
      const f = fixture();
      f.busy.add(f.main);
      const run = f.finished("Fresh news.");
      const original = show(f, run);
      f.runs.get(run.id)!.finishedAt = Date.now() + 1_000;
      f.reports.runSettled(run, `turn-${run.id}`);
      expect(f.added()).toEqual([]);
      f.busy.delete(f.main);
      f.create().flush();
      expect(f.added().map((message) => [message.kind, message.text])).toEqual([["text", "Fresh news."], ["widget", "Pick a time"]]);
      const copy = f.added().find((message) => message.kind === "widget")!;
      expect(copy).toMatchObject({ automation: { runId: run.id, copyOf: original.id } });
    });

    it("leaves out a card an earlier run showed in a reused conversation", () => {
      const f = fixture();
      const run = f.finished("Fresh news.", "Inbox brief", { startedAt: Date.now() });
      show(f, run, "Old card", Date.now() - 60_000);
      show(f, run, "New card", Date.now() + 1);
      f.reports.runSettled(run, `turn-${run.id}`);
      expect(f.added().map((message) => message.text)).toEqual(["Fresh news.", "New card"]);
    });

    it("posts nothing twice when a pending report is written again after a restart", () => {
      const f = fixture();
      const run = f.finished(null);
      show(f, run);
      f.reports.runSettled(run);
      f.runs.get(run.id)!.report = { state: "pending" };
      f.create().flush();
      expect(f.added()).toHaveLength(1);
      const texted = f.finished("Done.");
      show(f, texted);
      f.reports.runSettled(texted, `turn-${texted.id}`);
      f.runs.get(texted.id)!.report = { state: "pending" };
      f.create().flush();
      expect(f.added().map((message) => message.kind)).toEqual(["widget", "text", "widget"]);
    });

    it("keeps an unpressed copy in step with the original, and leaves a pressed one alone", () => {
      const f = fixture();
      const run = f.finished("Done.");
      const original = show(f, run);
      f.reports.runSettled(run, `turn-${run.id}`);
      const copyId = f.added()[1]!.id;
      const copy = () => f.store.messagesFor(f.main).find((message) => message.id === copyId)!;
      f.store.patchMessage(run.threadId!, original.id, { text: "Pick a day", widget: { ...widget("Pick a day"), rev: 1 } });
      expect(copy()).toMatchObject({ text: "Pick a day", widget: { rev: 1 } });
      const settled = { ref: "a", label: "8 PM", tone: "neutral", at: 1 } as never;
      f.store.patchMessage(f.main, copyId, { widget: { ...copy().widget!, settled } });
      f.store.patchMessage(run.threadId!, original.id, { text: "Pick later", widget: { ...widget("Pick later"), rev: 2 } });
      expect(copy()).toMatchObject({ text: "Pick a day", widget: { settled: { label: "8 PM" } } });
    });

    function queuedWidgets() {
      const f = fixture();
      f.busy.add(f.main);
      const first = f.finished("First report.");
      f.reports.runSettled(first, `turn-${first.id}`);
      const later = f.finished(null, "Inbox brief", { threadId: first.threadId });
      f.store.patchTask(f.bot.id, later.threadId!, { routineRunId: later.id });
      const original = show(f, later);
      f.reports.runSettled(later, `turn-${later.id}`);
      expect(f.added()).toHaveLength(0);
      f.busy.delete(f.main);
      f.reports.flush();

      const copies = () => f.added().filter((message) => message.automation?.copyOf === original.id);
      expect(copies().map((copy) => copy.automation?.runId)).toEqual([first.id, later.id]);
      return { f, later, original, copies };
    }

    const confirmation = (label: string) => ({
      v: 1 as const,
      root: { type: "Card", id: "card", confirm: { label, action: { type: "pick", payload: { label } } } },
    });

    it("reopens only the copy answered by the cancelled source press", () => {
      const { f, later, original, copies } = queuedWidgets();
      const thread = later.threadId!;
      f.store.patchMessage(thread, original.id, { widget: confirmation("Monday") });
      const [, independent] = copies();
      const local = prepareWidgetPress(f.store, f.main, { messageId: independent.id, ref: "confirm", rev: 1 }, "local");
      const source = prepareWidgetPress(f.store, thread, { messageId: original.id, ref: "confirm" }, "source");
      if (!local.ok || !source.ok) throw new Error("expected both presses to be accepted");
      local.settle("other");
      source.settle("queued");
      expect(copies().map((row) => row.widget?.settled?.queueId)).toEqual(["queued", "other"]);
      reopenCancelledPress(f.store, thread, "queued");
      expect(copies().map((row) => row.widget?.settled?.queueId)).toEqual([undefined, "other"]);
      const [reopened] = copies();
      expect(prepareWidgetPress(f.store, f.main, { messageId: reopened.id, ref: "confirm", rev: reopened.widget?.rev }, "again").ok).toBe(true);
    });

    it("does not settle replacement controls when an earlier press finishes", () => {
      const { f, later, original, copies } = queuedWidgets();
      f.store.patchMessage(later.threadId!, original.id, { widget: confirmation("Monday") });
      const action = { messageId: copies()[0].id, ref: "confirm", rev: 1 };
      const pending = prepareWidgetPress(f.store, f.main, action, "monday");
      if (!pending.ok) throw new Error(pending.error);
      expect(pending.settles).toBe(true);
      f.store.patchMessage(later.threadId!, original.id, { widget: confirmation("Tuesday") });
      pending.settle();
      expect(copies()[0].widget?.settled).toBeUndefined();
      expect(prepareWidgetPress(f.store, f.main, { ...action, rev: 2 }, "tuesday")).toMatchObject({ ok: true, label: "Tuesday" });
    });

    it("rejects a press on an older copy after independent edits reach the same revision", () => {
      const { f, later, original, copies } = queuedWidgets();
      const [older] = copies();
      const press = { messageId: older.id, ref: "pick", rev: 1 };
      const choice = (label: string) => ({
        v: 1 as const, rev: 1,
        root: { type: "Card", id: "card", children: [{ type: "Button", id: "pick", label, onClickAction: { type: label, payload: {} } }] },
      });
      f.store.patchMessage(f.main, older.id, { widget: choice("Monday") });
      expect(prepareWidgetPress(f.store, f.main, press, undefined).ok).toBe(true);
      f.store.patchMessage(later.threadId!, original.id, { widget: choice("Tuesday") });
      expect(prepareWidgetPress(f.store, f.main, press, undefined)).toMatchObject({ ok: false, status: 409 });
      expect(prepareWidgetPress(f.store, f.main, { ...press, rev: 2 }, undefined).ok).toBe(true);
      expect(copies()[1].widget?.rev).toBe(1);
    });

    it.each([0, 1])("refreshes the other widget copy when writing copy %i fails", (index) => {
      const { f, later, original, copies } = queuedWidgets();
      const failedId = copies()[index]!.id;
      const patch = f.store.patchMessage.bind(f.store);
      const error = new Error("failed widget write");
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const writer = vi.spyOn(f.store, "patchMessage").mockImplementation((...args) => {
        if (args[1] === failedId) throw error;
        return patch(...args);
      });
      try {
        f.store.patchMessage(later.threadId!, original.id, { text: "Pick a day", widget: { ...widget("Pick a day"), rev: 1 } });
        expect(copies()[1 - index]).toMatchObject({ text: "Pick a day", widget: { rev: 1 } });
        expect(writer.mock.calls.filter(([thread]) => thread === f.main).map(([, id]) => id)).toEqual([copies()[1]!.id, copies()[0]!.id]);
        expect(log).toHaveBeenCalledWith("store: change listener threw", error);
      } finally {
        writer.mockRestore();
        log.mockRestore();
      }
    });

    it("updates every unpressed copy of a widget when reports wait behind a busy chat", () => {
      const { f, later, original, copies } = queuedWidgets();
      f.store.patchMessage(later.threadId!, original.id, { text: "Pick a day", widget: { ...widget("Pick a day"), rev: 1 } });
      expect(copies().map((copy) => copy.text)).toEqual(["Pick a day", "Pick a day"]);

      const pressed = copies()[0]!;
      const settled = { ref: "a", label: "8 PM", tone: "submit", at: 1 } as const;
      f.store.patchMessage(f.main, pressed.id, { widget: { ...pressed.widget!, settled } });
      f.store.patchMessage(later.threadId!, original.id, { text: "Pick later", widget: { ...widget("Pick later"), rev: 2 } });
      expect(copies()).toMatchObject([
        { text: "Pick a day", widget: { rev: 1, settled } },
        { text: "Pick later", widget: { rev: 2 } },
      ]);
    });

    it("keeps an earlier run's copy in step after a later run reuses its conversation", () => {
      const f = fixture();
      const run = f.finished("Done.");
      const original = show(f, run);
      f.reports.runSettled(run, `turn-${run.id}`);
      const copyId = f.added()[1]!.id;
      const later = f.finished(null, "Inbox brief", { status: "running", threadId: run.threadId });
      f.store.patchTask(f.bot.id, run.threadId!, { routineRunId: later.id });
      f.store.patchMessage(run.threadId!, original.id, { text: "Pick a day", widget: { ...widget("Pick a day"), rev: 1 } });
      expect(f.store.messagesFor(f.main).find((message) => message.id === copyId)).toMatchObject({ text: "Pick a day", widget: { rev: 1 } });
    });

    it("keeps a run quiet that ends on NOTHING NEW even when it showed a card", () => {
      const f = fixture();
      const run = f.finished("NOTHING NEW");
      show(f, run);
      f.reports.runSettled(run, `turn-${run.id}`);
      expect(f.added()).toEqual([]);
      expect(f.runs.get(run.id)!.report).toEqual({ state: "quiet" });
    });
  });

  it("names a sign-in, connection or credential card the run waits on, and stops saying it needs the person once that card settles", () => {
    const f = fixture();
    const run = f.finished(null, "Dashboard check", { status: "running" });
    const signIn = f.store.appendMessage(run.threadId!, { role: "bot", kind: "signin", text: "Sign in", signIn: { url: "https://example.com", site: "example.com", place: "browser", reason: "the dashboard is behind a login" } });
    const connect = f.store.appendMessage(run.threadId!, { role: "bot", kind: "connector", connector: { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "resume-key-1" } });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "secret", secret: { target: "xaiApiKey", label: "xAI API key", description: "", placeholder: "", helpUrl: "", requestKey: "secret-1" } });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "signin", text: "Sign in", signIn: { url: "https://done.example", site: "done.example", place: "browser", done: true } });
    expect(f.lines().map((line) => [line.text, line.automation?.needsYou, line.automation?.copyOf])).toEqual([
      ["I need you to sign in to example.com: the dashboard is behind a login.", true, signIn.id],
      ["I need you to connect Gmail.", true, connect.id],
      ["I need your xAI API key.", true, expect.any(String)],
    ]);
    expect(f.wrote).toEqual([f.main, f.main, f.main]);
    f.store.patchMessage(run.threadId!, signIn.id, { signIn: { ...signIn.signIn!, done: true } });
    f.store.patchMessage(run.threadId!, connect.id, { connector: { ...connect.connector!, status: "authorizing" } });
    expect(f.lines().map((line) => line.automation?.needsYou)).toEqual([undefined, true, true]);
    f.store.patchMessage(run.threadId!, connect.id, { connector: { ...connect.connector!, status: "connected" } });
    expect(f.lines().map((line) => line.automation?.needsYou)).toEqual([undefined, undefined, true]);
    f.runs.get(run.id)!.status = "completed";
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "The dashboard looks fine.", turnId: "last", turnTerminal: true });
    f.reports.runSettled(f.runs.get(run.id)!, "last");
    expect(f.lines().at(-1)).toMatchObject({ text: "The dashboard looks fine.", automation: { runId: run.id } });
    expect(f.lines().at(-1)?.automation).not.toHaveProperty("copyOf");
  });

  it("names a card the run waits on in the language of the chat's person", () => {
    const f = fixture({ threadLanguage: () => "de" });
    const run = f.finished(null, "Dashboard check", { status: "running" });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "signin", text: "Sign in", signIn: { url: "https://example.com", site: "example.com", place: "browser", reason: "das Dashboard braucht eine Anmeldung" } });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "connector", connector: { slug: "clarity", label: "Microsoft Clarity", description: "", status: "required", resumeKey: "resume-key-1" } });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "secret", secret: { target: "xaiApiKey", label: "xAI API key", description: "", placeholder: "", helpUrl: "", requestKey: "secret-1" } });
    expect(f.lines().map((line) => line.text)).toEqual([
      "Bitte melde dich bei example.com an: das Dashboard braucht eine Anmeldung.",
      "Bitte verbinde Microsoft Clarity.",
      "Bitte hinterlege xAI API key.",
    ]);
  });

  it("copies a card into a busy chat only after its turn, and not at all once it was answered elsewhere", () => {
    const f = fixture();
    const run = f.finished(null, "Inbox brief", { status: "running" });
    f.busy.add(f.main);
    const card = { title: "Approval needed", subtitle: "Send the reply", options: ["Allow", "Deny"], requestId: "ask-1", requestType: "permission" as const, tool: "Gmail" };
    const first = f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card: { ...card, requestId: "ask-2" } });
    expect(f.added()).toEqual([]);
    f.store.patchMessage(run.threadId!, first.id, { card: { ...card, answered: "allow" } });
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.added().map((message) => message.card?.requestId)).toEqual(["ask-2"]);
  });

  it("does not copy cards from a conversation the person took over", () => {
    const f = fixture();
    const run = f.finished(null, "Inbox brief", { status: "running" });
    f.store.patchTask(f.bot.id, run.threadId!, { routineRunId: undefined });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card: { title: "Q", subtitle: "Which?", options: [], requestId: "ask-1", requestType: "question" } });
    expect(f.added()).toEqual([]);
  });

  it.each([
    { answered: "answer", answeredText: "Work" },
    { dismissed: true },
    { expired: true },
  ])("settles a copied question after the person took over: %j", (resolution) => {
    const f = fixture();
    const run = f.finished(null, "Inbox brief", { status: "waiting" });
    const card = { title: "Question", subtitle: "Which account?", options: ["Work"], requestId: "ask-1", requestType: "question" as const };
    const original = f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card });
    const [copy] = f.lines();
    expect(copy?.automation).toMatchObject({ copyOf: original.id, needsYou: true });
    f.store.patchTask(f.bot.id, run.threadId!, { routineRunId: undefined });
    f.store.patchTask(f.bot.id, f.main, { unread: false });

    f.store.patchMessage(run.threadId!, original.id, { card: { ...card, ...resolution } });

    expect(f.lines()).toEqual([expect.objectContaining({ id: copy!.id, card: { ...card, ...resolution } })]);
    expect(f.lines()[0]!.automation).not.toHaveProperty("needsYou");
    expect(f.store.taskByThread(f.bot.id, f.main)?.unread).toBe(false);
    expect(f.notified).toEqual([]);
  });

  it.each([
    { kind: "signin", text: "Sign in", signIn: { url: "https://example.com", site: "example.com", place: "browser" } },
    { kind: "connector", connector: { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "resume-key-1" } },
    { kind: "secret", secret: { target: "xaiApiKey", label: "xAI API key", description: "", placeholder: "", helpUrl: "", requestKey: "secret-1" } },
  ] as const)("stops saying a copied $kind line needs the person when that card settles after the person took over", (waiting) => {
    const f = fixture();
    const run = f.finished(null, "Dashboard check", { status: "waiting" });
    const original = f.store.appendMessage(run.threadId!, { role: "bot", ...waiting } as Parameters<typeof f.store.appendMessage>[1]);
    const [line] = f.lines();
    expect(line?.automation).toMatchObject({ copyOf: original.id, needsYou: true });
    f.store.patchTask(f.bot.id, run.threadId!, { routineRunId: undefined });

    if (waiting.kind === "signin") f.store.patchMessage(run.threadId!, original.id, { signIn: { ...waiting.signIn, done: true } });
    else if (waiting.kind === "connector") f.store.patchMessage(run.threadId!, original.id, { connector: { ...waiting.connector, status: "connected" } });
    else f.store.patchMessage(run.threadId!, original.id, { secret: { ...waiting.secret, provided: true } });

    expect(f.lines()).toHaveLength(1);
    expect(f.lines()[0]!.automation).not.toHaveProperty("needsYou");
    expect(f.notified).toEqual([]);
  });

  it("keeps saying a copied sign-in line needs the person while that sign-in still waits after the takeover", () => {
    const f = fixture();
    const run = f.finished(null, "Dashboard check", { status: "waiting" });
    const signIn = { url: "https://example.com", site: "example.com", place: "browser" } as const;
    const original = f.store.appendMessage(run.threadId!, { role: "bot", kind: "signin", text: "Sign in", signIn });
    f.store.patchTask(f.bot.id, run.threadId!, { routineRunId: undefined });

    f.store.patchMessage(run.threadId!, original.id, { signIn: { ...signIn, reason: "the dashboard is behind a login" } });

    expect(f.lines()[0]!.automation).toMatchObject({ needsYou: true });
  });

  it("clears a copied sign-in line whose sign-in settled while the server was down, on startup", () => {
    const f = fixture();
    const run = f.finished(null, "Dashboard check", { status: "waiting" });
    const signIn = { url: "https://example.com", site: "example.com", place: "browser" } as const;
    const original = f.store.appendMessage(run.threadId!, { role: "bot", kind: "signin", text: "Sign in", signIn });
    const stillWaiting = f.store.appendMessage(run.threadId!, { role: "bot", kind: "connector", connector: { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "resume-key-2" } });
    f.store.patchTask(f.bot.id, run.threadId!, { routineRunId: undefined });
    f.offline();
    f.store.patchMessage(run.threadId!, original.id, { signIn: { ...signIn, done: true } });
    f.online();
    expect(f.lines().map((line) => line.automation?.needsYou)).toEqual([true, true]);

    const restarted = f.create();
    restarted.flush();

    const [settledLine, waitingLine] = f.lines();
    expect(settledLine!.automation?.copyOf).toBe(original.id);
    expect(settledLine!.automation).not.toHaveProperty("needsYou");
    expect(waitingLine!.automation).toMatchObject({ copyOf: stillWaiting.id, needsYou: true });
    expect(f.notified).toEqual([]);
  });

  describe("at a start, before any conversation is loaded", () => {
    const question = (requestId: string) => ({ title: "Question", subtitle: "Which account?", options: ["Work"], requestId, requestType: "question" as const });
    const signIn = { url: "https://example.com", site: "example.com", place: "browser" } as const;
    /** A question and a sign-in the run asked, both copied into the chat; `settle` answers them in the run's conversation. */
    const asked = (f: ReturnType<typeof fixture>, run: RoutineRun) => {
      const card = question(`ask-${run.id}`);
      const option = f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card });
      const line = f.store.appendMessage(run.threadId!, { role: "bot", kind: "signin", text: "Sign in", signIn });
      return () => {
        f.store.patchMessage(run.threadId!, option.id, { card: { ...card, answered: "Work" } });
        f.store.patchMessage(run.threadId!, line.id, { signIn: { ...signIn, done: true } });
      };
    };
    /** A sign-in answered while the server was down, copied to a chat behind so many lines, or asked after so many cards. */
    const answeredBehind = (f: ReturnType<typeof fixture>, { lines = 0, cards = 0 }) => {
      const run = f.finished("Checked.", "Dashboard check", { status: "waiting" });
      f.reports.flush(); // what this server checks at its own start is over before the rows below are written
      for (let card = 0; card < cards; card++) f.store.appendMessage(run.threadId!, { role: "bot", kind: "secret", secret: { label: `Key ${card}`, provided: true } as Message["secret"] });
      for (let line = 0; line < lines; line++) f.store.appendMessage(f.main, { role: "bot", kind: "text", text: `Line ${line}` });
      const settle = asked(f, run);
      f.offline();
      settle();
      f.online();
    };
    /** The server started again: the conversations it reads whole while the reports are first flushed. */
    const start = (f: ReturnType<typeof fixture>) => {
      const store = new Store(selection), { flush } = f.create(store), whole = vi.spyOn(ThreadCache.prototype, "load");
      try {
        flush();
        return { flush, read: whole.mock.calls.map(([threadId]) => threadId), needsYou: (threadId: string) => store.messagesFor(threadId).filter((message) => message.automation?.needsYou).length };
      } finally { whole.mockRestore(); }
    };

    it("reads no conversation when every copied card says what its original says", () => {
      const f = fixture();
      asked(f, f.finished("Checked.", "Inbox brief", { status: "waiting" }))();
      asked(f, f.finished("Checked.", "Dashboard check", { status: "waiting" }));
      expect(f.lines().map((line) => line.automation?.needsYou)).toEqual([undefined, undefined, true, true]);

      const { read, needsYou } = start(f);

      expect(read).toEqual([]);
      expect(needsYou(f.main)).toBe(2);
    });

    it("puts right what was answered while the server was down, reading only the chat that needs it", () => {
      const f = fixture();
      const other = f.store.createTask(f.bot.id, "Other chat", false)!.threadId;
      const first = f.finished("Checked.", "Inbox brief", { status: "waiting" });
      const settleFirst = asked(f, first);
      // A later run of an automation that goes on in the same conversation.
      const second = f.finished(null, "Inbox brief", { status: "waiting", threadId: first.threadId });
      f.store.patchTask(f.bot.id, first.threadId!, { routineRunId: second.id });
      const settleSecond = asked(f, second);
      asked(f, f.finished("Checked.", "Dashboard check", { status: "waiting", resultsThreadId: other }))();
      // This one reports to the other chat by now: what it left in the first is no longer its to change.
      const moved = f.finished("Checked.", "Stock check", { status: "waiting" });
      const settleMoved = asked(f, moved);
      f.runs.get(moved.id)!.resultsThreadId = other;
      f.offline();
      settleFirst();
      settleSecond();
      settleMoved();
      f.online();
      expect(f.lines().filter((line) => line.automation?.needsYou)).toHaveLength(6);

      const { read, needsYou } = start(f);

      expect(read).toEqual([f.main]);
      expect(needsYou(f.main)).toBe(2);
    });

    it.each([
      { what: "hundreds of lines said in the hour before a card", lines: 500 },
      { what: "hundreds of cards asked before", cards: 300 },
    ])("lets the server answer before it has read $what", async (behind) => {
      const f = fixture();
      answeredBehind(f, behind);

      const { needsYou } = start(f);

      expect(needsYou(f.main), "the copied sign-in line is not looked at yet").toBe(1);
      await vi.waitFor(() => { expect(needsYou(f.main)).toBe(0); }, 10_000);
    });

    it("looks for the copied lines again after a backup closed the database in the middle, a few times at most", async () => {
      const f = fixture();
      answeredBehind(f, { lines: 500 });
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      const cutShort = () => said.mock.calls.filter(([line]) => String(line).includes("could not check every copied card")).length;
      const backup = async (times: number) => {
        closeMessageDb();
        await vi.waitFor(() => { expect(cutShort()).toBe(times); }, 10_000);
      };
      try {
        const first = start(f);
        await backup(1);
        first.flush();
        first.flush();
        await vi.waitFor(() => { expect(first.needsYou(f.main)).toBe(0); }, 10_000);
        expect(cutShort()).toBe(1);

        answeredBehind(f, { lines: 500 });
        const second = start(f);
        await backup(2);
        second.flush();
        await backup(3);
        second.flush();
        await backup(4);
        second.flush();
        for (let turn = 0; turn < 20; turn++) await new Promise((next) => setImmediate(next));
        expect(cutShort()).toBe(4);
        expect(second.needsYou(f.main)).toBe(1);
      } finally { said.mockRestore(); }
    });
  });

  it("reconciles only matching, already copied questions on startup", () => {
    const f = fixture();
    const run = f.finished(null, "Inbox brief", { status: "waiting" });
    const card = { title: "Question", subtitle: "Which account?", options: ["Work"], requestId: "ask-1", requestType: "question" as const };
    const original = f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card });
    const stillOpen = f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card: { ...card, requestId: "ask-2" } });
    const [copy, openCopy] = f.lines();
    expect(openCopy?.automation?.copyOf).toBe(stillOpen.id);
    f.store.patchTask(f.bot.id, run.threadId!, { routineRunId: undefined });
    f.offline();
    const settled = { ...card, expired: true };
    f.store.patchMessage(run.threadId!, original.id, { card: settled });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card: { ...settled, requestId: "never-copied" } });
    const mismatched = f.store.appendMessage(f.main, {
      role: "bot", kind: "options", card: { ...card, requestId: "different-request" }, automation: copy!.automation,
    });
    expect(f.lines()[0]?.card).toEqual(card);
    f.online();

    const restarted = f.create();
    restarted.flush();
    expect(f.lines()).toEqual([expect.objectContaining({ id: copy!.id, card: settled }), openCopy, mismatched]);
    expect(f.lines()[0]!.automation).not.toHaveProperty("needsYou");
    const patched = f.lines()[0];
    f.create().flush();
    expect(f.lines()[0]).toBe(patched);
    expect(f.notified).toEqual([]);
  });

  it.each([
    { answered: "allow" },
    { answered: "deny" },
    { answered: "unavailable", dismissed: true },
    { expired: true },
  ] as const)("settles a copied approval card and clears needsYou while running and after takeover: %j", (resolution) => {
    for (const tookOver of [false, true]) {
      const f = fixture();
      const run = f.finished(null, "Inbox brief", { status: "waiting" });
      const card = {
        title: "Send on your behalf?",
        subtitle: "Send email via Gmail",
        options: ["Allow", "Deny"],
        requestId: "approval-1",
        tool: "mcp__composio__COMPOSIO_PROXY_EXECUTE",
      };
      const original = f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card });
      const [copy] = f.lines();
      expect(copy?.automation).toMatchObject({ copyOf: original.id, needsYou: true });
      if (tookOver) f.store.patchTask(f.bot.id, run.threadId!, { routineRunId: undefined });
      f.store.patchTask(f.bot.id, f.main, { unread: false });

      f.store.patchMessage(run.threadId!, original.id, { card: { ...card, ...resolution } });

      expect(f.lines()).toEqual([expect.objectContaining({ id: copy!.id, card: { ...card, ...resolution } })]);
      expect(f.lines()[0]!.automation).not.toHaveProperty("needsYou");
      expect(f.store.taskByThread(f.bot.id, f.main)?.unread).toBe(false);
      expect(f.notified).toEqual([]);
    }
  });

  it.each(["live", "restart"])("settles only matching skill copies after run history expires (%s)", (when) => {
    const f = fixture();
    const run = f.finished(null);
    const threadId = run.threadId!;
    const originals = ["allow", "deny", "waiting", "other-stage"].map((requestId) => f.store.appendMessage(threadId, {
      role: "bot", kind: "options",
      card: {
        title: "Enable skill?", subtitle: "", options: ["Enable", "Deny"], tool: "create_skill", requestId,
        skillRequest: { version: 1, requestId, botId: f.bot.id, threadId, stagedId: requestId, action: "create", name: requestId, gist: "", warnings: [], createdAt: 1 },
      },
    }));
    expect(f.lines()).toHaveLength(4);
    const mismatched = f.lines()[3]!;
    f.store.patchMessage(f.main, mismatched.id, { card: { ...mismatched.card!, skillRequest: { ...mismatched.card!.skillRequest!, stagedId: "another" } } });
    const other = f.store.createBot({ name: "Other" });
    const first = f.lines()[0]!;
    const foreign = f.store.appendMessage(other.threadId, { role: "bot", kind: "options", card: first.card, automation: first.automation });
    f.runs.delete(run.id);
    if (when === "restart") f.offline();
    for (const original of originals) {
      if (original.card!.requestId === "waiting") continue;
      const deny = original.card!.requestId === "deny";
      f.store.patchMessage(threadId, original.id, { card: { ...original.card!, answered: deny ? "deny" : "allow", dismissed: deny } });
    }
    if (when === "restart") {
      expect(f.lines().every((message) => message.automation?.needsYou)).toBe(true);
      f.online();
      f.create().flush();
    }

    expect(f.lines().map((message) => message.card?.answered)).toEqual(["allow", "deny", undefined, undefined]);
    expect(f.lines().map((message) => message.automation?.needsYou)).toEqual([undefined, undefined, true, true]);
    expect(f.lines()[1]?.card?.dismissed).toBe(true);
    expect(f.store.messagesFor(other.threadId).find((row) => row.id === foreign.id)?.automation?.needsYou).toBe(true);
    expect(f.notified).toEqual([]);
  });

  it("reconciles copied approval cards whose original settled while the server was down, on startup", () => {
    const f = fixture();
    const run = f.finished(null, "Inbox brief", { status: "waiting" });
    const card = {
      title: "Send on your behalf?",
      subtitle: "Send email via Gmail",
      options: ["Allow", "Deny"],
      requestId: "approval-1",
      tool: "mcp__composio__COMPOSIO_PROXY_EXECUTE",
    };
    const original = f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card });
    const stillOpen = f.store.appendMessage(run.threadId!, { role: "bot", kind: "options", card: { ...card, requestId: "approval-2" } });
    const [copy, openCopy] = f.lines();
    expect(openCopy?.automation?.copyOf).toBe(stillOpen.id);
    f.store.patchTask(f.bot.id, run.threadId!, { routineRunId: undefined });
    f.offline();
    const settled = { ...card, answered: "unavailable", dismissed: true };
    f.store.patchMessage(run.threadId!, original.id, { card: settled });
    f.online();
    expect(f.lines()[0]?.card).toEqual(card);
    expect(f.lines()[0]?.automation?.needsYou).toBe(true);

    const restarted = f.create();
    restarted.flush();

    expect(f.lines()).toEqual([expect.objectContaining({ id: copy!.id, card: settled }), openCopy]);
    expect(f.lines()[0]!.automation).not.toHaveProperty("needsYou");
    expect(f.lines()[1]!.automation).toMatchObject({ copyOf: stillOpen.id, needsYou: true });
    expect(f.notified).toEqual([]);
  });

  it("carries what the run attached with its last reply", () => {
    const f = fixture();
    const run = f.finished(null);
    const attachments = [{ kind: "file" as const, path: "report-1.pdf", mime: "application/pdf", name: "Weekly report.pdf" }];
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "Here is this week's report.", attachments, turnId: `turn-${run.id}`, turnTerminal: true });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.lines()).toEqual([expect.objectContaining({ text: "Here is this week's report.", attachments })]);
  });

  /** A file, and the line attach_file posts for it in `turn`. */
  const pdf = (name: string) => ({ kind: "file" as const, path: `${name}-1.pdf`, mime: "application/pdf", name: `${name}.pdf` });
  const sent = (store: Store, threadId: string, sentInTurn: string, file: NonNullable<Message["attachments"]>[number]) =>
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "", attachments: [file], sentInTurn });

  it("carries only a reply's own files after a restart when no line of the run names a turn", () => {
    const f = fixture();
    const run = f.finished(null);
    const attachments = [{ kind: "file" as const, path: "report-1.pdf", mime: "application/pdf", name: "Weekly report.pdf" }];
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "", attachments: [pdf("Earlier")] });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "Here is this week's report.", attachments });
    f.runs.get(run.id)!.report = { state: "pending" };
    f.create().flush();
    expect(f.lines()).toEqual([expect.objectContaining({ text: "Here is this week's report.", attachments })]);
  });

  it("carries the files the run's last turn sent, in order, and not the images its tools returned", () => {
    const f = fixture();
    const run = f.finished(null);
    const thread = run.threadId!;
    const turn = `turn-${run.id}`;
    const page = { kind: "image" as const, path: "page-1.png", mime: "image/png", fromTool: true as const };
    const drawn = { kind: "image" as const, path: "chart-1.png", mime: "image/png" };
    const note = { kind: "audio" as const, path: "note-1.ogg", mime: "audio/ogg", text: "Today's brief." };
    f.store.appendMessage(thread, { role: "bot", kind: "text", text: "", attachments: [pdf("Unowned")] });
    sent(f.store, thread, "turn-before", pdf("Earlier"));
    f.store.appendMessage(thread, { role: "user", kind: "text", text: "Go on." });
    sent(f.store, thread, turn, pdf("Brief"));
    f.store.appendMessage(thread, { role: "user", kind: "text", text: "Add the audio too.", steered: true });
    sent(f.store, thread, turn, pdf("Audio"));
    f.store.appendMessage(thread, { role: "bot", kind: "text", text: "Your brief.", attachments: [page, drawn, note], turnId: turn });
    sent(f.store, thread, turn, pdf("Slides"));
    f.reports.runSettled(run, turn);
    expect(f.lines()).toEqual([expect.objectContaining({ text: "Your brief.", attachments: [pdf("Brief"), pdf("Audio"), drawn, note, pdf("Slides")] })]);
  });

  it("keeps the files sent before and after a goal asked while the run's turn worked", () => {
    const f = fixture();
    const run = f.finished(null);
    const thread = run.threadId!;
    const turn = `turn-${run.id}`;
    f.store.appendMessage(thread, { role: "user", kind: "text", text: "Do the Daily brief check." });
    sent(f.store, thread, turn, pdf("Brief"));
    f.store.appendMessage(thread, { role: "user", kind: "text", text: "Also plan next week.", channelMode: "goal" });
    sent(f.store, thread, turn, pdf("Audio"));
    f.store.appendMessage(thread, { role: "bot", kind: "text", text: "Your brief.", turnId: turn, turnTerminal: true });
    f.reports.runSettled(run, turn);
    expect(f.lines()).toEqual([expect.objectContaining({ text: "Your brief.", attachments: [pdf("Brief"), pdf("Audio")] })]);
  });

  it("leaves out the files of earlier turns and of a goal that ran before the run resumed", () => {
    const f = fixture();
    const run = f.finished(null);
    const thread = run.threadId!;
    const turn = `turn-${run.id}`;
    f.store.appendMessage(thread, { role: "user", kind: "text", text: "Do the Stock check." });
    sent(f.store, thread, "turn-before", pdf("Earlier"));
    f.store.appendMessage(thread, { role: "bot", kind: "text", text: "Asked Sam to count the stock.", turnId: "turn-before", turnTerminal: true });
    f.store.appendMessage(thread, { role: "user", kind: "text", text: "Plan next week.", channelMode: "goal" });
    sent(f.store, thread, "turn-goal", pdf("Plan"));
    f.store.appendMessage(thread, { role: "bot", kind: "text", text: "Next week is planned.", turnId: "turn-goal", turnTerminal: true });
    sent(f.store, thread, turn, pdf("Stock"));
    f.store.appendMessage(thread, { role: "bot", kind: "text", text: "We have 42 boxes in stock.", turnId: turn, turnTerminal: true });
    f.reports.runSettled(run, turn);
    expect(f.lines()).toEqual([expect.objectContaining({ text: "We have 42 boxes in stock.", attachments: [pdf("Stock")] })]);
  });

  it("reports a run whose last turn only sent files, without a word", () => {
    const f = fixture();
    const run = f.finished(null);
    const thread = run.threadId!;
    f.store.appendMessage(thread, { role: "user", kind: "text", text: "Do the Daily brief check." });
    f.store.appendMessage(thread, { role: "bot", kind: "text", text: "Asked Sam for the numbers.", turnId: "turn-before", turnTerminal: true });
    sent(f.store, thread, `turn-${run.id}`, pdf("Brief"));
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.lines()).toEqual([expect.objectContaining({ text: "", attachments: [pdf("Brief")] })]);
    expect(f.runs.get(run.id)!.report).toMatchObject({ state: "posted" });
  });

  it("reports what a run's last turn sent after a restart, though that turn wrote no words", () => {
    const f = fixture();
    const run = f.finished(null);
    const thread = run.threadId!;
    sent(f.store, thread, "turn-before", pdf("Earlier"));
    f.store.appendMessage(thread, { role: "bot", kind: "text", text: "Asked Sam to count the stock.", turnId: "turn-before", turnTerminal: true });
    sent(f.store, thread, `turn-${run.id}`, pdf("Stock"));
    f.busy.add(f.main);
    f.reports.runSettled(run, `turn-${run.id}`);
    f.busy.delete(f.main);
    f.create().flush();
    expect(f.lines()).toEqual([expect.objectContaining({ text: "", attachments: [pdf("Stock")] })]);
  });

  it("reports what a run's last turn sent after a restart, though a later turn in the run was cut off mid-reply", () => {
    const f = fixture();
    const run = f.finished(null);
    const thread = run.threadId!;
    sent(f.store, thread, `turn-${run.id}`, pdf("Stock"));
    f.store.appendMessage(thread, { role: "user", kind: "text", text: "Count the shelves too." });
    f.store.appendMessage(thread, { role: "bot", kind: "text", text: "Counting the shelves", turnId: "turn-after" });
    f.runs.get(run.id)!.report = { state: "pending" };
    f.create().flush();
    expect(f.lines()).toEqual([expect.objectContaining({ text: "", attachments: [pdf("Stock")] })]);
  });

  it("reads a run's words and the file it sent after them again after a restart, without an earlier turn's file", () => {
    const f = fixture();
    const run = f.finished(null);
    sent(f.store, run.threadId!, "turn-before", pdf("Earlier"));
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "Asked Sam for the numbers.", turnId: "turn-before", turnTerminal: true });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "Your brief.", turnId: `turn-${run.id}`, turnTerminal: true });
    sent(f.store, run.threadId!, `turn-${run.id}`, pdf("Brief"));
    f.runs.get(run.id)!.report = { state: "pending" };
    f.create().flush();
    expect(f.lines()).toEqual([expect.objectContaining({ text: "Your brief.", attachments: [pdf("Brief")] })]);
  });

  it("says only that an automation recovered when the turn that resumed its run said and sent nothing", () => {
    const f = fixture();
    const failed = f.finished(null, "Inbox brief", { status: "failed", error: "Timed out" });
    f.reports.runFailed(failed, "it ran past its 25-minute limit.");
    const finishedAt = Date.UTC(2026, 9, 26, 2, 40);
    const run = f.finished(null, "Inbox brief", { finishedAt });
    sent(f.store, run.threadId!, "turn-before", pdf("Earlier"));
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "Asked Sam to count the stock.", turnId: "turn-before", turnTerminal: true });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.lines().at(-1)).toMatchObject({ text: recoveredText("Inbox brief", finishedAt), automation: expect.objectContaining({ recovered: true }) });
    expect(f.lines().at(-1)).not.toHaveProperty("attachments");
  });

  it("still carries the turn's files when the person wrote in the run before its report was written", () => {
    const f = fixture();
    const run = f.finished(null);
    sent(f.store, run.threadId!, `turn-${run.id}`, pdf("Brief"));
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "Your brief.", turnId: `turn-${run.id}`, turnTerminal: true });
    f.busy.add(f.main);
    f.reports.runSettled(run, `turn-${run.id}`);
    f.store.appendMessage(run.threadId!, { role: "user", kind: "text", text: "Thanks." });
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.lines()).toEqual([expect.objectContaining({ text: "Your brief.", attachments: [pdf("Brief")] })]);
  });

  it("says only that an automation recovered, without the files its quiet run sent", () => {
    const f = fixture();
    const failed = f.finished(null, "Inbox brief", { status: "failed", error: "Timed out" });
    f.reports.runFailed(failed, "it ran past its 25-minute limit.");
    const ok = f.finished(null);
    sent(f.store, ok.threadId!, `turn-${ok.id}`, pdf("Brief"));
    f.store.appendMessage(ok.threadId!, { role: "bot", kind: "text", text: "NOTHING NEW", turnId: `turn-${ok.id}`, turnTerminal: true });
    f.reports.runSettled(ok, `turn-${ok.id}`);
    expect(f.lines().at(-1)).toMatchObject({ automation: expect.objectContaining({ recovered: true }) });
    expect(f.lines().at(-1)).not.toHaveProperty("attachments");
  });

  it("keeps a run quiet whose last turn, resumed after a hand-off, said and sent nothing", () => {
    const f = fixture();
    const run = f.finished(null);
    f.store.appendMessage(run.threadId!, { role: "user", kind: "text", text: "Do the Stock check." });
    sent(f.store, run.threadId!, "turn-before", pdf("Earlier"));
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "Asked Sam to count the stock.", turnId: "turn-before", turnTerminal: true });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.added()).toEqual([]);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "quiet" });
  });

  it("keeps a run quiet that said nothing and sent nothing, though its tools returned images", () => {
    const f = fixture();
    const run = f.finished(null);
    const page = { kind: "image" as const, path: "page-1.png", mime: "image/png", fromTool: true as const };
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "", attachments: [page], turnId: `turn-${run.id}`, turnTerminal: true });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.added()).toEqual([]);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "quiet" });
  });

  it("reads a report still waiting after a restart again, and writes nothing if the run's last reply had nothing new", () => {
    const f = fixture();
    const run = f.finished("Checked again.\nNOTHING NEW");
    f.runs.get(run.id)!.report = { state: "pending" };
    f.create().flush();
    expect(f.added()).toEqual([]);
    expect(f.runs.get(run.id)!.report).toEqual({ state: "quiet" });
  });

  it("never writes into another run's hidden conversation, even when a routine points there", () => {
    const f = fixture();
    const other = f.finished(null, "Other", { status: "running" });
    const run = f.finished("Acme replied.", "Inbox brief", { resultsThreadId: other.threadId });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.store.messagesFor(other.threadId!).some((message) => message.automation)).toBe(false);
    expect(f.notified).toEqual([{ kind: "done", threadId: run.threadId, detail: "Acme replied." }]);
  });

  it.each([["Acme replied.", "Orders are in"], ["I drafted a reply.\nNEEDS INPUT: Send it?", undefined]])("keeps the person's phone line for a run with nothing to ask: %j", (reply, line) => {
    const f = fixture();
    const other = f.finished(null, "Other", { status: "running" });
    const run = f.finished(reply, "Inbox brief", { resultsThreadId: other.threadId, pushLine: "Orders are in" });
    f.reports.runSettled(run, `turn-${run.id}`);
    expect(f.notifiedLines).toEqual([line]);
  });

  it("leaves the person's phone line out for a question a later quiet run settled while it was held behind a busy chat", () => {
    const f = fixture();
    const scheduledFor = Date.now();
    f.busy.add(f.main);
    const asked = f.finished("NEEDS INPUT: Reconnect Gmail?", "Inbox brief", { scheduledFor, pushLine: "Orders are in" });
    f.reports.runSettled(asked, `turn-${asked.id}`);
    const quiet = f.finished("NOTHING NEW", "Inbox brief", { scheduledFor: scheduledFor + 60_000 });
    f.reports.runSettled(quiet, `turn-${quiet.id}`);
    f.busy.delete(f.main);
    f.reports.flush();
    expect(f.notified.map(({ kind }) => kind)).toEqual(["done"]);
    expect(f.notifiedLines).toEqual([undefined]);
  });

  it("sends the answer to a copied card only to a run of the same bot", () => {
    const f = fixture();
    const sam = f.store.createBot({ name: "Sam" });
    const samsRun = f.store.createTask(sam.id, "Sam's run", false)!.threadId;
    f.store.appendMessage(f.main, {
      role: "bot", kind: "options", card: { title: "Q", subtitle: "Which?", options: [], requestId: "ask-9", requestType: "question" },
      automation: { routineId: "r", runId: "x", name: "Inbox brief", trigger: "schedule", executionThreadId: samsRun, scheduledFor: 0, needsYou: true },
    });
    expect(f.reports.answeredIn(f.main, "ask-9")).toBe(f.main);
  });

  it("leaves a missed run, or one failed before it had a conversation, to its card, since no line can say so", () => {
    const f = fixture();
    const missed = f.finished(null, "Inbox brief", { status: "missed", threadId: undefined, error: "This computer was offline" });
    const missedAfterRequeue = f.finished(null, "Inbox brief", { status: "missed", error: "The routine ended before this run could start" });
    const unstarted = f.finished(null, "Inbox brief", { status: "failed", threadId: undefined, error: "Could not create a task for this run" });
    const queued = f.finished(null, "Inbox brief", { status: "queued", threadId: undefined });
    const failed = f.finished(null, "Inbox brief", { status: "failed", error: "Signed out" });
    expect([missed, missedAfterRequeue, unstarted, queued, failed].map((run) => f.reports.speaksFor(run))).toEqual([false, false, false, true, true]);
  });

  it("leaves a missed run of a routine that delivers to the brief to the brief, with no card in the chat", () => {
    const f = fixture();
    const missed = f.finished(null, "Watch", { status: "missed", threadId: undefined, deliver: "brief", error: "This computer was offline" });
    const unstarted = f.finished(null, "Watch", { status: "failed", threadId: undefined, deliver: "brief", error: "Could not create a task for this run" });
    expect([missed, unstarted].map((run) => f.reports.speaksFor(run))).toEqual([true, true]);
  });

  it("knows which conversations are a run's own whose last reply goes to another chat", () => {
    const f = fixture();
    const own = f.finished(null, "Inbox brief", { status: "running" });
    const joined = f.finished(null, "Continue", { status: "running", threadId: f.main });
    const gone = f.finished(null, "Orphan", { status: "running", resultsThreadId: "deleted-thread" });
    expect(f.reports.reportsElsewhere(own.threadId!)).toBe(true);
    expect(f.reports.reportsElsewhere(f.main)).toBe(false);
    expect(f.reports.reportsElsewhere(gone.threadId!)).toBe(false);
    expect(f.reports.reportsElsewhere("no-run-here")).toBe(false);
    expect(joined.threadId).toBe(f.main);
  });

  it("starts working through what was waiting once the routines are loaded", () => {
    const f = fixture();
    f.offline();
    const run = f.finished("Acme replied.");
    f.runs.get(run.id)!.report = { state: "pending" };
    const reports = f.create();
    reports.flush();
    expect(f.lines()).toEqual([]);
    f.online();
    reports.flush();
    expect(f.lines().map((line: Message) => line.text)).toEqual(["Acme replied."]);
  });
});
