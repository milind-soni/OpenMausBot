import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { approvalModeFor } from "../shared/approval-mode.ts";
import type { RoutineRunReport } from "../shared/routines.ts";
import { createAutomationReports } from "./automation-reports.ts";
import { DATA_DIR } from "./config.ts";
import { createPersonWaits, restingRoutineAsk } from "./host/person-waits.ts";
import { createPlaceInbox } from "./host/place-inbox.ts";
import { createUnattendedRoutines } from "./host/unattended-routines.ts";
import { personOnly } from "./runtime/questions.ts";
import { routineTaskKey } from "./routine-run-definition.ts";
import { RoutineManager, type RoutineRun } from "./routines.ts";
import { Store } from "./store.ts";
import { blockerNotice, createUnattendedWork, humanOnlyQuestion, UNATTENDED_RETRY_LIMIT, type RoutineAsk } from "./unattended-work.ts";

const HOST = "Need host-panel access to the database mirror";
const HOST_LATER = "Host-panel access to the database mirror is still required";
const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
const MINUTE = 60_000;
const recurring = { type: "interval", everyMinutes: 60, anchorAt: 0 } as const;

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
    routineId: "coms", runId: "run-1", schedule: recurring, botId: "koda", threadId: "main", approvalMode: "full",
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
    work.notified(first.blockerId, "run-1", clock());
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
    work.notified(first.blockerId, "run-remind", clock());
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
      action: "decide", text: "The export is ready.",
    });
    expect(work.consider(ask({ question: "Which folder? Default: Inbox", report: "" }))).toEqual({ action: "decide", text: "Proposed default: Inbox." });
    expect(work.consider(ask({ question: "Which format should I use for the report?\nDefault: PDF", report: "" }))).toEqual({ action: "decide", text: "Proposed default: PDF." });
    expect(work.consider(ask({ question: "Would you be okay with me changing the delivery date?\nDefault: yes" }))).toEqual({ action: "leave" });
    expect(work.consider(ask({ kind: "question", question: "May I delete the backup? Default: yes", report: "The backup is old." }))).toEqual({ action: "leave" });
    for (const kind of ["approval", "sign-in", "secret", "payment"] as const) {
      expect(work.consider(ask({ kind, question: "Allow it?" })).action).toBe("leave");
    }
    expect(work.consider(ask({ question: "Should I pay the invoice?" })).action).toBe("post");
    expect(ledger({ enabled: false }).work.consider(ask()).action).toBe("leave");
    expect(work.work().blocked.map((blocker) => blocker.summary)).toEqual(["Should I pay the invoice?"]);
  });

  it("matches a plain answer to one blocker across colon spacing without merging different hostnames", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    const { ask, work, wakes } = ledger({ store });
    const input = { botId: bot.id, threadId: bot.threadId, question: "Grant access: db.prod" };
    const first = work.consider(ask(input));
    if (first.action !== "post") throw new Error("expected a blocker");
    work.attached(first.blockerId, "question");
    expect(work.consider(ask({ ...input, runId: "no-space", question: "Grant access:db.prod" }))).toMatchObject({ action: "update", messageId: "question" });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Access granted" });
    expect(wakes).toHaveLength(1);
    expect(work.consider(ask({ ...input, runId: "hyphen", question: "Grant access:db-prod" }))).toMatchObject({ action: "post" });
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
      if (process.platform !== "win32") expect(statSync(join(dir, "unattended-work.json")).mode & 0o777).toBe(0o600);
      first.at(first.clock() + 20 * MINUTE);
      first.work.consider(first.ask({ runId: "run-2", at: first.clock() }));
      const second = ledger({ dir, remindMinutes: 60 });
      expect(second.work.work().blocked).toEqual([expect.objectContaining({ count: 2, summary: HOST })]);
      const resolved = second.work.settledByPerson("blocker");
      expect(resolved.woke).toBe(true);
      expect(second.work.settledByPerson("blocker")).toEqual({ outcome: "settled", woke: false, wakeKey: resolved.wakeKey });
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
    work.notified(first.blockerId, "run-1", clock());
    at(clock() + MINUTE);
    expect(work.consider(ask({ question: "Grant access to DB A?", runId: "run-2", report: "", at: clock() }))).toMatchObject({ action: "update", notify: false, messageId: "db-a" });
    at(clock() + MINUTE);
    expect(work.consider(ask({ question: "Grant access to DB A again", runId: "run-3", report: "", at: clock() }))).toMatchObject({ action: "update", notify: false });
    expect(work.consider(ask({ question: "Grant access to db a", runId: "run-lower", report: "", at: clock() }))).toMatchObject({ action: "update", notify: false, messageId: "db-a" });
    expect(work.work().blocked).toHaveLength(1);
    expect(work.consider(ask({ question: "Grant access to DB B", runId: "run-b", report: "", at: clock() })).action).toBe("post");
    expect(work.work().blocked).toHaveLength(2);
  });

  it("distinguishes punctuated access targets and ignores trailing question punctuation", () => {
    const { work, ask } = ledger();
    const host = work.consider(ask({ question: "Grant access to db.prod" }));
    if (host.action !== "post") throw new Error("expected a blocker");
    work.attached(host.blockerId, "dot");
    expect(work.consider(ask({ runId: "hyphen", question: "Grant access to db-prod?" }))).toMatchObject({ action: "post" });
    expect(work.consider(ask({ runId: "trailing", question: "Grant access to db.prod?!" }))).toMatchObject({ action: "update", messageId: "dot" });
    expect(work.work().blocked.map(({ count }) => count)).toEqual([2, 1]);
  });

  it("preserves the direction of an access request", () => {
    const { work, ask } = ledger();
    const first = work.consider(ask({ question: "Grant host-panel access from staging to production" }));
    if (first.action !== "post") throw new Error("expected a blocker");
    work.attached(first.blockerId, "staging-to-prod");
    expect(work.consider(ask({ runId: "run-2", question: "Grant host panel access from staging to production?" }))).toMatchObject({ action: "update", messageId: "staging-to-prod" });
    expect(work.consider(ask({ runId: "run-3", question: "Grant host-panel access from production to staging" })).action).toBe("post");
  });

  it("keeps a blocker in its results chat when the destination changes", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    const newThread = store.createTask(bot.id, "New results", false)!.threadId;
    const { work, wakes, ask } = ledger({ store });
    const first = work.consider(ask({ threadId: bot.threadId }));
    if (first.action !== "post") throw new Error("expected a blocker");
    work.attached(first.blockerId, "first");
    const moved = work.consider(ask({ threadId: newThread, runId: "run-2" }));
    expect(moved.action).toBe("post");
    if (moved.action !== "post") throw new Error("expected a blocker in the new results chat");
    work.attached(moved.blockerId, "new");
    expect(work.consider(ask({ threadId: newThread, runId: "run-3" }))).toMatchObject({ action: "update", messageId: "new" });
    store.appendMessage(newThread, { role: "user", kind: "text", text: "Granted.", replyToId: "new" });
    expect(wakes).toHaveLength(1);
    expect(work.work().blocked.map((blocker) => blocker.threadId)).toEqual([bot.threadId]);
  });

  it("keeps existing open blockers answerable at capacity and evicts resolved records first", () => {
    const dir = mkdtempSync(join(tmpdir(), "unattended-capacity-"));
    try {
      const { work, ask } = ledger({ dir });
      for (let index = 0; index < 200; index += 1) {
        const opened = work.consider(ask({ runId: `db-run-${index}`, question: `Grant access to DB ${index}` }));
        if (opened.action !== "post") throw new Error("expected a blocker");
        work.attached(opened.blockerId, `db-${index}`);
        work.clearReported(new Set([`db-run-${index}`]));
      }
      const overflow = ask({ question: "Grant access to DB overflow" });
      expect(work.consider(overflow)).toEqual({ action: "leave" });
      const restored = ledger({ dir }).work;
      expect(restored.settledByPerson("db-0").woke).toBe(true);
      expect(restored.consider(overflow).action).toBe("post");
      expect(restored.isOpen("db-1")).toBe(true);
      expect(restored.work().blocked).toHaveLength(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])("requires a reply target when another actionable question is open (at capacity: %s)", (capacity) => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    const { work, wakes, ask } = ledger({ store });
    const tracked = work.consider(ask({ threadId: bot.threadId }));
    if (tracked.action !== "post") throw new Error("expected a tracked blocker");
    const trackedLine = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: tracked.text });
    work.attached(tracked.blockerId, trackedLine.id);
    for (let index = 0; capacity && index < 199; index += 1) {
      expect(work.consider(ask({ runId: `other-run-${index}`, routineId: `other-${index}` })).action).toBe("post");
    }
    const overflow = ask({ runId: "overflow-run", threadId: bot.threadId, routineId: "overflow", question: capacity ? "Grant access to the analytics account" : "May I delete the backup?" });
    expect(work.consider(overflow).action).toBe("leave");
    const question = store.appendMessage(bot.threadId, {
      role: "bot", kind: "text", text: overflow.question,
      automation: { routineId: overflow.routineId, runId: overflow.runId, name: "Overflow", trigger: "schedule", executionThreadId: "exec", scheduledFor: 0, needsYou: true, question: overflow.question },
    });

    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Yes" });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Yes", replyToId: question.id });
    expect(wakes).toEqual([]);
    expect(work.isOpen(trackedLine.id)).toBe(true);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "The mirror is open", replyToId: trackedLine.id });
    expect(wakes.map(({ routineId }) => routineId)).toEqual(["coms"]);
  });

  it("retires a deleted Results chat's blocker across restart without waking it", () => {
    const dir = mkdtempSync(join(tmpdir(), "unattended-deleted-"));
    try {
      const store = new Store(selection);
      const bot = store.createBot({ name: "Koda" });
      const threadId = store.createTask(bot.id, "Results", false)!.threadId;
      const { work, ask, wakes } = ledger({ store, dir });
      expect(work.consider(ask({ threadId })).action).toBe("post");
      store.patchTask(bot.id, threadId, { archivedAt: Date.now() });
      expect(work.work().blocked).toHaveLength(1);
      store.deleteTask(bot.id, threadId);
      expect(work.work().blocked).toEqual([]);
      expect(ledger({ dir }).work.work().blocked).toEqual([]);
      expect(wakes).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves an unreadable ledger and leaves the question on the ordinary reporting path", () => {
    const dir = mkdtempSync(join(tmpdir(), "unattended-corrupt-"));
    const file = join(dir, "unattended-work.json");
    try {
      writeFileSync(file, "missing JSON");
      const { work, ask, wakes } = ledger({ dir });
      expect(work.consider(ask()).action).toBe("leave");
      expect(work.settledByPerson("blocker").outcome).toBe("untracked");
      expect(wakes).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe("missing JSON");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves only the blocker a message answers", () => {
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
  });

  it("does not resolve a saved blocker or launch a retry while unattended work is off", () => {
    const dir = mkdtempSync(join(tmpdir(), "unattended-off-"));
    try {
      const on = ledger({ dir });
      const opened = on.work.consider(on.ask());
      if (opened.action !== "post") throw new Error("expected a blocker");
      on.work.attached(opened.blockerId, "blocker");
      const off = ledger({ dir, enabled: false });
      expect(off.work.settledByPerson("blocker")).toEqual({ outcome: "untracked", woke: false });
      expect(off.work.resolve("main", "person")).toEqual({ woke: false });
      expect(off.wakes).toEqual([]);
      expect(off.work.work().blocked).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a blocker open and its retry unused if dispatch confirms while disabled", () => {
    let enabled = true;
    const keys: string[] = [];
    let pending: string | undefined;
    const work = createUnattendedWork({
      policy: () => ({ enabled }),
      run: (_id, key, retry) => { keys.push(key); pending = retry.runId; return { id: pending }; },
    });
    const opened = work.consider(ledger().ask());
    if (opened.action !== "post") throw new Error("expected a blocker");
    work.attached(opened.blockerId, "blocker");
    expect(work.settledByPerson("blocker").outcome).toBe("queued");
    enabled = false;
    work.runDispatched(pending!);
    expect(work.isOpen("blocker")).toBe(true);
    enabled = true;
    expect(work.settledByPerson("blocker").outcome).toBe("queued");
    expect(keys).toEqual([`${opened.blockerId}:1`, `${opened.blockerId}:1`]);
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
      routineId: "coms", runId: "run-1", schedule: recurring, botId: "koda", threadId: "main", approvalMode: "full",
      question: HOST, report: "", at: 1, kind: "question",
    });
    if (opened.action !== "post") throw new Error("expected a blocker");
    work.attached(opened.blockerId, "blocker");
    expect(work.resolve("main", "person")).toEqual({ woke: false });
    expect(work.work().blocked).toHaveLength(1);
    mode = "no";
    expect(work.settledByPerson("blocker")).toEqual({ outcome: "refused", woke: false });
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

  it.each(["paused", "once"])("refuses an unattended retry for a %s routine while accepting Run now", (kind) => {
    const manager = new RoutineManager({ botState: () => "busy", createTask: () => null, startTurn: async () => {} });
    try {
      const schedule = kind === "once" ? { type: "once" as const, at: Date.now() + 60 * MINUTE } : recurring;
      const routine = manager.create({ name: "Check", prompt: "Check.", botId: "koda", schedule, enabled: kind !== "paused" });
      expect(manager.runNow(routine.id, undefined, { runId: "retry", botId: "koda" })).toBeNull();
      expect(manager.runNow(routine.id)).not.toBeNull();
    } finally {
      manager.close();
    }
  });

  it("releases a queued retry when unattended work is disabled before dispatch", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    let enabled = true;
    let busy = true;
    const started: string[] = [];
    let manager: RoutineManager;
    const { work, routineHooks } = createUnattendedRoutines({
      dir: DATA_DIR, store, policy: () => ({ enabled }), routines: () => manager, shuttingDown: () => false,
      starterWake: () => undefined, syncRun: () => {},
      startTurn: async (_bot, _prompt, args) => { started.push(args.automationRunId); args.onDispatched(); },
    });
    manager = new RoutineManager({
      ...routineHooks,
      botState: () => busy ? "busy" : "ready",
      createTask: () => ({ threadId: "execution" }),
    });
    try {
      const routine = manager.create({ name: "Check", prompt: "Check.", botId: bot.id, schedule: recurring });
      const blocker = work.consider(ledger().ask({ routineId: routine.id, taskKey: routineTaskKey(routine), botId: bot.id, threadId: bot.threadId }));
      if (blocker.action !== "post") throw new Error("expected a blocker");
      work.attached(blocker.blockerId, "question");
      expect(work.settledByPerson("question").outcome).toBe("queued");
      await manager.tick();
      const retry = manager.listRuns()[0]!;
      expect(retry.status).toBe("queued");
      enabled = false;
      busy = false;
      const ordinary = manager.runNow(routine.id)!;
      await manager.tick();
      expect(started).toEqual([ordinary.id]);
      expect(manager.runById(retry.id)?.status).toBe("failed");
      expect(work.isOpen("question")).toBe(true);
      enabled = true;
      expect(work.settledByPerson("question").outcome).toBe("queued");
      expect(manager.listRuns()).toHaveLength(3);
    } finally {
      manager.close();
    }
  });

  it("releases a retry when unattended work is disabled during turn setup", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    let enabled = true;
    let submit: (() => void) | undefined;
    let manager: RoutineManager;
    const { work, routineHooks } = createUnattendedRoutines({
      dir: DATA_DIR, store, policy: () => ({ enabled }), routines: () => manager, shuttingDown: () => false,
      starterWake: () => undefined, syncRun: () => {},
      startTurn: async (_bot, _prompt, args) => {
        submit = () => {
          const refusal = args.promptRefusal?.();
          if (refusal) args.onDispatchError(refusal);
          else args.onDispatched();
        };
      },
    });
    manager = new RoutineManager({ ...routineHooks, botState: () => "ready", createTask: () => ({ threadId: "execution" }) });
    try {
      const routine = manager.create({ name: "Check", prompt: "Check.", botId: bot.id, schedule: recurring });
      const blocker = work.consider(ledger().ask({ routineId: routine.id, taskKey: routineTaskKey(routine), botId: bot.id, threadId: bot.threadId }));
      if (blocker.action !== "post") throw new Error("expected a blocker");
      work.attached(blocker.blockerId, "question");
      expect(work.settledByPerson("question").outcome).toBe("queued");
      await manager.tick();
      const [retry] = manager.listRuns();
      expect(retry?.status).toBe("running");
      expect(submit).toBeDefined();
      enabled = false;
      submit!();
      expect(manager.runById(retry!.id)).toMatchObject({ status: "failed", unattendedRetry: "pending" });
      expect(work.isOpen("question")).toBe(true);
      expect(work.retryPending(retry!.id)).toBe(false);
    } finally {
      manager.close();
    }
  });

  it("reconciles a confirmed retry after a blocker ledger failure and never dispatches it again on restart", async () => {
    const dir = join(DATA_DIR, "blocker-ledger");
    const moved = join(DATA_DIR, "moved-ledger");
    const started: string[] = [];
    let work = createUnattendedWork({
      dir, policy: () => ({ enabled: true }),
      run: (id, _wakeKey, retry) => manager.runNow(id, undefined, retry),
    });
    const options = {
      botState: () => "ready" as const,
      createTask: () => ({ threadId: "execution" }),
      startTurn: async (...args: Parameters<ConstructorParameters<typeof RoutineManager>[0]["startTurn"]>) => {
        started.push(args[6]);
        renameSync(dir, moved);
        writeFileSync(dir, "");
        args[7]();
      },
      onRunChanged: (run: RoutineRun) => work.runChanged(run),
      onRunDispatched: (id: string) => work.runDispatched(id),
    };
    let manager = new RoutineManager(options);
    try {
      const routine = manager.create({ name: "Check", prompt: "Check.", botId: "koda", schedule: recurring });
      const opened = work.consider(ledger().ask({ routineId: routine.id, taskKey: routineTaskKey(routine) }));
      if (opened.action !== "post") throw new Error("expected a blocker");
      work.attached(opened.blockerId, "question");
      work.settledByPerson("question");
      await manager.tick();
      expect(started).toHaveLength(1);
      expect(work.isOpen("question")).toBe(true);
      rmSync(dir);
      renameSync(moved, dir);
      manager.close();
      work = createUnattendedWork({ dir, policy: () => ({ enabled: true }) });
      manager = new RoutineManager(options);
      work.restoreWakes((id) => manager.runById(id));
      expect(work.settledByPerson("question")).toMatchObject({ outcome: "settled", wakeKey: `${opened.blockerId}:1` });
      expect(work.isOpen("question")).toBe(false);
      expect(manager.runById(started[0]!)?.status).toBe("failed");
      await manager.tick();
      expect(started).toHaveLength(1);
    } finally {
      manager.close();
    }
  });

  it("passes a targeted answer to the fresh execution of an interval routine", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    const other = store.createBot({ name: "Other" });
    const starts: Array<{ threadId: string; prompt: string }> = [];
    const manager = new RoutineManager({
      botState: () => "ready",
      createTask: (botId, title) => store.createTask(botId, title, false),
      startTurn: async (_botId, threadId, prompt) => { starts.push({ threadId, prompt }); },
      onRunChanged: (run) => work.runChanged(run),
    });
    const work = createUnattendedWork({
      store, policy: () => ({ enabled: true }), run: (id, _wakeKey, retry) => manager.runNow(id, undefined, retry),
    });
    const routine = manager.create({
      name: "Check feed", prompt: "Check the account feed.", botId: bot.id, botIds: [bot.id, other.id],
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() }, continuity: false, sameConversation: false,
    });
    try {
      const opened = work.consider(ledger().ask({ routineId: routine.id, taskKey: routineTaskKey(routine), botId: bot.id, threadId: bot.threadId, question: "Which of your accounts should I use?" }));
      if (opened.action !== "post") throw new Error("expected a blocker");
      work.attached(opened.blockerId, "account");
      store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Acme", replyToId: "account" });
      await manager.tick();
      expect(starts).toEqual([{ threadId: expect.any(String), prompt: expect.stringContaining('Answer: "Acme"') }]);
      expect(starts[0]?.threadId).not.toBe(bot.threadId);
      expect(starts[0]?.prompt).toContain('Question: "Which of your accounts should I use?"');
      expect(starts[0]?.prompt).toContain("Check the account feed.");
      expect(manager.routineById(routine.id)?.prompt).toBe("Check the account feed.");
      expect(JSON.stringify(manager.listRuns())).not.toContain("Acme");
    } finally {
      manager.close();
    }
  });

  it("refuses a targeted answer for edited instructions while Run now uses the new task", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    const started: string[] = [];
    const manager = new RoutineManager({
      botState: () => "ready", createTask: () => ({ threadId: "execution" }),
      startTurn: async (_botId, _threadId, prompt) => { started.push(prompt); },
    });
    const work = createUnattendedWork({ store, policy: () => ({ enabled: true }), run: (id, _wakeKey, retry) => manager.runNow(id, undefined, retry) });
    try {
      const routine = manager.create({ name: "Check", prompt: "Check the account feed.", botId: bot.id, schedule: recurring, sameConversation: false });
      const oldRun = manager.runNow(routine.id)!;
      manager.update(routine.id, { prompt: "Check the delivery feed." });
      const blocker = work.consider(ledger().ask({ routineId: routine.id, taskKey: oldRun.taskKey, botId: bot.id,
        threadId: bot.threadId, question: "Which of your accounts should I use?" }));
      if (blocker.action !== "post") throw new Error("expected a blocker");
      work.attached(blocker.blockerId, "account");
      store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Acme", replyToId: "account" });
      expect(work.settledByPerson("account").outcome).toBe("refused");
      expect(manager.listRuns().map((run) => run.id)).toEqual([oldRun.id]);
      expect(work.isOpen("account")).toBe(true);
      manager.runNow(routine.id);
      await manager.tick();
      expect(started.filter((prompt) => prompt.includes("Check the delivery feed."))).toHaveLength(1);
      expect(started.some((prompt) => prompt.includes("Acme"))).toBe(false);
    } finally {
      manager.close();
    }
  });

  it("reserves a retry while queued and reuses its wake key after a failure before start", async () => {
    let paused = true;
    const wakeKeys: string[] = [];
    const manager = new RoutineManager({
      botState: () => "ready",
      pausedText: () => paused ? "Paused" : null,
      createTask: () => ({ threadId: "execution" }),
      startTurn: async (_bot, _thread, _prompt, _on, _source, _refuse, _runId, dispatched) => { dispatched(); },
      onRunChanged: (run) => work.runChanged(run),
      onRunDispatched: (id) => work.runDispatched(id),
    });
    const openLedger = () => createUnattendedWork({
      dir: DATA_DIR, policy: () => ({ enabled: true }),
      run: (id, wakeKey, retry) => { wakeKeys.push(wakeKey); return manager.runNow(id, undefined, retry); },
    });
    let work = openLedger();
    const routine = manager.create({
      name: "Check feed", prompt: "Check the feed.", botId: "koda", schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() },
    });
    try {
      const opened = work.consider(ledger().ask({ routineId: routine.id, taskKey: routineTaskKey(routine) }));
      if (opened.action !== "post") throw new Error("expected a blocker");
      work.attached(opened.blockerId, "question");
      expect(work.settledByPerson("question").outcome).toBe("queued");
      expect(work.isOpen("question")).toBe(true);
      work = openLedger();
      work.restoreWakes((id) => manager.runById(id));
      expect(work.settledByPerson("question").outcome).toBe("queued");
      expect(manager.listRuns().map((run) => run.status)).toEqual(["queued"]);
      await manager.tick();
      expect(manager.listRuns()[0]?.status).toBe("failed");
      expect(manager.listRuns()[0]?.startedAt).toBeUndefined();
      expect(work.isOpen("question")).toBe(true);
      paused = false;
      work.settledByPerson("question");
      await manager.tick();
      expect(manager.listRuns().find((run) => run.status === "running")?.startedAt).toBeTypeOf("number");
      expect(work.isOpen("question")).toBe(false);
      expect(wakeKeys).toEqual([`${opened.blockerId}:1`, `${opened.blockerId}:1`]);
    } finally {
      manager.close();
    }
  });

  it.each(["async refusal", "throw"])("keeps the retry reserved until provider dispatch confirms after a %s", async (failure) => {
    let refuse: ((message: string) => void) | undefined;
    let confirm: (() => void) | undefined;
    const wakeKeys: string[] = [];
    const manager = new RoutineManager({
      botState: () => "ready",
      createTask: () => ({ threadId: "execution" }),
      startTurn: async (_bot, _thread, _prompt, _on, _source, refused, _runId, dispatched) => {
        if (wakeKeys.length === 1 && failure === "throw") throw Object.assign(new Error("Refused"), { status: 409 });
        refuse = refused;
        confirm = dispatched;
      },
      onRunChanged: (run) => work.runChanged(run),
      onRunDispatched: (id) => work.runDispatched(id),
    });
    const work = createUnattendedWork({
      policy: () => ({ enabled: true }),
      run: (id, key, retry) => { wakeKeys.push(key); return manager.runNow(id, undefined, retry); },
    });
    try {
      const routine = manager.create({ name: "Check feed", prompt: "Check the feed.", botId: "koda", schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
      const opened = work.consider(ledger().ask({ routineId: routine.id, taskKey: routineTaskKey(routine) }));
      if (opened.action !== "post") throw new Error("expected a blocker");
      work.attached(opened.blockerId, "question");
      expect(work.settledByPerson("question").outcome).toBe("queued");
      await manager.tick();
      expect(manager.listRuns()[0]?.startedAt).toBeTypeOf("number");
      if (failure === "async refusal") {
        expect(work.isOpen("question")).toBe(true);
        expect(work.settledByPerson("question").outcome).toBe("queued");
        expect(wakeKeys).toHaveLength(1);
        refuse!("Refused");
      }
      expect(manager.listRuns()[0]?.status).toBe("failed");
      expect(work.isOpen("question")).toBe(true);
      expect(work.settledByPerson("question").outcome).toBe("queued");
      await manager.tick();
      expect(work.isOpen("question")).toBe(true);
      if (failure === "async refusal") {
        const running = manager.listRuns().find((run) => run.status === "running")!;
        const done = { eventId: "done", provider: "fake", threadId: "execution", createdAt: new Date().toISOString(), type: "turn.completed", ok: true } as const;
        manager.handleRuntimeEvent(done, running.id);
        expect(work.isOpen("question")).toBe(false);
      }
      confirm!();
      expect(work.isOpen("question")).toBe(false);
      expect(wakeKeys).toEqual([`${opened.blockerId}:1`, `${opened.blockerId}:1`]);
    } finally {
      manager.close();
    }
  });

  it("reports a refused inbox retry and dismisses the question once its routine is deleted", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Koda" });
    const manager = new RoutineManager({ botState: () => "ready", createTask: () => null, startTurn: async () => {} });
    const waits = createPersonWaits({ store, notify: () => {}, threadsWithCards: () => [] });
    const work = createUnattendedWork({
      policy: () => ({ enabled: true }),
      run: () => null,
      routineExists: (id) => manager.routineHeld(id) !== undefined,
      closed: (threadId, messageId) => {
        const { needsYou: _settled, ...automation } = store.messagesFor(threadId).find((row) => row.id === messageId)!.automation!;
        store.patchMessage(threadId, messageId, { automation });
      },
    });
    const inbox = createPlaceInbox({
      dataDir: DATA_DIR, store, openCards: () => [], live: () => false, viewer: () => ({ kind: "owner" }),
      sees: () => true, mayAnswer: () => true, guestOf: () => null, guestName: () => undefined, handedBy: () => null,
      send: () => {}, waiting: () => waits.waiting(), settleBlocker: (id) => work.settledByPerson(id).outcome,
    });
    try {
      const routine = manager.create({ name: "Check feed", prompt: "Check the feed.", botId: bot.id, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
      const opened = work.consider(ledger().ask({ routineId: routine.id, taskKey: routineTaskKey(routine), botId: bot.id, threadId: bot.threadId }));
      if (opened.action !== "post") throw new Error("expected a blocker");
      const question = store.appendMessage(bot.threadId, {
        role: "bot", kind: "text", text: opened.text,
        automation: { routineId: routine.id, runId: "run-1", name: routine.name, trigger: "schedule", executionThreadId: "exec", scheduledFor: 0, needsYou: true },
      });
      work.attached(opened.blockerId, question.id);
      const owner = { kind: "loopback", scopes: [] } as const;
      expect(inbox.markDone(owner, question.id)).toBe("an ask");
      expect(work.isOpen(question.id)).toBe(true);
      expect(manager.remove(routine.id)).toBe(true);
      expect(inbox.markDone(owner, question.id)).toBe("done");
      expect(work.isOpen(question.id)).toBe(false);
      expect(waits.waiting()).toEqual([]);
      expect(manager.listRuns()).toEqual([]);
    } finally {
      manager.close();
    }
  });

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
      store, unattended: work, routines: () => ({ routineHeld: () => ({ schedule: recurring }), listRuns: () => [...runs.values()], noteReport: (id: string, report: RoutineRunReport | undefined) => { const run = runs.get(id); if (run && report) run.report = report; return run ?? null; }, runForThread: () => null }),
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
    expect(restingRoutineAsk(path, 0, (_routineId, messageId) => work.isOpen(messageId))?.messageId).toBe(asking[0]?.id);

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
      store, unattended: work, routines: () => ({ routineHeld: () => ({ schedule: recurring }), listRuns: () => [...runs.values()], noteReport: (id: string, report: RoutineRunReport | undefined) => { const run = runs.get(id); if (run && report) run.report = report; return run ?? null; }, runForThread: () => null }),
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
