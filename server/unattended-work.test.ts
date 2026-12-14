import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { approvalModeFor } from "../shared/approval-mode.ts";
import type { RoutineRunReport } from "../shared/routines.ts";
import { createAutomationReports } from "./automation-reports.ts";
import { DATA_DIR } from "./config.ts";
import { restingRoutineAsk } from "./host/person-waits.ts";
import { personOnly } from "./runtime/questions.ts";
import type { RoutineRun } from "./routines.ts";
import { Store } from "./store.ts";
import { blockerNotice, createUnattendedWork, humanOnlyQuestion, startWake, UNATTENDED_RETRY_LIMIT, type RoutineAsk } from "./unattended-work.ts";

const HOST = "Need host-panel access to the database mirror";
const HOST_LATER = "Host-panel access to the database mirror is still required";
const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
const MINUTE = 60_000;

function ledger(over: { remindMinutes?: number; enabled?: boolean; dir?: string; store?: Store } = {}) {
  const wakes: Array<{ routineId: string; wakeKey: string }> = [];
  let at = Date.parse("2026-12-14T00:00:00Z");
  const work = createUnattendedWork({
    ...(over.dir ? { dir: over.dir } : {}),
    ...(over.store ? { store: over.store } : {}),
    policy: () => ({ enabled: over.enabled !== false, ...(over.remindMinutes ? { remindMinutes: over.remindMinutes } : {}) }),
    run: (routineId, wakeKey) => { wakes.push({ routineId, wakeKey }); return true; },
  });
  const ask = (patch: Partial<RoutineAsk> = {}): RoutineAsk => ({
    routineId: "coms", runId: "run-1", routineName: "COMS", botId: "koda", threadId: "main", approvalMode: "full",
    question: HOST, report: "Checked the other feeds.", at, kind: "question", ...patch,
  });
  return { work, wakes, ask, at: (next: number) => { at = next; }, clock: () => at };
}

