import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { TRIAL_CREDIT_REFUSED } from "../shared/trial-credit.ts";
import { runSpacing } from "./routine-failure-spacing.ts";
import {
  classifyRoutineFailure, dispatchRefusal, nextScheduledRun, retryNote, ROUTINE_BUSY_RECHECK_MS, ROUTINE_BUSY_WAIT_MS, weekRuns, type RoutineAlert,
} from "./routine-recovery.ts";
import { heldFacts } from "./room-run-failures.ts";
import { RoutineManager, type Routine, type RoutineManagerOptions, type RoutineRun } from "./routines.ts";
import { claudeLimitError } from "./drivers/claude-limits.ts";
import { codexSignInExpired } from "./drivers/codex-errors.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const START = new Date(2026, 7, 17, 8, 0, 0).getTime();
const SECOND = 1_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ROUTING = "stream error: workspace routing discovery failed: error sending request";
const STALL = "No activity for 20 minutes — the routine was stopped";
const SIGNED_OUT = "Not logged in · Please run /login";
const SIGN_IN_ACTION = "This bot's AI is signed out. Sign in again in Settings → AI.";
const BUSY = "this thread is already working — interrupt it first";
const CRASH = "claude exited 3 before result: fake-claude: simulated crash before result";
const CAPPED = "Stopped after 40 tool calls without a final answer";
const DENIED = "One or more tool operations failed or were denied. See the tool results; the final response is not an execution receipt.";
const NO_HOURS = "This month's cloud desktop hours are used up. See your plan on the Plan page.";
type EventBody = RuntimeEvent extends infer E ? E extends RuntimeEvent ? Omit<E, "eventId" | "provider" | "threadId" | "createdAt"> : never : never;

const model = (name: string) => ({ instanceId: name, model: "default" });
const attempt = (failed: string, target: string) => ({ failed: model(failed), target: model(target), scope: "model" as const });

function harness(extra: Partial<RoutineManagerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-recovery-"));
  dirs.push(dir);
  let now = START;
  let tasks = 0;
  let refusal: Error | null = null;
  const attempts: string[] = [];
  const started: Array<{ threadId: string; prompt: string }> = [];
  const failed: Array<{ run: RoutineRun; alert: RoutineAlert | null | undefined }> = [];
  const deferred: Array<{ run: RoutineRun; alert?: RoutineAlert }> = [];
  const cut: RoutineRun[] = [];
  const options: RoutineManagerOptions = {
    file: join(dir, "routines.json"),
    now: () => now,
    botState: () => "ready",
    createTask: () => ({ threadId: `thread-${++tasks}` }),
    startTurn: async (_botId, threadId, prompt) => {
      attempts.push(threadId);
      if (refusal) throw refusal;
      started.push({ threadId, prompt });
    },
    onRunFailed: (run, alert) => failed.push({ run, alert }),
    onRunDeferred: (run, alert) => deferred.push({ run, alert }),
    onRunCut: (run) => cut.push(run),
    ...extra,
  };
  let manager = new RoutineManager(options);
  const event = (threadId: string, body: EventBody) =>
    manager.handleRuntimeEvent({ eventId: `event-${Math.random()}`, provider: "fake", threadId, createdAt: new Date(0).toISOString(), ...body } as RuntimeEvent);
  return {
    options, attempts, started, failed, deferred, cut,
    get manager() { return manager; },
    restart: () => { manager = new RoutineManager(options); return manager; },
    tasks: () => tasks,
    refuse: (error: Error | null) => { refusal = error; },
    advance: async (ms: number) => { now += ms; await manager.tick(); },
    runs: () => manager.listRuns(),
    run: (id: string) => manager.listRuns().find((run) => run.id === id)!,
    routine: (botId = "maus-1", name = "Inbox sweep") =>
      manager.create({ name, prompt: "Sweep the inbox", botId, schedule: { type: "daily", time: "09:00", weekdays: [3] } }),
    start: async (routineId: string) => {
      const run = manager.runNow(routineId)!;
      await manager.tick();
      return manager.listRuns().find((candidate) => candidate.id === run.id)!;
    },
    event,
    fail: (threadId: string, message: string, extra: { stopReason?: string } & Partial<Extract<RuntimeEvent, { type: "runtime.error" }>> = {}) => {
      const { stopReason, ...flags } = extra;
      event(threadId, { type: "runtime.error", message, ...flags });
      event(threadId, { type: "turn.completed", ok: false, stopReason: stopReason ?? null });
    },
    complete: (threadId: string, text = "Inbox swept.") => {
      event(threadId, { type: "item.completed", itemType: "assistant_text", text });
      event(threadId, { type: "turn.completed", ok: true });
    },
  };
}