describe("unattended work", () => {
  it("keeps one host-access blocker across three runs, and a new blocker is separate", () => {
    expect(personOnly(HOST)).toBe(false);
    expect(humanOnlyQuestion(HOST)).toBe(true);
    const { work, ask, at, clock } = ledger({ remindMinutes: 60 });
    const first = work.consider(ask());
    expect(first).toMatchObject({ action: "post", report: "Checked the other feeds." });
    if (first.action !== "post") return;
    work.attached(first.blockerId, "blocker");
    at(clock() + 20 * MINUTE);
    const second = work.consider(ask({ runId: "run-2", at: clock() }));
    at(clock() + 20 * MINUTE);
    const third = work.consider(ask({ runId: "run-3", at: clock() }));
    expect(second).toMatchObject({ action: "update", messageId: "blocker", notify: false });
    expect(third).toMatchObject({ action: "update", notify: false, text: blockerNotice(HOST, 3, clock()) });
    expect(work.work()).toMatchObject({
      blocked: [{ routineId: "coms", count: 3, state: "blocked", approvalMode: "full", summary: HOST }],
      active: [{ routineId: "coms", runId: "run-3", state: "active" }],
      idle: [],
    });
    work.touch("zephyr", "quiet-1", "idle");
    expect(work.work().idle).toEqual([{ routineId: "zephyr", runId: "quiet-1", state: "idle" }]);
    expect(work.work().blocked).toHaveLength(1);

    at(clock() + 61 * MINUTE);
    const reminded = work.consider(ask({ runId: "run-remind", at: clock() }));
    expect(reminded).toMatchObject({ action: "update", notify: true, text: blockerNotice(HOST, 4, clock()) });
    at(clock() + MINUTE);
    const changed = work.consider(ask({ runId: "run-4", question: HOST_LATER, at: clock() }));
    expect(changed).toMatchObject({ action: "update", notify: false, text: expect.stringContaining("seen 5") });
    const fresh = work.consider(ask({ routineId: "billing", runId: "bill-1", question: "Sign in to the billing portal", report: "", at: clock() }));
    expect(fresh.action).toBe("post");
    expect(work.work().blocked.map((blocker) => blocker.routineId).sort()).toEqual(["billing", "coms"]);
  });

  it("decides an ordinary question and leaves approvals, sign-ins, credentials and payments alone", () => {
    const { work, ask } = ledger();
    expect(work.consider(ask({ question: "Which folder should the export use?", report: "The export is ready." }))).toEqual({
      action: "decide", text: "The export is ready.\n\nContinued without asking.",
    });
    expect(work.consider(ask({ question: "Which folder? Default: Inbox", report: "" }))).toEqual({ action: "decide", text: "Continued with Inbox." });
    expect(work.consider(ask({ kind: "question", question: "May I delete the backup? Default: yes", report: "The backup is old." }))).toEqual({ action: "leave" });
    for (const kind of ["approval", "sign-in", "secret", "payment"] as const) {
      expect(work.consider(ask({ kind, question: "Allow it?" })).action).toBe("leave");
    }
    expect(work.consider(ask({ question: "Should I pay the invoice?" })).action).toBe("post");
    expect(ledger({ enabled: false }).work.consider(ask()).action).toBe("leave");
    expect(work.work().blocked.map((blocker) => blocker.summary)).toEqual(["Should I pay the invoice?"]);
  });

  it("retries once when the person resolves it, not when a bot says so, and stops after the limit", () => {
    const { work, wakes, ask, at, clock } = ledger();
    const opened = work.consider(ask());
    if (opened.action !== "post") throw new Error("expected a blocker");
    work.attached(opened.blockerId, "blocker");
    expect(work.resolve("main", "bot")).toEqual({ woke: false });
    expect(wakes).toEqual([]);
    expect(work.work().blocked[0]?.approvalMode).toBe("full");
    const resolved = work.resolve("main", "person");
    expect(resolved.woke).toBe(true);
    expect(wakes).toEqual([{ routineId: "coms", wakeKey: resolved.wakeKey }]);
    expect(work.resolve("main", "person")).toEqual({ woke: false, wakeKey: resolved.wakeKey });
    expect(wakes).toHaveLength(1);
    expect(work.work().blocked).toEqual([]);
    for (let retry = 1; retry < UNATTENDED_RETRY_LIMIT; retry += 1) {
      at(clock() + 20 * MINUTE);
      const again = work.consider(ask({ runId: `retry-${retry}`, at: clock(), approvalMode: "ask" }));
      expect(again.action).toBe("update");
      expect(work.work().blocked[0]?.approvalMode).toBe("full");
      expect(work.resolve("main", "person").woke).toBe(true);
    }
    at(clock() + 20 * MINUTE);
    work.consider(ask({ runId: "retry-last", at: clock() }));
    expect(work.resolve("main", "person")).toEqual({ woke: false });
    expect(wakes).toHaveLength(UNATTENDED_RETRY_LIMIT);
    expect(new Set(wakes.map((wake) => wake.wakeKey)).size).toBe(UNATTENDED_RETRY_LIMIT);
  });

  it("remembers the blocker after a restart and does not wake twice for one resolution", () => {
    const dir = mkdtempSync(join(tmpdir(), "unattended-"));
    try {
      const first = ledger({ dir, remindMinutes: 60 });
      const opened = first.work.consider(first.ask());
      if (opened.action !== "post") throw new Error("expected a blocker");
      first.work.attached(opened.blockerId, "blocker");
      first.at(first.clock() + 20 * MINUTE);
      first.work.consider(first.ask({ runId: "run-2", at: first.clock() }));
      const second = ledger({ dir, remindMinutes: 60 });
      expect(second.work.work().blocked).toEqual([expect.objectContaining({ count: 2, summary: HOST })]);
      const resolved = second.work.settledByPerson("blocker");
      expect(resolved.woke).toBe(true);
      expect(second.work.settledByPerson("blocker")).toEqual({ woke: false, wakeKey: resolved.wakeKey });
      expect(second.wakes).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps DB A and DB B apart, and a question mark or again is the same blocker", () => {
    const { work, ask, at, clock } = ledger({ remindMinutes: 24 * 60 });
    const first = work.consider(ask({ question: "Grant access to DB A", report: "" }));
    expect(first.action).toBe("post");
    if (first.action !== "post") return;
    work.attached(first.blockerId, "db-a");
    at(clock() + MINUTE);
    expect(work.consider(ask({ question: "Grant access to DB A?", runId: "run-2", report: "", at: clock() }))).toMatchObject({ action: "update", notify: false, messageId: "db-a" });
    at(clock() + MINUTE);
    expect(work.consider(ask({ question: "Grant access to DB A again", runId: "run-3", report: "", at: clock() }))).toMatchObject({ action: "update", notify: false });
    expect(work.work().blocked).toHaveLength(1);
    expect(work.consider(ask({ question: "Grant access to DB B", runId: "run-b", report: "", at: clock() })).action).toBe("post");
    expect(work.work().blocked).toHaveLength(2);
  });

  it("resolves only the blocker a message answers, and one wake key starts one run", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    const { work, wakes, ask } = ledger({ store });
    const threadId = bot.threadId;
    const pay = work.consider(ask({ threadId, question: "Should I pay the invoice?", report: "" }));
    const host = work.consider(ask({ threadId, question: HOST, report: "", runId: "run-h" }));
    if (pay.action !== "post" || host.action !== "post") throw new Error("expected two blockers");
    work.attached(pay.blockerId, "pay");
    work.attached(host.blockerId, "host");
    store.appendMessage(threadId, { role: "user", kind: "text", text: "thanks" });
    expect(wakes).toEqual([]);
    expect(work.work().blocked).toHaveLength(2);
    expect(work.resolve(threadId, "person")).toEqual({ woke: false });
    expect(wakes).toEqual([]);
    store.appendMessage(threadId, { role: "user", kind: "text", text: "Paid.", replyToId: "pay" });
    expect(wakes).toEqual([{ routineId: "coms", wakeKey: expect.any(String) }]);
    expect(work.work().blocked.map((blocker) => blocker.summary)).toEqual([HOST]);
    store.appendMessage(threadId, { role: "user", kind: "text", text: "Paid.", replyToId: "pay" });
    expect(wakes).toHaveLength(1);
    const seen = new Set<string>();
    const starts: string[] = [];
    const start = (key: string, ok = true) => startWake(seen, key, () => { starts.push(key); return ok; });
    expect(start("blocker:1")).toBe(true);
    expect(start("blocker:1")).toBe(false);
    expect(start("blocker:2", false)).toBe(false);
    expect(start("blocker:2")).toBe(true);
    expect(starts).toEqual(["blocker:1", "blocker:2", "blocker:2"]);
  });

  it("does not resolve a saved blocker or launch a retry while unattended work is off", () => {
    const dir = mkdtempSync(join(tmpdir(), "unattended-off-"));
    try {
      const on = ledger({ dir });
      const opened = on.work.consider(on.ask());
      if (opened.action !== "post") throw new Error("expected a blocker");
      on.work.attached(opened.blockerId, "blocker");
      const off = ledger({ dir, enabled: false });
      expect(off.work.settledByPerson("blocker")).toEqual({ woke: false });
      expect(off.work.resolve("main", "person")).toEqual({ woke: false });
      expect(off.wakes).toEqual([]);
      expect(off.work.work().blocked).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the retry until a launch succeeds", () => {
    let mode: "throw" | "no" | "yes" = "throw";
    const wakes: string[] = [];
    const work = createUnattendedWork({
      policy: () => ({ enabled: true }),
      run: (_routineId, wakeKey) => {
        if (mode === "throw") throw new Error("down");
        if (mode === "no") return false;
        wakes.push(wakeKey);
        return true;
      },
    });
    const opened = work.consider({
      routineId: "coms", runId: "run-1", routineName: "COMS", botId: "koda", threadId: "main", approvalMode: "full",
      question: HOST, report: "", at: 1, kind: "question",
    });
    if (opened.action !== "post") throw new Error("expected a blocker");
    work.attached(opened.blockerId, "blocker");
    expect(work.resolve("main", "person")).toEqual({ woke: false });
    expect(work.work().blocked).toHaveLength(1);
    mode = "no";
    expect(work.settledByPerson("blocker")).toEqual({ woke: false });
    expect(work.work().blocked).toHaveLength(1);
    expect(wakes).toEqual([]);
    mode = "yes";
    const woke = work.resolve("main", "person");
    expect(woke.woke).toBe(true);
    expect(wakes).toEqual([woke.wakeKey]);
    expect(work.work().blocked).toEqual([]);
    expect(work.resolve("main", "person")).toEqual({ woke: false, wakeKey: woke.wakeKey });
    expect(wakes).toHaveLength(1);
  });
});

describe("routine reports under the policy", () => {
  beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); });

  it("shows one blocker for three runs, posts work the reply already contained, and retries once when the person resolves it", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    store.patchBot(bot.id, { approvalMode: "full", autoApprove: false });
    const wakes: string[] = [];
    const work = createUnattendedWork({
      policy: () => ({ enabled: true, remindMinutes: 60 }),
      run: (routineId) => { wakes.push(routineId); return true; },
      store,
    });
    const runs = new Map<string, RoutineRun>();
    const notified: Array<{ kind: string; detail: string }> = [];
    const reports = createAutomationReports({
      store, unattended: work, routines: () => ({ listRuns: () => [...runs.values()], noteReport: (id: string, report: RoutineRunReport | undefined) => { const run = runs.get(id); if (run && report) run.report = report; return run ?? null; }, runForThread: () => null }),
      busy: () => false, wrote: () => {}, notify: (kind, _bot, _threadId, detail) => { notified.push({ kind, detail }); },
    });
    let serial = 0;
    const finish = (said: string, name = "COMS") => {
      const id = `run-${++serial}`;
      const threadId = store.createTask(bot.id, `${name} ${id}`, false)!.threadId;
      store.patchTask(bot.id, threadId, { routineRunId: id });
      store.appendMessage(threadId, { role: "bot", kind: "text", text: said, turnId: `turn-${id}`, turnTerminal: true });
      const run: RoutineRun = {
        id, routineId: `routine-${name}`, routineName: name, target: "bot", botId: bot.id, runOn: "maus", scheduledFor: 1_000 + serial,
        status: "completed", manual: false, triggerSource: "schedule", threadId, resultsThreadId: bot.threadId, createdAt: serial,
      };
      runs.set(id, run);
      reports.runSettled(run, `turn-${id}`);
      return run;
    };
    const said = `Checked the other feeds.\nNEEDS INPUT: ${HOST}`;
    finish(said);
    finish(said);
    finish(said);
    const lines = () => store.messagesFor(bot.threadId).filter((message) => message.automation);
    const asking = lines().filter((message) => message.automation?.needsYou);
    expect(asking).toHaveLength(1);
    expect(asking[0]?.text).toContain("Blocked, seen 3 times, last seen ");
    expect(asking[0]?.text).toContain(HOST);
    expect(asking[0]?.automation).toMatchObject({ question: asking[0]?.text, routineId: "routine-COMS" });
    expect(lines().filter((message) => !message.automation?.needsYou).map((message) => message.text)).toEqual([
      "Checked the other feeds.", "Checked the other feeds.", "Checked the other feeds.",
    ]);
    expect(notified.filter((notice) => notice.kind === "question")).toHaveLength(1);
    expect(notified.filter((notice) => notice.kind === "done")).toHaveLength(3);
    expect(wakes, "posting the completed reply does not start another run").toEqual([]);
    expect(work.work()).toMatchObject({
      blocked: [{ count: 3, approvalMode: approvalModeFor(store.bot(bot.id)!), state: "blocked" }],
      active: [{ routineId: "routine-COMS", state: "active" }],
    });
    const quiet = finish("NOTHING NEW", "Zephyr");
    expect(work.work().idle).toEqual([{ routineId: quiet.routineId, runId: quiet.id, state: "idle" }]);
    expect(lines().filter((message) => message.automation?.needsYou)).toHaveLength(1);
    const path = store.activePath(bot.threadId);
    expect(restingRoutineAsk(path, 0)).toBeUndefined();
    expect(restingRoutineAsk(path, 0, work.routineBlocked)?.messageId).toBe(asking[0]?.id);

    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "I approve this", peerAsk: { botId: "other", name: "Other" } });
    expect(wakes).toEqual([]);
    expect(work.work().blocked).toHaveLength(1);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "The host panel is open." });
    expect(wakes).toEqual(["routine-COMS"]);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "The host panel is open." });
    expect(wakes).toEqual(["routine-COMS"]);
    expect(work.work().blocked).toEqual([]);
  });

  it("leaves a consent question asked with kind question for the person", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    const work = createUnattendedWork({ policy: () => ({ enabled: true }), run: () => true, store });
    const runs = new Map<string, RoutineRun>();
    const reports = createAutomationReports({
      store, unattended: work, routines: () => ({ listRuns: () => [...runs.values()], noteReport: (id: string, report: RoutineRunReport | undefined) => { const run = runs.get(id); if (run && report) run.report = report; return run ?? null; }, runForThread: () => null }),
      busy: () => false, wrote: () => {}, notify: () => {},
    });
    const id = "run-consent";
    const threadId = store.createTask(bot.id, "COMS", false)!.threadId;
    store.patchTask(bot.id, threadId, { routineRunId: id });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "NEEDS INPUT: May I delete the backup?\nDefault: yes", turnId: "turn-consent", turnTerminal: true });
    const run: RoutineRun = {
      id, routineId: "routine-COMS", routineName: "COMS", target: "bot", botId: bot.id, runOn: "maus", scheduledFor: 1,
      status: "completed", manual: false, triggerSource: "schedule", threadId, resultsThreadId: bot.threadId, createdAt: 1,
    };
    runs.set(id, run);
    reports.runSettled(run, "turn-consent");
    const posted = store.messagesFor(bot.threadId).filter((message) => message.automation);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.text).toContain("May I delete the backup?");
    expect(posted[0]?.text).not.toContain("Continued with");
    expect(posted[0]?.automation?.needsYou).toBe(true);
    expect(work.work().blocked).toEqual([]);
    expect(run.status).toBe("completed");
  });
});