describe("classifyRoutineFailure", () => {
  it.each<[string, Parameters<typeof classifyRoutineFailure>[1], ReturnType<typeof classifyRoutineFailure>]>([
    // The turn watchdog's stall is never retried; an engine's own stall is.
    [STALL, { cause: "stalled" }, { kind: "final" }],
    ["OpenCode sent nothing for 10 minutes with no tool running, so the turn was stopped as stuck.", { stalled: true, stopReason: "rpc_error" }, { kind: "retry", cause: "stalled" }],
    [BUSY, { cause: "busy" }, { kind: "busy" }],
    ["xAI hit a rate limit (HTTP 429). Wait a minute, then run it again.", {}, { kind: "retry", cause: "rate_limited" }],
    ["Claude is overloaded right now (HTTP 529). This is usually temporary, so try again in a few minutes.", {}, { kind: "retry", cause: "provider" }],
    [ROUTING, {}, { kind: "retry", cause: "provider" }],
    [SIGNED_OUT, { setup: true, stopReason: "auth_required" }, { kind: "owner", cause: "signed_out" }],
    ["workspace routing discovery unauthorized (401)", {}, { kind: "owner", cause: "signed_out" }],
    [codexSignInExpired("workspace routing discovery unauthorized (401)"), {}, { kind: "owner", cause: "signed_out" }],
    ["API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"Invalid bearer token\"}}", {}, { kind: "owner", cause: "signed_out" }],
    // A 401, 403 or "forbidden" that is not the engine's own sign-in fails with its own words, never as a sign-out.
    ["unexpected status 403 Forbidden: {\"detail\":{\"code\":\"unsupported_country_region_territory\"}}", {}, { kind: "final" }],
    ["The GitHub tool answered 401 Unauthorized: Bad credentials", {}, { kind: "final" }],
    ["forbidden: this bot box was not granted that app", {}, { kind: "final" }],
    ["Your xAI account is out of credits (xAI says: \"Your team has run out of credits\"). Add credits with xAI, then run it again.", {}, { kind: "owner", cause: "credits" }],
    ["Internal error: API error (status 402 Payment Required): pay up", { setup: true, stopReason: "auth_required" }, { kind: "owner", cause: "credits" }],
    [TRIAL_CREDIT_REFUSED.used_up, { setup: true, trialCredit: "used_up" }, { kind: "owner", cause: "credits" }],
    ["Your Claude 5-hour limit is used up.", { stopReason: "quota", limitResetsAt: START + 3_600_000 }, { kind: "owner", cause: "usage_limit", resetsAt: START + 3_600_000 }],
    ["You've hit your weekly limit · resets Oct 12 at 2:30pm (Asia/Calcutta)", {}, { kind: "owner", cause: "usage_limit" }],
    ["Claude Code is too old for this model. Update it.", { setup: true, stopReason: "update_required" }, { kind: "owner", cause: "setup" }],
    ["The engine stopped without saying why (stop reason: cancelled).", { stopReason: "cancelled" }, { kind: "final" }],
    ["the turn was interrupted", {}, { kind: "final" }],
    // Any other failure gets one retry...
    [CRASH, {}, { kind: "retry", cause: "failed" }],
    ["The bot did not complete this run", {}, { kind: "retry", cause: "failed" }],
    // ...except a stop someone pressed or typed, a refusal and a spent cap.
    [CRASH, { stopReason: "interrupted" }, { kind: "final" }],
    ["The engine stopped without saying why (stop reason: refusal).", { stopReason: "refusal" }, { kind: "final" }],
    ["The model refused the request (HTTP 400): unsupported model", {}, { kind: "final" }],
    // A model its engine has no route to fails the same way every time, raw or in the plain words the person sees.
    ["Internal error: Unsupported package for chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017: unknown (session/prompt, service: session, provider.no-route)", { stopReason: "rpc_error" }, { kind: "final" }],
    ["OpenCode can't use the model chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017 here, so choose another model for this bot.", { stopReason: "rpc_error" }, { kind: "final" }],
    [CAPPED, {}, { kind: "final" }],
    ["Model-call limit reached before a final answer", {}, { kind: "final" }],
    ["The bot repeated the same call 6 times, so it was stopped", { cause: "cap" }, { kind: "final" }],
    ["The routine was deleted before it could start", { cause: "refused" }, { kind: "final" }],
    [DENIED, { stopReason: "tool_error" }, { kind: "final" }],
    // A start that failed before its turn began is judged by its words, and never retried as a crash.
    [NO_HOURS, { cause: "refused" }, { kind: "final" }],
    [CRASH, { cause: "refused" }, { kind: "final" }],
    [SIGNED_OUT, { cause: "refused" }, { kind: "owner", cause: "signed_out" }],
    ["xAI hit a rate limit (HTTP 429). Wait a minute, then run it again.", { cause: "refused" }, { kind: "retry", cause: "rate_limited" }],
    ['Google Gemini (Antigravity) had a temporary server problem (HTTP 404; Google Gemini (Antigravity) says: "Requested entity was not found"). Try again in a few minutes.', {}, { kind: "retry", cause: "provider" }],
    ['Google Gemini (Antigravity) stopped with an error (HTTP 404; Google Gemini (Antigravity) says: "Requested entity was not found").', {}, { kind: "final" }],
    ["HTTP 404: model not found", {}, { kind: "final" }],
    ["HTTP 404 NOT_FOUND: Requested entity was not found. model not found", {}, { kind: "final" }],
    ["API Error: 410: NOT_FOUND (code 404): Requested entity was not found.", {}, { kind: "final" }],
    ["NOT_FOUND (code 404): Requested entity was not found. no such thread", {}, { kind: "final" }],
    ["NOT_FOUND (code 404): Requested entity was not found. cancelled by user", {}, { kind: "final" }],
    ["HTTP 403 Forbidden: NOT_FOUND (code 404): Requested entity was not found.", {}, { kind: "final" }],
  ])("%s", (failure, facts, verdict) => {
    expect(classifyRoutineFailure(failure, facts)).toEqual(verdict);
  });

  it("reads a busy refusal from its code, never its words", () => {
    expect(dispatchRefusal(Object.assign(new Error(BUSY), { status: 409, code: "thread_busy" }))).toEqual({ cause: "busy" });
    expect(dispatchRefusal(Object.assign(new Error("this provider account is being updated"), { status: 409, code: "settling" }))).toEqual({ cause: "busy" });
    expect(dispatchRefusal("thread_busy")).toEqual({});
  });

  it("reads the spend cap and any other refusal to start, and leaves an engine that would not spawn a plain failure", () => {
    expect(dispatchRefusal(Object.assign(new Error("this workspace has reached its monthly spend limit of $20.00"), { status: 409, code: "spend_cap" }))).toEqual({ cause: "cap" });
    expect(dispatchRefusal(Object.assign(new Error(BUSY), { status: 409 }))).toEqual({ cause: "refused" });
    expect(dispatchRefusal(Object.assign(new Error("no such bot"), { status: 404 }))).toEqual({ cause: "refused" });
    expect(dispatchRefusal(new Error("spawn claude ENOENT"))).toEqual({});
  });
});

describe("an unattended run that fails for a passing reason", () => {
  it("starts again once in its own thread, tells the engine to check what it already did, and completes", async () => {
    const h = harness();
    const run = await h.start(h.routine().id);
    h.event("thread-1", { type: "item.started", itemType: "tool", itemId: "t1", title: "shell" });
    h.event("thread-1", { type: "item.completed", itemType: "assistant_text", text: "Half done" });
    h.fail("thread-1", ROUTING);
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "provider", threadId: "thread-1", retryAt: START + 15 * SECOND,
      attention: `Starting again shortly after a temporary error: ${ROUTING}`,
      attentionCode: "routines.server.retryAfter", attentionParams: { why: "routines.server.part.provider", failure: ROUTING } });
    expect(h.failed).toEqual([]);

    await h.advance(14 * SECOND);
    expect(h.started).toHaveLength(1);
    await h.advance(2 * SECOND);
    expect(h.started.map((turn) => turn.threadId)).toEqual(["thread-1", "thread-1"]);
    expect(h.started[1]!.prompt).toBe(`${h.started[0]!.prompt}\n\n${retryNote("provider")}`);
    h.complete("thread-1");
    expect(h.run(run.id)).toMatchObject({ status: "completed", retried: "provider", output: "Inbox swept.", attention: undefined, error: undefined });
    expect(h.tasks()).toBe(1);
  });

  it("fails the second time, and says it was retried", async () => {
    const h = harness();
    const run = await h.start(h.routine().id);
    h.fail("thread-1", ROUTING);
    await h.advance(16 * SECOND);
    h.fail("thread-1", ROUTING);
    expect(h.run(run.id)).toMatchObject({ status: "failed", retried: "provider", error: `Failed after one automatic retry: ${ROUTING}` });
    expect(h.failed).toHaveLength(1);
    expect(h.failed[0]!.alert).toBeUndefined();
    await h.advance(MINUTE);
    expect(h.started).toHaveLength(2);
  });

  it("explains a quiet AI stream when retrying and after the retry fails", async () => {
    const h = harness();
    const run = await h.start(h.routine().id);
    h.fail("thread-1", "Streaming idle timeout elapsed");
    expect(h.run(run.id)).toMatchObject({
      status: "queued",
      attention: "The AI stopped answering. This run will try again shortly.",
      attentionCode: "routines.server.retryAfterStreamIdle",
    });

    await h.advance(16 * SECOND);
    h.fail("thread-1", "Streaming idle timeout elapsed");
    expect(h.run(run.id)).toMatchObject({
      status: "failed",
      error: "The AI stopped answering during the automatic retry. Run the automation again to try once more.",
      errorCode: "routines.server.failedAfterStreamIdleRetry",
    });
    expect(h.started).toHaveLength(2);
  });

  it("waits a minute after a rate limit", async () => {
    const h = harness();
    const run = await h.start(h.routine().id);
    h.fail("thread-1", "Claude hit a rate limit (HTTP 429). Wait a minute, then run it again.");
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "rate_limited", retryAt: START + MINUTE });
    await h.advance(59 * SECOND);
    expect(h.started).toHaveLength(1);
    await h.advance(2 * SECOND);
    expect(h.started).toHaveLength(2);
  });

  it("starts again once after its engine stalled, ignores the stalled turn's own end, and fails on a second stall", async () => {
    const h = harness();
    const run = await h.start(h.routine().id);
    const engineStall = "OpenCode sent nothing for 10 minutes with no tool running, so the turn was stopped as stuck.";
    h.fail("thread-1", engineStall, { stalled: true, stopReason: "rpc_error" });
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "stalled", attention: `Starting again shortly after the AI stalled: ${engineStall}` });
    h.event("thread-1", { type: "turn.completed", ok: false, stopReason: "interrupted" });
    expect(h.run(run.id).status).toBe("queued");
    await h.advance(16 * SECOND);
    expect(h.started.map((turn) => turn.threadId)).toEqual(["thread-1", "thread-1"]);
    expect(h.started[1]!.prompt).toContain(retryNote("stalled"));

    h.fail("thread-1", engineStall, { stalled: true, stopReason: "rpc_error" });
    expect(h.run(run.id)).toMatchObject({ status: "failed", retried: "stalled", error: `Failed after one automatic retry: ${engineStall}` });
    expect(h.failed.map(({ run: failed }) => failed.id)).toEqual([run.id]);
  });

  it("never starts a run again that the turn watchdog stopped as stalled: its owner and Chief hear at once", async () => {
    const h = harness();
    const run = await h.start(h.routine().id);
    h.manager.failThread("thread-1", STALL, { cause: "stalled" });
    expect(h.run(run.id)).toMatchObject({ status: "failed", error: STALL });
    expect(h.run(run.id).retried).toBeUndefined();
    await h.advance(MINUTE);
    expect(h.started).toHaveLength(1);
    expect(h.failed.map(({ run: failed }) => failed.id)).toEqual([run.id]);
  });

  it("retries any other failure once, then fails it and tells of it once: a second failure is never retried", async () => {
    const h = harness();
    const run = await h.start(h.routine().id);
    h.fail("thread-1", CRASH);
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "failed", attention: `Starting again shortly after a failure: ${CRASH}` });
    expect(h.failed).toEqual([]);
    await h.advance(16 * SECOND);
    expect(h.started.map((turn) => turn.threadId)).toEqual(["thread-1", "thread-1"]);
    expect(h.started[1]!.prompt).toBe(`${h.started[0]!.prompt}\n\n${retryNote("failed")}`);

    h.fail("thread-1", CRASH);
    expect(h.run(run.id)).toMatchObject({ status: "failed", retried: "failed", error: `Failed after one automatic retry: ${CRASH}` });
    expect(h.failed.map(({ run: failed }) => failed.id)).toEqual([run.id]);
    await h.advance(MINUTE);
    expect(h.started).toHaveLength(2);
  });

  it.each<[string, (h: ReturnType<typeof harness>) => void]>([
    ["a Stop the owner pressed or typed", (h) => h.fail("thread-1", CRASH, { stopReason: "interrupted" })],
    ["a turn cap", (h) => h.fail("thread-1", CAPPED)],
    ["the repeat guard", (h) => h.manager.failThread("thread-1", "The bot repeated the same call 6 times, so it was stopped", { cause: "cap" })],
    ["an AI that declined", (h) => h.fail("thread-1", "I can't help with that.", { stopReason: "refusal" })],
    ["a tool call the person denied", (h) => h.fail("thread-1", DENIED, { stopReason: "tool_error" })],
    ["a Codex session whose encrypted reasoning could not be verified", (h) => h.fail("thread-1", "Request failed", { stopReason: "invalid_encrypted_content" })],
    ["an invalid_request_error with no HTTP status", (h) => h.fail("thread-1", "invalid_request_error: bad input")],
  ])("never retries a run ended by %s", async (_what, end) => {
    const h = harness();
    const run = await h.start(h.routine().id);
    end(h);
    expect(h.run(run.id).status).toBe("failed");
    expect(h.run(run.id).retried).toBeUndefined();
    await h.advance(MINUTE);
    expect(h.started).toHaveLength(1);
  });

  it("never retries a run whose start failed before its turn began", async () => {
    const dispatchErrors: Array<(message: string) => void> = [];
    const h = harness({ startTurn: async (_botId, _threadId, _prompt, _runOn, _trigger, onDispatchError) => { dispatchErrors.push(onDispatchError); } });
    const run = await h.start(h.routine().id);
    dispatchErrors[0]!(NO_HOURS);
    expect(h.run(run.id)).toMatchObject({ status: "failed", error: NO_HOURS });
    expect(h.run(run.id).retried).toBeUndefined();
    await h.advance(MINUTE);
    expect(dispatchErrors).toHaveLength(1);
  });

  it("never retries a run the spend cap kept from starting", async () => {
    const h = harness();
    h.refuse(Object.assign(new Error("this workspace has reached its monthly spend limit of $20.00"), { status: 409, code: "spend_cap" }));
    const run = await h.start(h.routine().id);
    expect(h.run(run.id)).toMatchObject({ status: "failed", error: "this workspace has reached its monthly spend limit of $20.00" });
    h.refuse(null);
    await h.advance(MINUTE);
    expect(h.attempts).toHaveLength(1);
  });

  it("never starts a room goal again by itself", async () => {
    const h = harness({ goalState: () => "ready", createGoalTask: () => ({ threadId: "goal-1" }), startGoal: async () => {} });
    const routine = h.manager.create({ name: "Team goal", prompt: "Ship it", botId: "maus-1", target: "room-goal", groupId: "group-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    const run = await h.start(routine.id);
    h.manager.failThread("goal-1", "Claude is overloaded right now (HTTP 529).");
    expect(h.run(run.id)).toMatchObject({ status: "failed", error: "Claude is overloaded right now (HTTP 529)." });
    expect(h.run(run.id).retried).toBeUndefined();
    const signedOut = await h.start(routine.id);
    h.manager.failThread("goal-1", "workspace routing discovery unauthorized (401)", { cause: "busy" });
    expect(h.run(signedOut.id)).toMatchObject({ status: "failed", error: "workspace routing discovery unauthorized (401)" });
    expect(h.failed.map(({ alert }) => alert)).toEqual([undefined, undefined]);
  });
});

describe("an unattended run whose bot is busy when it starts", () => {
  const busy = () => Object.assign(new Error(BUSY), { status: 409, code: "thread_busy" });

  it("waits in its own thread instead of failing, then runs once the bot is free", async () => {
    const h = harness();
    h.refuse(busy());
    const run = await h.start(h.routine().id);
    expect(h.run(run.id)).toMatchObject({ status: "queued", threadId: "thread-1", deferredAt: START, retryAt: START + ROUTINE_BUSY_RECHECK_MS,
      attention: `Waiting to start: ${BUSY}`, attentionCode: "routines.server.waitingToStart", attentionParams: { failure: BUSY } });
    expect(h.run(run.id).retried).toBeUndefined();
    expect(h.failed).toEqual([]);
    await h.advance(ROUTINE_BUSY_RECHECK_MS - SECOND);
    expect(h.attempts).toHaveLength(1);

    // A wait is not a retry, and a restart leaves it waiting.
    h.restart();
    expect(h.run(run.id)).toMatchObject({ status: "queued", deferredAt: START });
    expect(h.run(run.id).retried).toBeUndefined();
    expect(h.cut).toEqual([]);

    h.refuse(null);
    await h.advance(2 * SECOND);
    expect(h.started.map((turn) => turn.threadId)).toEqual(["thread-1"]);
    expect(h.started[0]!.prompt).not.toContain("OpenMausBot: this run's first start");
    h.complete("thread-1");
    expect(h.run(run.id)).toMatchObject({ status: "completed", attention: undefined });
    expect(h.run(run.id).retried).toBeUndefined();
    expect(h.tasks()).toBe(1);
  });

  it("stops waiting after an hour, and a refusal without a busy code fails at once", async () => {
    const h = harness();
    h.refuse(busy());
    const run = await h.start(h.routine().id);
    for (let waited = 0; waited < ROUTINE_BUSY_WAIT_MS; waited += ROUTINE_BUSY_RECHECK_MS) await h.advance(ROUTINE_BUSY_RECHECK_MS);
    expect(h.run(run.id)).toMatchObject({ status: "failed", error: `Did not start: still busy after 60 minutes (${BUSY})` });
    expect(h.failed).toHaveLength(1);

    const other = harness();
    other.refuse(Object.assign(new Error('provider instance "gone" is unavailable — pick another model in settings'), { status: 409 }));
    const refused = await other.start(other.routine().id);
    expect(other.run(refused.id)).toMatchObject({ status: "failed", error: 'provider instance "gone" is unavailable — pick another model in settings' });
  });
});

describe("an unattended run only its owner can fix", () => {
  it("fails a sign-in error at once, and tells the owner once per bot until one of its runs completes", async () => {
    const h = harness();
    const first = await h.start(h.routine("maus-1", "Inbox sweep").id);
    h.fail("thread-1", SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    expect(h.run(first.id)).toMatchObject({ status: "failed", error: `${SIGN_IN_ACTION} The AI said: “${SIGNED_OUT}”` });
    expect(h.run(first.id).retried).toBeUndefined();
    expect(h.failed.map(({ alert }) => alert)).toEqual([{ detail: SIGN_IN_ACTION }]);
    await h.advance(5 * MINUTE);
    expect(h.attempts).toHaveLength(1);

    const second = await h.start(h.routine("maus-1", "Calendar check").id);
    h.fail(second.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    const elsewhere = await h.start(h.routine("maus-2", "Other bot").id);
    h.fail(elsewhere.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    expect(h.failed.map(({ alert }) => alert)).toEqual([{ detail: SIGN_IN_ACTION }, null, { detail: SIGN_IN_ACTION }]);
    expect(JSON.parse(readFileSync(h.options.file!, "utf8")).ownerNotices).toMatchObject([
      { botId: "maus-1", cause: "signed_out" }, { botId: "maus-2", cause: "signed_out" },
    ]);

    // Across a restart it stays told; a completed run of that bot is what clears it.
    h.restart();
    const third = await h.start(h.manager.listRoutines().find((routine) => routine.name === "Inbox sweep")!.id);
    h.fail(third.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    expect(h.failed.at(-1)!.alert).toBeNull();
    const fixed = await h.start(h.manager.listRoutines().find((routine) => routine.name === "Calendar check")!.id);
    h.complete(fixed.threadId!);
    const fourth = await h.start(h.manager.listRoutines().find((routine) => routine.name === "Inbox sweep")!.id);
    h.fail(fourth.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    expect(h.failed.at(-1)!.alert).toEqual({ detail: SIGN_IN_ACTION });
  });

  it("tells the owner again about once a day, with the count, while runs keep failing on the same cause", async () => {
    const h = harness();
    const routine = h.routine();
    const signedOut = async () => {
      const run = await h.start(routine.id);
      h.fail(run.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
      return h.failed.at(-1)!.alert;
    };
    expect(await signedOut()).toEqual({ detail: SIGN_IN_ACTION });
    await h.advance(30 * MINUTE);
    expect(await signedOut()).toBeNull();
    h.restart();
    // Half an hour early on the next day, then on time the day after: a reminder on each day.
    await h.advance(23 * HOUR);
    expect(await signedOut()).toEqual({ detail: `This bot could not run 3 times since Aug 17. ${SIGN_IN_ACTION}`, reminder: true });
    expect(await signedOut()).toBeNull();
    await h.advance(24 * HOUR + 30 * MINUTE);
    expect(await signedOut()).toEqual({ detail: `This bot could not run 5 times since Aug 17. ${SIGN_IN_ACTION}`, reminder: true });
  });

  it("starts over once a run gets through, also one that then waits on teammates", async () => {
    const h = harness();
    const routine = h.routine();
    const signedOut = async () => {
      const run = await h.start(routine.id);
      h.fail(run.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
      return h.failed.at(-1)!.alert;
    };
    expect(await signedOut()).toEqual({ detail: SIGN_IN_ACTION });
    h.options.hasPendingDelegations = () => true;
    const waiting = await h.start(routine.id);
    h.complete(waiting.threadId!);
    expect(h.run(waiting.id).status).toBe("waiting");
    h.manager.cancelRun(waiting.id);
    expect(await signedOut()).toEqual({ detail: SIGN_IN_ACTION });
  });

  it("does not let a brief's own silent run use up the notice another routine would send", async () => {
    const h = harness();
    const brief = h.manager.create({ name: "Morning brief", prompt: "Write the brief", botId: "maus-1", deliver: "brief", schedule: { type: "daily", time: "09:00", weekdays: [3] } });
    const silent = await h.start(brief.id);
    h.fail(silent.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    expect(h.run(silent.id)).toMatchObject({ status: "failed", deliver: "brief" });
    const run = await h.start(h.routine().id);
    h.fail(run.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    expect(h.failed.map(({ alert }) => alert)).toEqual([null, { detail: SIGN_IN_ACTION }]);
  });

  it("tells the owner once more after an update from a notice saved without a count", async () => {
    const h = harness();
    const routine = h.routine();
    const saved = JSON.parse(readFileSync(h.options.file!, "utf8"));
    writeFileSync(h.options.file!, JSON.stringify({ ...saved, ownerNotices: [{ botId: "maus-1", cause: "signed_out", at: START - 9 * 24 * HOUR }] }));
    h.restart();
    const run = await h.start(routine.id);
    h.fail(run.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    expect(h.failed.at(-1)!.alert).toEqual({ detail: SIGN_IN_ACTION });
  });

  it("checks quota backups against the failing run's thread and only retries an eligible run once", async () => {
    const h = harness({ limitBackup: (_botId, scope, threadId) => scope === "model" && threadId === "thread-1" });
    const routine = h.routine();
    const run = await h.start(routine.id);
    const limited = (id: string) => h.fail(id, "Model limit reached", { stopReason: "quota", limit: "model" });
    limited(run.threadId!);
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "usage_limit" });
    await h.advance(20 * SECOND);
    expect(h.attempts).toEqual([run.threadId, run.threadId]);
    limited(run.threadId!);
    expect(h.run(run.id).status).toBe("failed");

    const next = await h.start(routine.id);
    limited(next.threadId!);
    expect(h.run(next.id).status).toBe("failed");
  });

  it("passes actual refusal scopes to both the selector and the next dispatch, isolated by run", async () => {
    const selections: unknown[] = [], starts: unknown[] = [];
    const h = harness({
      limitBackup: (_botId, scope, _thread, history) => {
        selections.push(history?.slice());
        return { ...attempt(selections.length === 1 ? "primary" : "a", selections.length === 1 ? "a" : "b"), scope };
      },
      startTurn: async (...args) => { starts.push(args[7]); },
    });
    const routine = h.routine(), run = await h.start(routine.id);
    h.fail(run.threadId!, "Limit reached", { stopReason: "quota", limit: "engine" });
    await h.advance(20 * SECOND);
    h.fail(run.threadId!, SIGNED_OUT, { stopReason: "auth_required" });
    await h.advance(20 * SECOND);
    const primary = { selection: model("primary"), scope: "engine" };
    expect(selections).toEqual([[], [primary]]);
    expect(starts).toEqual([undefined, [primary], [primary, { selection: model("a"), scope: "signed-out" }]]);
    h.complete(run.threadId!);
    await h.start(routine.id);
    expect(starts).toHaveLength(4);
    expect(starts.at(-1)).toBeUndefined();
  });

  it("persists backup refusal history (with provider facts and allowance models) across a restart while queued", async () => {
    const seenHistory: unknown[] = [], seenLimitModels: unknown[] = [], starts: unknown[] = [];
    const sonnet = { instanceId: "antigravity", model: "claude-sonnet-5-5" };
    const opus = { instanceId: "antigravity", model: "claude-opus-5-5" };
    const gemini = { instanceId: "antigravity", model: "gemini-4-argon" };
    const codex = { instanceId: "codex", model: "gpt-6" };
    const h = harness({
      limitBackup: (_botId, scope, _thread, history, limitModels) => {
        seenHistory.push(history?.slice());
        seenLimitModels.push(limitModels);
        if (seenHistory.length === 1) {
          return { failed: sonnet, target: gemini, scope, driverKind: "antigravityAgent", models: [...(limitModels ?? [])] };
        }
        return { failed: gemini, target: codex, scope, driverKind: "antigravityAgent" };
      },
      startTurn: async (...args) => { starts.push(args[7]); },
    });
    const run = await h.start(h.routine().id);
    h.fail(run.threadId!, "Claude & GPT limit reached", {
      stopReason: "quota", limit: "model", limitModels: [sonnet.model, opus.model],
    });
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "usage_limit" });
    // Restart while the backup retry is queued; the refusal history must survive and allow another backup hop.
    h.manager.close();
    h.restart();
    await h.advance(20 * SECOND);
    const firstRefusal = { selection: sonnet, scope: "model", driverKind: "antigravityAgent", models: [sonnet.model, opus.model] };
    expect(starts.at(-1)).toEqual([firstRefusal]);

    h.fail(run.threadId!, "Gemini limit reached", { stopReason: "quota", limit: "model" });
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "usage_limit", attentionCode: "routines.server.backupAi" });
    await h.advance(20 * SECOND);
    expect(seenHistory).toEqual([[], [firstRefusal]]);
    expect(seenLimitModels).toEqual([[sonnet.model, opus.model], undefined]);
    expect(starts.at(-1)).toEqual([firstRefusal, { selection: gemini, scope: "model", driverKind: "antigravityAgent" }]);

    // A sibling model in the persisted allowance group cannot be selected as a new target.
    const rejected = harness({
      limitBackup: (_botId, scope, _thread, history) =>
        history?.length ? { failed: gemini, target: opus, scope } : { failed: sonnet, target: gemini, scope, models: [sonnet.model, opus.model] },
    });
    const r2 = await rejected.start(rejected.routine().id);
    rejected.fail(r2.threadId!, "Claude & GPT limit reached", { stopReason: "quota", limit: "model", limitModels: [sonnet.model, opus.model] });
    await rejected.advance(20 * SECOND);
    rejected.fail(r2.threadId!, "Gemini limit reached", { stopReason: "quota", limit: "model" });
    expect(rejected.run(r2.id).status).toBe("failed");
  });

  it("steps past multiple exhausted backups and stops after partial output", async () => {
    const gemini = { instanceId: "antigravity", model: "gemini-4-argon" }, sonnet = { ...gemini, model: "claude-sonnet-5-5" }, claude = { ...sonnet, instanceId: "claude" };
    const targets = [{ failed: gemini, target: sonnet, scope: "model" as const }, { failed: sonnet, target: claude, scope: "model" as const }];
    const partialTargets = [...targets];
    const h = harness({ limitBackup: () => targets.shift() ?? null });
    const routine = h.routine();
    const run = await h.start(routine.id);
    h.fail(run.threadId!, "Gemini limit reached", { stopReason: "quota", limit: "model" });
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "usage_limit", attentionCode: "routines.server.backupAi" });
    await h.advance(20 * SECOND);
    expect(h.attempts).toEqual([run.threadId, run.threadId]);

    h.fail(run.threadId!, "Claude & GPT limit reached", { stopReason: "quota", limit: "model" });
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "usage_limit", attentionCode: "routines.server.backupAi" });
    await h.advance(20 * SECOND);
    expect(h.attempts).toEqual([run.threadId, run.threadId, run.threadId]);

    h.complete(run.threadId!);
    expect(h.run(run.id).status).toBe("completed");

    const partial = harness({ limitBackup: () => partialTargets.shift() ?? null });
    const partialRun = await partial.start(partial.routine().id);
    partial.fail(partialRun.threadId!, "Limit reached", { stopReason: "quota", limit: "model" });
    await partial.advance(20 * SECOND);
    partial.event(partialRun.threadId!, { type: "item.completed", itemType: "assistant_text", text: "Already started replying" });
    partial.fail(partialRun.threadId!, "Limit reached", { stopReason: "quota", limit: "model" });
    expect(partial.run(partialRun.id).status, "does not retry a second backup after partial output landed").toBe("failed");
  });

  it("keeps the backup chain when the first backup has to wait for a busy thread", async () => {
    const targets = [attempt("primary", "a"), attempt("a", "b")];
    const h = harness({ limitBackup: () => targets.shift() ?? null });
    const run = await h.start(h.routine().id);
    h.fail(run.threadId!, "Limit reached", { stopReason: "quota", limit: "model" });
    h.refuse(Object.assign(new Error(BUSY), { status: 409, code: "thread_busy" }));
    await h.advance(20 * SECOND);
    expect(h.run(run.id).attentionCode).toBe("routines.server.waitingToStart");
    h.refuse(null);
    await h.advance(ROUTINE_BUSY_RECHECK_MS);
    h.fail(run.threadId!, "Limit reached", { stopReason: "quota", limit: "model" });
    expect(h.run(run.id)).toMatchObject({ status: "queued", attentionCode: "routines.server.backupAi" });
    await h.advance(20 * SECOND);
    h.complete(run.threadId!);
    expect(h.run(run.id).status).toBe("completed");
    expect(h.started).toHaveLength(3);
  });

  it("can try a predicted backup when a different backup actually ran and refused", async () => {
    const targets = [attempt("primary", "a"), attempt("b", "a")];
    const h = harness({ limitBackup: () => targets.shift() ?? null });
    const run = await h.start(h.routine().id);
    h.fail(run.threadId!, "Primary limit reached", { stopReason: "quota", limit: "model" });
    await h.advance(20 * SECOND);
    h.fail(run.threadId!, "Backup B limit reached", { stopReason: "quota", limit: "model" });
    expect(h.run(run.id).status).toBe("queued");
    await h.advance(20 * SECOND);
    h.complete(run.threadId!);
    expect(h.run(run.id).status).toBe("completed");
  });

  it.each([
    { failed: "a", target: "primary" },
    { failed: "a", target: "a" },
    { failed: "primary", target: "b" },
  ])("stops a backup loop after $failed fails with $target proposed next", async (next) => {
    const targets = [attempt("primary", "a"), attempt(next.failed, next.target)];
    const h = harness({ limitBackup: () => targets.shift() ?? null });
    const run = await h.start(h.routine().id);
    h.fail(run.threadId!, "Limit reached", { stopReason: "quota", limit: "model" });
    expect(h.run(run.id).status).toBe("queued");
    await h.advance(20 * SECOND);
    h.fail(run.threadId!, "Limit reached", { stopReason: "quota", limit: "model" });
    expect(h.run(run.id).status).toBe("failed");
  });

  it("stops after four backup retries even when every new target is distinct", async () => {
    let index = 0;
    const h = harness({ limitBackup: () => attempt(String(index), String(++index)) });
    const run = await h.start(h.routine().id);
    for (let retry = 0; retry < 4; retry++) {
      h.fail(run.threadId!, "Limit reached", { stopReason: "quota", limit: "model" });
      expect(h.run(run.id).status).toBe("queued");
      await h.advance(20 * SECOND);
    }
    h.fail(run.threadId!, "Limit reached", { stopReason: "quota", limit: "model" });
    expect(h.run(run.id).status).toBe("failed");
    expect(h.started).toHaveLength(5);
  });

  it("starts a signed-out run once more on the backup the person chose, and fails it as before when there is none", async () => {
    const scopes: unknown[] = [];
    const h = harness({ limitBackup: (botId, scope) => { scopes.push(scope); return botId === "maus-1"; } });
    const run = await h.start(h.routine("maus-1").id);
    h.fail(run.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    expect(scopes).toEqual(["signed-out"]);
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "failed", attention: "Starting again on the backup AI: this bot's AI is signed out" });
    expect(h.failed).toEqual([]);
    await h.advance(20 * SECOND);
    expect(h.attempts).toEqual([run.threadId, run.threadId]);

    const other = await h.start(h.routine("maus-2").id);
    h.fail(other.threadId!, SIGNED_OUT, { setup: true, stopReason: "auth_required" });
    expect(h.run(other.id)).toMatchObject({ status: "failed", error: `${SIGN_IN_ACTION} The AI said: “${SIGNED_OUT}”` });
  });

  it("fails an out-of-credit refusal at once with what to do, and the trial credit says to sign in", async () => {
    const h = harness();
    const credits = "Your xAI account is out of credits (xAI says: \"Your team has run out of credits\"). Add credits with xAI, then run it again.";
    const run = await h.start(h.routine("maus-1").id);
    h.fail("thread-1", credits, { stopReason: "rpc_error" });
    expect(h.run(run.id)).toMatchObject({ status: "failed", error: credits });
    expect(h.failed[0]!.alert).toEqual({ detail: "This bot's AI account is out of credit. Add credit with the provider, or choose another AI for this bot." });

    const trial = await h.start(h.routine("maus-2").id);
    h.fail(trial.threadId!, TRIAL_CREDIT_REFUSED.used_up, { setup: true, trialCredit: "used_up" });
    expect(h.run(trial.id)).toMatchObject({ status: "failed", error: TRIAL_CREDIT_REFUSED.used_up });
    expect(h.failed[1]!.alert).toEqual({ detail: "The trial Claude credit can't run this. Sign in with your own Claude or ChatGPT account, or add an API key." });
  });

  it("a plan's empty credit is told once with its renewal date and never spaces the routine out", async () => {
    const h = harness();
    const usedUp = "Your $20 of Claude credit for this month is used up. It renews on 21 Jan. To keep your bots working until then, connect your own Claude or ChatGPT account, or an API key, on your Cloud.";
    const routine = h.routine("maus-1");
    for (let run = 0; run < 4; run += 1) {
      const started = await h.start(routine.id);
      h.fail(started.threadId!, usedUp, { setup: true, trialCredit: "used_up" });
      expect(h.run(started.id)).toMatchObject({ status: "failed", error: usedUp, ownerCause: "credits" });
    }
    expect(h.failed.map(({ alert }) => alert)).toEqual([{ detail: usedUp }, null, null, null]);
    expect(runSpacing(h.manager.listRoutines().find(({ id }) => id === routine.id)!, h.manager.listRuns())).toBeNull();
  });

  it("waits out a usage limit that resets within twelve hours, once, and says so once", async () => {
    const h = harness();
    const resetsAt = START + 2 * 3_600_000;
    const limit = "Your Claude 5-hour limit is used up. It resets soon. This is Claude's limit, not your MausBot plan. For now, switch this bot to another AI or Claude account.";
    const run = await h.start(h.routine().id);
    h.fail("thread-1", limit, { stopReason: "quota", limitResetsAt: resetsAt });
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "usage_limit", retryAt: resetsAt + MINUTE, threadId: "thread-1",
      attention: expect.stringMatching(/^Waiting for the AI's usage limit to reset; this run starts again at /),
      attentionCode: "routines.server.limitWait", attentionParams: expect.objectContaining({ resetsAt: resetsAt + MINUTE }) });
    expect(h.failed).toEqual([]);
    expect(h.deferred).toEqual([expect.objectContaining({ alert: { detail: expect.stringMatching(/^This bot's AI reached its usage limit\. This run starts again at .+\.$/) } })]);
    expect(h.manager.wakeHold()).toEqual({ hold: false });
    expect(h.manager.wakeHold(3 * 3_600_000)).toEqual({ hold: true, reason: "due", at: resetsAt + MINUTE });

    await h.advance(2 * 3_600_000);
    expect(h.started).toHaveLength(1);
    await h.advance(MINUTE + SECOND);
    expect(h.started.map((turn) => turn.threadId)).toEqual(["thread-1", "thread-1"]);
    expect(h.started[1]!.prompt).toContain(retryNote("usage_limit"));
    h.fail("thread-1", limit, { stopReason: "quota", limitResetsAt: START + 5 * 3_600_000 });
    expect(h.run(run.id)).toMatchObject({ status: "failed", error: limit });
    expect(h.failed[0]!.alert).toBeNull();
    expect(h.deferred).toHaveLength(1);
  });

  it("lets a recurring routine's next scheduled run do the work a usage limit stopped, when it comes within one interval of the reset", async () => {
    const h = harness();
    const limit = "Your Claude 5-hour limit is used up. It resets soon. This is Claude's limit, not your MausBot plan. For now, switch this bot to another AI or Claude account.";
    const hourly = h.manager.create({ name: "Price check", prompt: "Check the price", botId: "maus-1", schedule: { type: "interval", everyMinutes: 60, anchorAt: START } });
    const daily = h.manager.create({ name: "Brief", prompt: "Write the brief", botId: "maus-2", schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    await h.advance(60 * MINUTE);
    const scheduled = [hourly, daily].map((routine) => h.runs().find((run) => run.routineId === routine.id)!);
    for (const run of scheduled) {
      expect(run).toMatchObject({ status: "running", triggerSource: "schedule" });
      h.fail(run.threadId!, limit, { stopReason: "quota", limitResetsAt: START + 3 * 3_600_000 });
      expect(h.run(run.id)).toMatchObject({ status: "failed", error: limit });
    }
    const action = "This bot's AI reached its usage limit. Its routines work again once it resets, or choose another AI for this bot now.";
    expect(h.failed.map(({ run, alert }) => [run.id, alert])).toEqual(scheduled.map((run) => [run.id, { detail: action }]));
    expect(h.deferred).toEqual([]);
  });

  it("still starts a run again at the reset when its routine's next run is further off, or it was started by hand, or runs once", async () => {
    const h = harness();
    const limit = "Your Claude 5-hour limit is used up.";
    const resetsAt = START + 3 * 3_600_000;
    const mondays = h.manager.create({ name: "Weekly plan", prompt: "Plan the week", botId: "maus-1", schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    const once = h.manager.create({ name: "Reminder", prompt: "Remind me", botId: "maus-2", schedule: { type: "once", at: START + 30 * MINUTE } });
    await h.advance(30 * MINUTE);
    const oneTime = h.runs().find((run) => run.routineId === once.id)!;
    h.fail(oneTime.threadId!, limit, { stopReason: "quota", limitResetsAt: resetsAt });
    expect(h.run(oneTime.id)).toMatchObject({ status: "queued", retried: "usage_limit", retryAt: resetsAt + MINUTE });
    await h.advance(30 * MINUTE);
    const weekly = h.runs().find((run) => run.routineId === mondays.id)!;
    expect(weekly).toMatchObject({ status: "running", triggerSource: "schedule" });
    h.fail(weekly.threadId!, limit, { stopReason: "quota", limitResetsAt: resetsAt });
    expect(h.run(weekly.id)).toMatchObject({ status: "queued", retried: "usage_limit", retryAt: resetsAt + MINUTE });
    const hourly = h.manager.create({ name: "Price check", prompt: "Check the price", botId: "maus-3", schedule: { type: "interval", everyMinutes: 60, anchorAt: START } });
    const manual = await h.start(hourly.id);
    h.fail(manual.threadId!, limit, { stopReason: "quota", limitResetsAt: resetsAt });
    expect(h.run(manual.id)).toMatchObject({ status: "queued", retried: "usage_limit", retryAt: resetsAt + MINUTE });
    expect(h.failed).toEqual([]);
  });

  it("measures a cron routine's interval to the occurrence after its next one, and gives none for a run not its schedule started", () => {
    const routine = (schedule: Routine["schedule"], nextRunAt: number) => ({ id: "routine-1", enabled: true, schedule, nextRunAt }) as Routine;
    const weekdays = { type: "cron" as const, expression: "0 9 * * 1-5", timeZone: "UTC" };
    const thursday = Date.UTC(2026, 7, 20, 9), friday = Date.UTC(2026, 7, 21, 9);
    const scheduled = { routineId: "routine-1", triggerSource: "schedule" } as RoutineRun;
    expect(nextScheduledRun(scheduled, [routine(weekdays, thursday)])).toEqual({ at: thursday, interval: 24 * 60 * MINUTE });
    expect(nextScheduledRun(scheduled, [routine(weekdays, friday)])).toEqual({ at: friday, interval: 3 * 24 * 60 * MINUTE });
    expect(nextScheduledRun({ ...scheduled, triggerSource: "manual" }, [routine(weekdays, thursday)])).toBeUndefined();
    expect(nextScheduledRun({ ...scheduled, triggerSource: "startup" }, [routine(weekdays, thursday)])).toBeUndefined();
    expect(nextScheduledRun(scheduled, [routine({ type: "once", at: thursday }, thursday)])).toBeUndefined();
  });

  it("fails a usage limit with no reset time, or one too far off, and tells the owner", async () => {
    const h = harness();
    const run = await h.start(h.routine("maus-1").id);
    h.fail("thread-1", "You've hit your weekly limit · resets Oct 12 at 2:30pm (Asia/Calcutta)", { stopReason: "quota" });
    expect(h.run(run.id).status).toBe("failed");
    const far = await h.start(h.routine("maus-2").id);
    h.fail(far.threadId!, "Your Claude weekly limit is used up.", { stopReason: "quota", limitResetsAt: START + 13 * 3_600_000 });
    expect(h.run(far.id).status).toBe("failed");
    const action = "This bot's AI reached its usage limit. Its routines work again once it resets, or choose another AI for this bot now.";
    expect(h.failed.map(({ alert }) => alert)).toEqual([{ detail: action }, { detail: action }]);
    expect(h.deferred).toEqual([]);
  });
});

describe("a room's unattended run", () => {
  const CREDITS = "Your $20 of Claude credit for this month is used up. It renews on 21 Jan.";
  const LEAD = "maus-1", MEMBER = "maus-2";
  const LEAD_SIGN_IN = "Lee's AI is signed out. Sign in again in Settings → AI.", MEMBER_SIGN_IN = "Bea's AI is signed out. Sign in again in Settings → AI.";

  /** One routine in the shape of each room target; `solo` is a goal in the bot's own chat. */
  function roomHarness(kind: "message" | "goal" | "solo", backups: string[] = []) {
    let tasks = 0;
    const thread = () => ({ threadId: `room-thread-${++tasks}` });
    const h = harness({ goalState: () => "ready", createGoalTask: thread, createTask: thread, startGoal: async () => {},
      roomBots: { name: (id) => id === MEMBER ? "Bea" : "Lee", backupReady: (id) => backups.includes(id) } });
    const routine = h.manager.create({ name: "Standup", prompt: "Share the plan", botId: LEAD, target: kind === "message" ? "room-message" : "room-goal",
      ...(kind === "solo" ? {} : { groupId: "room-1" }), schedule: { type: "daily", time: "09:00", weekdays: [3] } });
    const send = (threadId: string, speaker: string, body: EventBody) =>
      h.manager.handleRuntimeEvent({ eventId: `event-${Math.random()}`, provider: "fake", threadId, createdAt: new Date(0).toISOString(), ...body } as RuntimeEvent, kind === "solo" ? undefined : speaker);
    return {
      h, routine,
      answer: (run: RoutineRun, speaker = LEAD) => send(run.threadId!, speaker, { type: "turn.completed", ok: true }),
      refuse: (run: RoutineRun, message: string, speaker = LEAD, flags: Partial<Extract<RuntimeEvent, { type: "runtime.error" }>> = {}) => {
        send(run.threadId!, speaker, { type: "runtime.error", message, ...flags });
        send(run.threadId!, speaker, { type: "turn.completed", ok: false, stopReason: "error" });
      },
      end: (run: RoutineRun, ok: boolean) => {
        if (kind === "message") h.manager.finishRoomMessageRun(run.id);
        else h.manager.finishGoalRun(run.id, ok ? "completed" : "failed", ok ? "Done." : "Maus could not complete the coordination step.");
        return h.run(run.id);
      },
      spaced: () => runSpacing(h.manager.listRoutines()[0]!, h.manager.listRuns()),
    };
  }

  it.each(["message", "goal", "solo"] as const)("a %s that only the owner can let through is told once and never spaced out, until a run gets through", async (kind) => {
    const { h, routine, answer, refuse, end, spaced } = roomHarness(kind);
    const refused = async (message: string, flags?: Parameters<typeof refuse>[3]) => {
      const run = await h.start(routine.id);
      refuse(run, message, LEAD, flags);
      await h.advance(MINUTE);
      return end(run, false);
    };
    for (let slot = 0; slot < 5; slot++) {
      expect(await refused(SIGNED_OUT, { setup: true })).toMatchObject({ status: "failed", ownerCause: "signed_out", error: `${SIGN_IN_ACTION} The AI said: “${SIGNED_OUT}”` });
    }
    expect(spaced()).toBeNull();
    expect(await refused(CREDITS, { setup: true, trialCredit: "used_up" })).toMatchObject({ ownerCause: "credits", error: CREDITS });
    expect(h.failed.flatMap(({ alert }) => alert ? [alert] : [])).toEqual([{ detail: LEAD_SIGN_IN }, { detail: `Lee: ${CREDITS}` }]);
    expect(h.runs().every((run) => run.retried === undefined)).toBe(true);

    const through = await h.start(routine.id);
    answer(through);
    expect(end(through, true)).toMatchObject({ status: "completed" });
    await h.advance(MINUTE);
    await refused(SIGNED_OUT);
    expect(h.failed.at(-1)!.alert).toEqual({ detail: LEAD_SIGN_IN });
  });

  it.each(["message", "goal", "solo"] as const)("a %s that fails for any other reason is spaced out as before", async (kind) => {
    const { h, routine, refuse, end, spaced } = roomHarness(kind);
    for (let slot = 0; slot < 3; slot++) {
      const run = await h.start(routine.id);
      refuse(run, CRASH);
      await h.advance(MINUTE);
      expect(end(run, false).ownerCause).toBeUndefined();
    }
    expect(spaced()).toMatchObject({ streak: 3 });
    expect(h.failed.at(-1)!.alert?.detail).toContain("3 runs in a row failed");
  });

  it("names the bot that was refused, not the room's lead, and each bot's own routines still tell their owner", async () => {
    const { h, routine, answer, refuse, end } = roomHarness("message");
    const run = await h.start(routine.id);
    answer(run);
    refuse(run, SIGNED_OUT, MEMBER);
    expect(end(run, false)).toMatchObject({ status: "failed", ownerCause: "signed_out", error: `${MEMBER_SIGN_IN} The AI said: “${SIGNED_OUT}”` });
    expect(h.failed.at(-1)!.alert).toEqual({ detail: MEMBER_SIGN_IN });
    h.restart();
    for (const id of [LEAD, MEMBER]) {
      const own = await h.start(h.routine(id).id);
      h.fail(own.threadId!, SIGNED_OUT);
      expect(h.failed.at(-1)!.alert).toEqual({ detail: SIGN_IN_ACTION });
    }
    const again = await h.start(routine.id);
    refuse(again, SIGNED_OUT, MEMBER);
    end(again, false);
    expect(h.failed.at(-1)!.alert).toBeNull();
  });

  it.each([[SIGNED_OUT, CRASH], [CRASH, SIGNED_OUT]])("is spaced out when one bot failed on what the owner cannot fix (%s, then %s)", async (first, second) => {
    const { h, routine, refuse, end } = roomHarness("message");
    const run = await h.start(routine.id);
    refuse(run, first, LEAD);
    refuse(run, second, MEMBER);
    const failed = end(run, false);
    expect(failed.error).toBe(CRASH);
    expect(failed.ownerCause).toBeUndefined();
  });

  it("spaces out a goal whose teammate was refused after the lead's turn was paid for", async () => {
    const { h, routine, answer, refuse, end } = roomHarness("goal");
    const run = await h.start(routine.id);
    answer(run);
    refuse(run, SIGNED_OUT, MEMBER);
    expect(h.manager.roomFailures.awaitsOwner(run)).toBe(false);
    const failed = end(run, false);
    expect(failed).toMatchObject({ status: "failed", error: "Maus could not complete the coordination step." });
    expect(failed.ownerCause).toBeUndefined();
  });

  it("does not wait on the owner while the refused bot's own backup takes its next turn", async () => {
    const goal = roomHarness("goal", [LEAD]);
    const first = await goal.h.start(goal.routine.id);
    goal.refuse(first, SIGNED_OUT);
    expect(goal.h.manager.roomFailures.awaitsOwner(first)).toBe(false);
    goal.answer(first);
    expect(goal.end(first, true)).toMatchObject({ status: "completed" });

    const room = roomHarness("message", [LEAD]);
    const run = await room.h.start(room.routine.id);
    room.refuse(run, SIGNED_OUT);
    const failed = room.end(run, false);
    expect(failed.error).toBe(SIGNED_OUT);
    expect(failed.ownerCause).toBeUndefined();

    const both = await room.h.start(room.routine.id);
    room.refuse(both, SIGNED_OUT, LEAD);
    room.refuse(both, SIGNED_OUT, MEMBER);
    expect(room.end(both, false)).toMatchObject({ ownerCause: "signed_out" });
    expect(room.h.failed.at(-1)!.alert).toEqual({ detail: MEMBER_SIGN_IN });
  });

  it("records why the next turn of a goal in the bot's own chat was refused at its start, but not after a turn was paid for", async () => {
    const { h, routine, answer } = roomHarness("solo");
    const refusedAtStart = (run: RoutineRun) => h.manager.failThread(run.threadId!, "Claude is signed out.", { cause: "refused", ...heldFacts({ scope: "signed-out" }) });
    const run = await h.start(routine.id);
    refusedAtStart(run);
    expect(h.run(run.id)).toMatchObject({ status: "failed", ownerCause: "signed_out" });
    expect(h.manager.roomFailures.awaitsOwner(h.run(run.id))).toBe(true);
    const spent = await h.start(routine.id);
    answer(spent);
    refusedAtStart(spent);
    expect(h.run(spent.id).ownerCause).toBeUndefined();
  });
});

describe("a run that OpenMausBot's shutdown cuts off", () => {
  it("stays running through the shutdown, and the next start picks it up once in its own thread", async () => {
    const h = harness();
    const run = await h.start(h.routine().id);
    h.manager.close();
    h.event("thread-1", { type: "turn.completed", ok: true, stopReason: "cancelled" });
    h.fail("thread-1", "The engine stopped without saying why (stop reason: interrupted).", { stopReason: "interrupted" });
    h.manager.failThread("thread-1", STALL, { cause: "stalled" });
    expect(h.run(run.id).status).toBe("running");
    expect(JSON.parse(readFileSync(h.options.file!, "utf8")).runs[0].status).toBe("running");
    expect(h.failed).toEqual([]);

    h.restart();
    expect(h.run(run.id)).toMatchObject({ status: "queued", retried: "restarted", threadId: "thread-1", attention: "Starting again shortly after OpenMausBot restarted while it ran" });
    expect(h.cut.map((cut) => cut.id)).toEqual([run.id]);
    h.restart();
    expect(h.cut).toHaveLength(1);
    await h.advance(16 * SECOND);
    expect(h.started.map((turn) => turn.threadId)).toEqual(["thread-1", "thread-1"]);
    expect(h.started[1]!.prompt).toContain(retryNote("restarted"));
    expect(h.runs()).toHaveLength(1);
  });
});

describe("weekRuns", () => {
  it("counts the runs that finished in the last seven days, and how many completed", () => {
    const run = (status: RoutineRun["status"], finishedAt: number, routineId = "r1") =>
      ({ id: `${status}-${finishedAt}`, routineId, status, finishedAt, createdAt: finishedAt }) as RoutineRun;
    const day = 24 * 3_600_000;
    const runs = [run("completed", START), run("failed", START - day), run("missed", START - 2 * day), run("completed", START - 8 * day),
      run("cancelled", START), run("queued", START), run("completed", START, "r2")];
    expect(weekRuns(runs, "r1", START)).toEqual({ ok: 1, total: 3 });
    expect(weekRuns(runs, "r3", START)).toBeUndefined();
  });

  it("rides on each routine the list shows", async () => {
    const h = harness();
    const routine = h.routine();
    const run = await h.start(routine.id);
    h.complete(run.threadId!);
    expect(h.manager.listRoutines()[0]).toMatchObject({ id: routine.id, weekRuns: { ok: 1, total: 1 } });
    expect(JSON.parse(readFileSync(h.options.file!, "utf8")).routines[0]).not.toHaveProperty("weekRuns");
  });
});

describe("a coded engine error on a run", () => {
  it("keeps its code while the stored line is whole, and drops it when the 500-character cut leaves params that cannot rebuild it", async () => {
    for (const [said, coded] of [["Weekly limit reached.", true], ["x".repeat(500), false]] as const) {
      const h = harness();
      const limit = claudeLimitError(null, said, 0, "UTC");
      const run = await h.start(h.routine().id);
      h.fail("thread-1", limit.message, { text: limit.text });
      const stored = h.run(run.id);
      expect(stored.error).toBe(limit.message.slice(0, 500));
      expect(stored.errorCode).toBe(coded ? "chat.notice.claudeLimitSaid" : undefined);
      if (coded) expect(stored.errorParams).toEqual(limit.text!.params);
      else expect(stored.errorParams).toBeUndefined();
    }
  });
});
