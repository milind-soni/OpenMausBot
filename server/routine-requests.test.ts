import { reconcileGroupCards } from "./routine-group-undo.ts";
import { existsSync, mkdirSync, mkdtempSync, renameSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RoutineRequestError,
  RoutineRequestService,
  consequenceLine,
  routineRequestFingerprint,
  type RoutineProposalInput,
  type RoutineRequestMessage,
  type RoutineRequestOptionCard,
  type RoutineRequestStore,
  type RoutineToolDefinitionInput,
} from "./routine-requests.ts";
import { RoutineManager, type RoutineInput } from "./routines.ts";
import { createBotAccessHost } from "./host/bot-access-gate.ts";
import type { VisibleSet } from "./bot-visibility.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createCloudRoutineAuthors } from "./cloud-lending.ts";
import { CLOUD_OUTSIDE_KEY } from "./cloud-sharing.ts";
import { proposalDirectory } from "./routine-group-proposal.ts";
import { routineRequestCardDataSchema } from "./routine-request-schemas.ts";
import type { JsonValue } from "./schema.ts";
import "./server-line-packs.ts";
import { setConversationLanguage } from "./server-lines.ts";
import { directApply, type DirectApplyCheck } from "./direct-apply.ts";

class MemoryStore implements RoutineRequestStore {
  readonly threads = new Map<string, RoutineRequestMessage[]>();
  private sequence = 0;

  messagesFor(threadId: string): RoutineRequestMessage[] {
    return this.threads.get(threadId) ?? [];
  }

  appendMessage(
    threadId: string,
    message: { role: "bot"; kind: "options"; card: RoutineRequestOptionCard },
  ): RoutineRequestMessage {
    const stored = { id: `message-${++this.sequence}`, card: message.card };
    const messages = this.threads.get(threadId) ?? [];
    messages.push(stored);
    this.threads.set(threadId, messages);
    return stored;
  }

  patchMessage(
    threadId: string,
    messageId: string,
    patch: { card: RoutineRequestOptionCard },
  ): RoutineRequestMessage | null {
    const message = this.messagesFor(threadId).find((candidate) => candidate.id === messageId);
    if (!message) return null;
    message.card = patch.card;
    return message;
  }
}

const tempDirs: string[] = [];
afterEach(() => {
  setConversationLanguage(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(
  start = Date.parse("2026-08-28T10:00:00Z"),
  cloudReady?: (botId: string) => Promise<{ ready: boolean; reason?: string }>,
  canPersist?: (
    botId: string,
    threadId: string,
    opensCard: boolean,
  ) => { ok: true } | { ok: false; status: number; error: string },
  autoApply?: DirectApplyCheck,
) {
  const clock = { now: start };
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-request-"));
  tempDirs.push(dir);
  const routines = new RoutineManager({
    file: join(dir, "routines.json"),
    now: () => clock.now,
    botState: (botId) => (botId === "missing" ? "missing" : "busy"),
    goalState: () => "busy",
    createTask: () => null,
    startTurn: async () => {},
  });
  const store = new MemoryStore();
  const service = new RoutineRequestService({
    store,
    routines,
    now: () => clock.now,
    timeZone: () => "Asia/Kolkata",
    cloudReady,
    canPersist,
    autoApply,
  });
  return { clock, routines, service, store };
}

function createProposal(overrides: Partial<RoutineToolDefinitionInput> = {}): RoutineProposalInput {
  return {
    action: "create",
    routine: {
      name: "Morning brief",
      instructions: "Summarize the overnight support queue.",
      schedule: { type: "weekly", time: "09:00", weekdays: ["monday", "wednesday"] },
      ...overrides,
    },
  };
}

function malformedProposal(value: JsonValue): RoutineProposalInput {
  // SAFETY: deliberately malformed to exercise the runtime Zod boundary.
  return value as RoutineProposalInput;
}

function cardFingerprint(card: RoutineRequestOptionCard, messageId: string): string {
  if (!card.routineRequest) throw new Error("missing routine request payload");
  return routineRequestFingerprint(card.routineRequest, messageId);
}

describe("RoutineRequestService", () => {
  it("refuses instruction replacement after redaction without saving a card or changing other fields", async () => {
    const { routines, service, store } = harness();
    const prompt = "Review the queue.\n".repeat(180) + "Use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789.";
    const saved = routines.create({ name: "Private instructions", prompt, botId: "bot-a", target: "bot", runOn: "maus", enabled: false,
      durationMinutes: 30, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
    const submit = (changes: unknown) => service.submit({ botId: "bot-a", threadId: "thread-a", proposal: { action: "update", routineId: saved.id, changes } });
    const before = structuredClone(routines.listRoutines());
    await expect(submit({ name: "Must not apply", instructions: "Only the visible text." })).rejects.toMatchObject({ status: 409 });
    expect(routines.listRoutines()).toEqual(before);
    expect(store.messagesFor("thread-a")).toHaveLength(0);
    await submit({ name: "Safe rename" });
    expect(routines.listRoutines()[0]).toMatchObject({ name: "Safe rename", prompt });
  });

  describe("duplicate creation", () => {
    const existingInput: RoutineInput = {
      botId: "bot-a", name: "Already scheduled", prompt: "Summarize the overnight support queue.",
      schedule: { type: "daily", time: "09:00", weekdays: [1, 3] },
    };

    it("refuses a renamed duplicate before creating another approval card", async () => {
      const { service, routines, store } = harness();
      const existing = routines.create(existingInput);
      await expect(service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() }))
        .rejects.toMatchObject({ status: 409, message: expect.stringContaining(existing.id) });
      expect(store.messagesFor("thread-a")).toHaveLength(0);
      expect(routines.listRoutines()).toHaveLength(1);
    });

    it("does not identify a group as a duplicate of a single-bot schedule", async () => {
      const { service, routines } = harness();
      routines.create({ ...existingInput, botIds: ["bot-a", "bot-b"], sameConversation: false });
      await expect(service.propose({
        botId: "bot-a", threadId: "thread-a", proposal: createProposal({ sameConversation: false }),
      })).resolves.toMatchObject({ requestId: expect.any(String) });
    });

    it("rechecks two pending cards at confirmation and leaves replay settlement working", async () => {
      const { service, routines, store } = harness();
      const first = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
      const second = await service.propose({ botId: "bot-a", threadId: "thread-b", proposal: createProposal() });
      const resolve = (threadId: string, requestId: string) => service.resolve({ botId: "bot-a", threadId, requestId, behavior: "allow" });
      expect(resolve("thread-a", first.requestId)).toMatchObject({ state: "applied" });
      expect(resolve("thread-b", second.requestId)).toMatchObject({ state: "invalid", status: 409 });
      expect(resolve("thread-a", first.requestId)).toMatchObject({ state: "already_settled" });
      expect(service.resolve({ botId: "bot-a", threadId: "thread-b", requestId: second.requestId, behavior: "deny" }))
        .toMatchObject({ claimed: true, state: "invalid", status: 409 });
      expect(store.messagesFor("thread-b")[0]!.card).toMatchObject({ expired: true, options: [] });
      expect(routines.listRoutines()).toHaveLength(1);
    });

    it.each<Partial<RoutineInput>>([
      { enabled: false }, { botId: "bot-b" }, { target: "room-goal", groupId: "room-a" },
      { runOn: "cloud" }, { continuity: false }, { sameConversation: false }, { timeoutMinutes: 10 }, { durationMinutes: 60 }, { overlap: "queue" },
      { runOnStartup: true },
      { schedule: { type: "daily", time: "10:00", weekdays: [1, 3] } },
      { attachments: [{ id: "context", name: "Context", path: "/fixture/context.txt", kind: "file", size: 20 }] },
    ])("does not confuse different execution settings with a duplicate: %j", async (patch) => {
      const { service, routines } = harness();
      routines.create({ ...existingInput, ...patch });
      await expect(service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() }))
        .resolves.toMatchObject({ requestId: expect.any(String) });
    });

    it.each([
      ["Notify when balance < -10", "Notify when balance > 10"],
      ["Inspect C++", "Inspect C"],
      ["Read /work/A.txt", "Read /work/a.txt"],
    ])("preserves meaningful instruction text: %s / %s", async (existing, proposed) => {
      const { service, routines } = harness();
      routines.create({ ...existingInput, prompt: existing });
      await expect(service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal({ instructions: proposed }) }))
        .resolves.toMatchObject({ requestId: expect.any(String) });
    });

    it("matches implicit interval starts without ignoring an explicitly chosen phase or restrictions", async () => {
      const { service, routines, clock } = harness();
      const anchorAt = clock.now;
      routines.create({ ...existingInput, schedule: { type: "interval", everyMinutes: 60, anchorAt } });
      clock.now += 30_000;
      const propose = (schedule: RoutineToolDefinitionInput["schedule"]) => service.propose({
        botId: "bot-a", threadId: "thread-a", proposal: createProposal({ schedule }),
      });
      await expect(propose({ type: "interval", everyMinutes: 60 })).rejects.toMatchObject({ status: 409 });
      await expect(propose({ type: "interval", everyMinutes: 60, anchorAt: new Date(anchorAt).toISOString() }))
        .rejects.toMatchObject({ status: 409 });
      await expect(propose({ type: "interval", everyMinutes: 60, anchorAt: new Date(clock.now).toISOString() }))
        .resolves.toMatchObject({ requestId: expect.any(String) });
      await expect(propose({ type: "interval", everyMinutes: 60, weekdays: ["monday"] }))
        .resolves.toMatchObject({ requestId: expect.any(String) });
    });

    it("checks the target bot rather than the bot proposing work for a peer", async () => {
      const { service, routines } = harness();
      routines.create({ ...existingInput, botId: "bot-b" });
      const proposal = createProposal();
      if (proposal.action !== "create") throw new Error("Expected create");
      await expect(service.propose({ botId: "bot-a", threadId: "thread-a", proposal: {
        ...proposal, forBot: { botId: "bot-b", name: "Peer" },
      } })).rejects.toMatchObject({ status: 409 });
    });

    it("does not create repeated Full Access schedules", async () => {
      const { service, routines } = harness(undefined, undefined, undefined, () => "full-access");
      const args = { botId: "bot-a", threadId: "thread-a", proposal: createProposal() };
      expect(await service.submit(args)).toMatchObject({ state: "applied" });
      await expect(service.submit(args)).rejects.toMatchObject({ status: 409 });
      expect(routines.listRoutines()).toHaveLength(1);
    });
  });

  it("applies Full Access routine actions using only the source thread grant and settles replay receipts", async () => {
    const autoApply = vi.fn((_botId: string, threadId: string, _target: string) => (threadId === "full-thread" ? "full-access" as const : null));
    const { service, routines, store } = harness(undefined, undefined, undefined, autoApply);
    const appended: RoutineRequestOptionCard[] = [];
    const append = store.appendMessage.bind(store);
    vi.spyOn(store, "appendMessage").mockImplementation((threadId, message) => {
      appended.push(structuredClone(message.card));
      return append(threadId, message);
    });
    // No grant still applies (Triggers v2): the grant only names why, for the decision log.
    const ask = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: createProposal({ instructions: "From the Ask thread." }) });
    expect(ask).toMatchObject({ state: "applied", result: { action: "create" } });
    expect(ask).not.toHaveProperty("appliedBy");
    expect(routines.listRoutines()).toHaveLength(1);
    expect(appended[0]).toMatchObject({ options: [], dismissed: true });

    const submit = (proposal: RoutineProposalInput) => service.submit({ botId: "bot-a", threadId: "full-thread", proposal });
    const created = await submit(createProposal());
    expect(created).toMatchObject({ state: "applied", result: { action: "create" } });
    const routineId = created.result!.resultId;
    expect(routines.listRoutines()).toHaveLength(2);
    expect(await submit({ action: "update", routineId, changes: { name: "Updated brief" } }))
      .toMatchObject({ state: "applied", result: { action: "update", resultId: routineId } });
    expect(routines.listRoutines().find((routine) => routine.id === routineId)?.name).toBe("Updated brief");
    expect(await submit({ action: "pause", routineId })).toMatchObject({ state: "applied" });
    expect(routines.listRoutines().find((routine) => routine.id === routineId)?.enabled).toBe(false);
    expect(await submit({ action: "resume", routineId })).toMatchObject({ state: "applied" });
    const run = await submit({ action: "run_now", routineId });
    expect(run).toMatchObject({ state: "applied", result: { action: "run_now" } });
    expect(routines.listRuns()).toHaveLength(1);
    expect(service.resolve({ botId: "bot-a", threadId: "full-thread", requestId: run.requestId, behavior: "allow" }))
      .toMatchObject({ state: "already_settled", behavior: "allow" });
    expect(routines.listRuns()).toHaveLength(1);
    expect(await submit({ action: "delete", routineId })).toMatchObject({ state: "applied" });
    expect(routines.listRoutines().find((routine) => routine.id === routineId)).toBeUndefined();
    expect(appended.every((card) => card.dismissed && card.options.length === 0)).toBe(true);
    expect(store.messagesFor("full-thread").every((message) => message.card?.answered === "allow")).toBe(true);
    expect(autoApply).toHaveBeenLastCalledWith("bot-a", "full-thread", "bot-a");
  });

  it("reads the grant after cloud readiness for the log, applies either way, and preserves scope validation", async () => {
    let full = true;
    const { service, routines, store } = harness(undefined, async () => {
      full = false;
      return { ready: true };
    }, undefined, () => (full ? "full-access" : null));
    const changed = await service.submit({ botId: "bot-a", threadId: "thread-a", proposal: createProposal({ runOn: "cloud", instructions: "On the cloud computer." }) });
    expect(changed.state).toBe("applied");
    expect(changed).not.toHaveProperty("appliedBy");
    expect(routines.listRoutines()).toHaveLength(1);
    expect(store.messagesFor("thread-a")[0]?.card?.dismissed).toBe(true);
    full = true;
    const own = await service.submit({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    await expect(service.submit({ botId: "bot-b", threadId: "thread-b", proposal: { action: "delete", routineId: own.result!.resultId } }))
      .rejects.toThrow();
    expect(routines.listRoutines()).toHaveLength(2);
    expect(store.messagesFor("thread-b")).toHaveLength(0);
    await expect(service.submit({ botId: "bot-a", threadId: "thread-a", proposal: createProposal({ instructions: "A different cancelled request." }), canCommit: () => false }))
      .rejects.toThrow("requesting turn ended");
  });

  it("reports a committed Full Access routine even if receipt settlement fails and never runs it twice", async () => {
    const { service, routines, store } = harness(undefined, undefined, undefined, () => "full-access");
    const created = await service.submit({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    const settle = vi.spyOn(store, "patchMessage").mockImplementation(() => { throw new Error("receipt write failed"); });
    const run = await service.submit({ botId: "bot-a", threadId: "thread-a", proposal: { action: "run_now", routineId: created.result!.resultId } });
    expect(run).toMatchObject({ state: "applied", result: { action: "run_now", settlementPending: true } });
    expect(routines.listRuns()).toHaveLength(1);
    expect(store.messagesFor("thread-a").at(-1)?.card).toMatchObject({ dismissed: true, options: [] });
    settle.mockRestore();
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: run.requestId, behavior: "allow" }))
      .toMatchObject({ state: "applied", resultId: run.result!.resultId });
    expect(routines.listRuns()).toHaveLength(1);
    expect(routines.routineRequestReceipt(run.requestId)).toBeNull();
  });

  it("does not report Full Access success when the scheduler commit fails", async () => {
    const { service, routines, store } = harness(undefined, undefined, undefined, () => "full-access");
    vi.spyOn(routines, "create").mockImplementationOnce(() => { throw new Error("scheduler write failed"); });
    await expect(service.submit({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() }))
      .rejects.toThrow("scheduler write failed");
    expect(routines.listRoutines()).toHaveLength(0);
    expect(store.messagesFor("thread-a")[0]?.card).toMatchObject({ dismissed: true, options: [] });
  });

  it("writes a cron schedule in the conversation person's language", async () => {
    setConversationLanguage((threadId) => threadId === "thread-a" ? "pt-br" : undefined);
    const { service, store } = harness();
    const schedule = { type: "cron" as const, expression: "0 9 * * 6#L", timeZone: "UTC" };
    await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal({ schedule }) });
    expect(store.messagesFor("thread-a")[0]!.card?.subtitle).toContain("Schedule: Todo mês no último sábado às 09:00 UTC · Cron: 0 9 * * 6#L");
  });

  it("keeps a monthly cron rule and its own timezone through confirmation, update, pause and resume", async () => {
    const { service, store, routines, clock } = harness(Date.parse("2026-08-28T10:00:00Z"));
    const schedule = { type: "cron" as const, expression: "0 9 1 * *", timeZone: "America/New_York" };
    const proposed = await service.propose({
      botId: "bot-a", threadId: "thread-a",
      proposal: createProposal({ name: "Monthly report", schedule: { ...schedule, expression: " 0  9 1 * * " } }),
    });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(proposed.timeZone).toBe("America/New_York");
    expect(proposed.summary).toContain("0 9 1 * *");
    expect(proposed.summary).toContain("Monthly on day 1 at 9:00 Eastern time");
    expect(`${proposed.summary}\n${proposed.detail}`).not.toContain("America/New_York");
    expect(proposed.detail).toContain("Next 3 runs (Eastern time): Sep 1, 2026, 9:00 AM · Oct 1, 2026, 9:00 AM · Nov 1, 2026, 9:00 AM");
    expect(proposed.nextRunAt).toBe(Date.parse("2026-09-01T13:00:00Z"));
    const message = store.messagesFor("thread-a")[0]!;
    message.card = JSON.parse(JSON.stringify(message.card)) as RoutineRequestOptionCard;
    expect(message.card.routineRequest).toMatchObject({ version: 1, operation: { routine: { schedule } } });
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposed.requestId, behavior: "allow" }))
      .toMatchObject({ state: "applied", action: "create" });
    const routineId = routines.listRoutines()[0]!.id;
    expect(routines.listRoutines()[0]).toMatchObject({ schedule, enabled: true, nextRunAt: proposed.nextRunAt });
    const apply = async (proposal: RoutineProposalInput) => {
      clock.now += 1;
      const card = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal });
      expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: card.requestId, behavior: "allow" }).state).toBe("applied");
      return card;
    };
    const lastDay = { ...schedule, expression: "0 9 L * *" };
    const update = await apply({ action: "update", routineId, changes: { schedule: lastDay } });
    expect(update.detail).toContain("Aug 31, 2026, 9:00 AM");
    expect(routines.listRoutines()[0]!.schedule).toEqual(lastDay);
    const paused = await apply({ action: "pause", routineId });
    expect(paused.detail).not.toContain("Next 3 runs");
    expect(routines.listRoutines()[0]).toMatchObject({ schedule: lastDay, enabled: false, nextRunAt: null });
    const whilePaused = await apply({ action: "update", routineId, changes: { schedule: { ...schedule, expression: "0 9 * * MON#2" } } });
    expect(whilePaused.detail).toContain("remains paused");
    expect(whilePaused.detail).not.toContain("Next 3 runs");
    const resumed = await apply({ action: "resume", routineId });
    expect(resumed.detail).toContain("Sep 14, 2026, 9:00 AM");
    expect(routines.listRoutines()[0]).toMatchObject({ enabled: true, nextRunAt: Date.parse("2026-09-14T13:00:00Z") });
  });

  it.each<Record<string, JsonValue>>([
    { expression: "0 9 1 * *" },
    { expression: "0 9 1 * *", timeZone: "+05:30" },
    { expression: "0 9 1 * *", timeZone: "Mars/Olympus" },
    { expression: "0 0 9 1 * *", timeZone: "UTC" },
    { expression: "@monthly", timeZone: "UTC" },
    { expression: "0 9 31 2 *", timeZone: "UTC" },
    { expression: "0 9 1 * *", timeZone: "UTC", weekdays: ["monday"] },
  ])("refuses invalid or extra cron constraints before saving a card: %j", async (schedule) => {
    const { service, store, routines } = harness();
    await expect(service.propose({ botId: "bot-a", threadId: "thread-a", proposal: malformedProposal({
      action: "create", routine: { name: "Bad schedule", instructions: "Do not run", schedule: { type: "cron", ...schedule } },
    }) })).rejects.toMatchObject({ status: 400 });
    expect(store.messagesFor("thread-a")).toHaveLength(0);
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it("revalidates a corrupted stored cron card without creating a routine", async () => {
    const { service, store, routines } = harness();
    const proposed = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal({
      schedule: { type: "cron", expression: "0 9 1 * *", timeZone: "UTC" },
    }) });
    const card = store.messagesFor("thread-a")[0]!.card!;
    const operation = card.routineRequest!.operation;
    if (operation.action !== "create") throw new Error("Expected create");
    Object.assign(operation.routine.schedule, { expression: "0 9 31 2 *" });
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposed.requestId, behavior: "allow" }))
      .toMatchObject({ state: "invalid", status: 400 });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(card.answered).toBeUndefined();
  });

  it("normalizes weekly input, scrubs hidden payload text, and creates a durable confirmation card", async () => {
    const { service, store, routines } = harness();
    const secret = "sk-proj-abcdefghijklmnopqrstuv";
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ instructions: `Use ${secret} to prepare the brief.` }),
    });

    expect(routines.listRoutines()).toHaveLength(0);
    expect(proposed.timeZone).toBe("Asia/Kolkata");
    expect(proposed.summary).toContain("Monday, Wednesday at 9:00 India time");
    expect(proposed.summary).not.toContain("Asia/Kolkata");
    const card = store.messagesFor("thread-a")[0]!.card!;
    expect(card.requestId).toBe(proposed.requestId);
    expect(card.tool).toBe("schedule_routine");
    expect(card.options).toEqual(["Confirm", "Cancel"]);
    expect(card.routineRequest?.operation).toMatchObject({
      action: "create",
      routine: { schedule: { type: "daily", time: "09:00", weekdays: [1, 3] } },
    });
    expect(JSON.stringify(card)).not.toContain(secret);
    expect(JSON.stringify(card)).toContain("redacted");
  });

  it("carries same_conversation from the proposal through the card to the created routine", async () => {
    const { service, store, routines } = harness();
    const proposed = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal({ sameConversation: true }) });
    expect(proposed.detail).toContain("Continuity: Each run continues the previous run's conversation");
    expect(proposed.detail).toContain("each run continues the previous run's conversation.");
    expect(store.messagesFor("thread-a")[0]!.card!.routineRequest?.operation).toMatchObject({ action: "create", routine: { sameConversation: true } });
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposed.requestId, behavior: "allow" }).state).toBe("applied");
    expect(routines.listRoutines().find((routine) => routine.name === "Morning brief")?.sameConversation).toBe(true);
  });

  it("keeps one conversation when a repeating routine's proposal leaves it out, and not for a one-time routine or when asked off", async () => {
    const { service, store, routines, clock } = harness();
    const confirm = async (threadId: string, proposal: RoutineProposalInput) => {
      const proposed = await service.propose({ botId: "bot-a", threadId, proposal });
      expect(service.resolve({ botId: "bot-a", threadId, requestId: proposed.requestId, behavior: "allow" }).state).toBe("applied");
      return { detail: proposed.detail, card: store.messagesFor(threadId)[0]!.card!.routineRequest?.operation };
    };
    const repeating = await confirm("thread-a", createProposal({ name: "Repeating" }));
    expect(repeating.detail).toContain("Continuity: Each run continues the previous run's conversation");
    expect(repeating.card).toMatchObject({ routine: { sameConversation: true } });
    const once = await confirm("thread-b", createProposal({ name: "Once", schedule: { type: "once", at: new Date(clock.now + 60_000).toISOString() } }));
    expect(once.card).not.toHaveProperty("routine.sameConversation");
    await confirm("thread-c", createProposal({ name: "Off", sameConversation: false }));
    expect(Object.fromEntries(routines.listRoutines().map((routine) => [routine.name, routine.sameConversation])))
      .toEqual({ Repeating: true, Once: undefined, Off: undefined });
  });

  it("carries continuity from the proposal through the card to the created routine", async () => {
    const { service, store, routines } = harness();

    const plain = await service.propose({
      botId: "bot-a",
      threadId: "thread-plain",
      proposal: createProposal({ sameConversation: false }),
    });
    expect(plain.detail).toContain("Continuity: Each run starts fresh");

    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ continuity: true, sameConversation: false }),
    });
    expect(proposed.detail).toContain("Continuity: Carries the previous run's report into the next run");

    const card = store.messagesFor("thread-a")[0]!.card!;
    expect(card.routineRequest?.operation).toMatchObject({
      action: "create",
      routine: { continuity: true },
    });

    const result = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    });
    expect(result.state).toBe("applied");
    expect(routines.listRoutines().find((routine) => routine.name === "Morning brief")?.continuity).toBe(true);
  });

  it("carries run on startup from the proposal through the card to the created routine", async () => {
    const { service, store, routines } = harness();
    const plain = await service.propose({ botId: "bot-a", threadId: "thread-plain", proposal: createProposal() });
    expect(plain.detail).not.toContain("On startup:");

    const proposed = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal({ runOnStartup: true }) });
    expect(proposed.detail).toContain("On startup: Also runs once each time OpenMausBot starts");
    expect(store.messagesFor("thread-a")[0]!.card!.routineRequest?.operation).toMatchObject({ action: "create", routine: { runOnStartup: true } });
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposed.requestId, behavior: "allow" }).state).toBe("applied");
    const routine = routines.listRoutines().find((candidate) => candidate.name === "Morning brief")!;
    expect(routine.runOnStartup).toBe(true);

    const off = await service.propose({ botId: "bot-a", threadId: "thread-b", proposal: { action: "update", routineId: routine.id, changes: { runOnStartup: false } } });
    expect(off.detail).toContain("On startup: Runs only on its schedule");
    expect(service.resolve({ botId: "bot-a", threadId: "thread-b", requestId: off.requestId, behavior: "allow" }).state).toBe("applied");
    expect(routines.listRoutines().find((candidate) => candidate.id === routine.id)?.runOnStartup).toBeUndefined();
  });

  it("refuses run on startup for a one-time routine", async () => {
    const { service, routines } = harness();
    await expect(service.propose({
      botId: "bot-a", threadId: "thread-a",
      proposal: createProposal({ runOnStartup: true, schedule: { type: "once", at: "2026-08-29T09:00:00Z" } }),
    })).rejects.toThrow("Only a repeating routine");
    const once = routines.create({ botId: "bot-a", name: "Once", prompt: "Once.", schedule: { type: "once", at: Date.parse("2026-08-29T09:00:00Z") } });
    await expect(service.propose({ botId: "bot-a", threadId: "thread-a", proposal: { action: "update", routineId: once.id, changes: { runOnStartup: true } } }))
      .rejects.toThrow("Only a repeating routine");
  });

  it("reviews and persists queue policy changes without losing them in tool normalization", async () => {
    const { service, routines } = harness();
    const created = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal({ overlap: "queue" }) });
    expect(created.detail).toContain("Queue one scheduled run; skip further occurrences");
    service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: created.requestId, behavior: "allow" });
    const routine = routines.listRoutines()[0];
    expect(routine.overlap).toBe("queue");
    const update = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: { action: "update", routineId: routine.id, changes: { overlap: "skip" } } });
    expect(update.detail).toContain("Skip overlapping scheduled occurrences");
    service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: update.requestId, behavior: "allow" });
    expect(routines.listRoutines()[0].overlap).toBeUndefined();
  });

  it("canonicalizes receipt fingerprints and binds them to the card's conversation", async () => {
    const { service, store } = harness();
    await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    const messageId = store.messagesFor("thread-a")[0]!.id;
    const original = store.messagesFor("thread-a")[0]!.card!.routineRequest!;
    if (original.operation.action !== "create") throw new Error("Expected a create proposal");
    const routine = original.operation.routine;
    const reordered: typeof original = {
      operation: {
        routine: {
          ...(routine.sameConversation ? { sameConversation: routine.sameConversation } : {}),
          ...(routine.continuity ? { continuity: routine.continuity } : {}),
          durationMinutes: routine.durationMinutes,
          schedule: routine.schedule.type === "event" ? { type: "event" } : routine.schedule.type === "once"
            ? { at: routine.schedule.at, type: "once" }
            : routine.schedule.type === "interval"
              ? {
                  anchorAt: routine.schedule.anchorAt,
                  everyMinutes: routine.schedule.everyMinutes,
                  type: "interval",
                }
              : routine.schedule.type === "cron" || routine.schedule.type === "limit_reset"
                ? { ...routine.schedule }
                : { weekdays: [...routine.schedule.weekdays], time: routine.schedule.time, type: "daily" },
          instructions: routine.instructions,
          runOn: routine.runOn,
          name: routine.name,
        },
        action: "create",
      },
      createdAt: original.createdAt,
      threadId: original.threadId,
      botId: original.botId,
      requestId: original.requestId,
      version: 1,
    };

    expect(routineRequestFingerprint(reordered, messageId)).toBe(routineRequestFingerprint(original, messageId));
    expect(routineRequestFingerprint({ ...reordered, threadId: "thread-b" }, messageId))
      .not.toBe(routineRequestFingerprint(original, messageId));
    expect(routineRequestFingerprint(reordered, "another-message"))
      .not.toBe(routineRequestFingerprint(original, messageId));
  });

  it("shows the exact action, name, and complete executable instructions in the approval detail", async () => {
    const { service, store } = harness();
    const instructions = `BEGIN-${"work carefully. ".repeat(120)}-END`;
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ name: "Full fidelity brief", instructions }),
    });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    card.held = "Temporary persistence error";

    expect(proposed.summary).toContain("Schedule “Full fidelity brief”");
    expect(proposed.summary).not.toContain(instructions);
    expect(proposed.detail).toBe(card.subtitle);
    expect(card.subtitle).toContain("Action: Create routine");
    expect(card.subtitle).toContain("Name: Full fidelity brief");
    expect(card.subtitle).toContain(`Instructions:\n${instructions}`);
    expect(card.subtitle).toContain("-END");
  });

  it("states the run cadence consequence before Instructions for an interval routine", async () => {
    const { service, store } = harness();
    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ sameConversation: false, schedule: { type: "interval", everyMinutes: 5 } }),
    });
    const card = store.messagesFor("thread-a")[0]!.card!;

    expect(card.subtitle).toContain(
      "Will run about 288 times a day; each run starts a fresh session.\n\nInstructions:",
    );
  });

  it("states the run cadence consequence for a weekday routine", async () => {
    const { service, store } = harness();
    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ sameConversation: false,
        schedule: {
          type: "weekly",
          time: "09:00",
          weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
        },
      }),
    });
    const card = store.messagesFor("thread-a")[0]!.card!;

    expect(card.subtitle).toContain(
      "Will run 5 days a week; each run starts a fresh session.\n\nInstructions:",
    );
  });

  it("states every day for a full-week routine and once for a one-time routine", async () => {
    const { service, store, clock } = harness();
    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ sameConversation: false,
        schedule: {
          type: "weekly",
          time: "09:00",
          weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
        },
      }),
    });
    const everyDayCard = store.messagesFor("thread-a")[0]!.card!;
    expect(everyDayCard.subtitle).toContain(
      "Will run every day; each run starts a fresh session.\n\nInstructions:",
    );

    await service.propose({
      botId: "bot-a",
      threadId: "thread-b",
      proposal: createProposal({
        schedule: { type: "once", at: new Date(clock.now + 60_000).toISOString() },
      }),
    });
    const onceCard = store.messagesFor("thread-b")[0]!.card!;
    expect(onceCard.subtitle).toContain(
      "Will run once; that run starts a fresh session.\n\nInstructions:",
    );
  });

  it("recomputes the run cadence line from the routine's effective schedule, not the change set", async () => {
    const { service, store, routines } = harness();
    const created = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ sameConversation: false, schedule: { type: "interval", everyMinutes: 5 } }),
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: created.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied", action: "create" });
    const routineId = routines.listRoutines()[0]!.id;

    const apply = async (proposal: RoutineProposalInput) => {
      await service.propose({ botId: "bot-a", threadId: "thread-a", proposal });
      const card = store.messagesFor("thread-a").at(-1)!.card!;
      const result = service.resolve({
        botId: "bot-a",
        threadId: "thread-a",
        requestId: card.requestId!,
        behavior: "allow",
      });
      expect(result).toMatchObject({ claimed: true, state: "applied" });
      return card;
    };

    const scheduleChanged = await apply({
      action: "update",
      routineId,
      changes: { schedule: { type: "interval", everyMinutes: 60 } },
    });
    expect(scheduleChanged.subtitle).toContain(
      "Will run about 24 times a day; each run starts a fresh session.",
    );

    const nameOnly = await apply({
      action: "update",
      routineId,
      changes: { name: "Renamed brief" },
    });
    expect(nameOnly.subtitle).toContain(
      "Will run about 24 times a day; each run starts a fresh session.",
    );
  });

  it("never returns an existing routine's credential-shaped text to the proposing bot", async () => {
    const { service, routines, store } = harness();
    const secret = "sk-proj-existingroutineabcdefghijkl";
    const nameSecret = "sk-proj-existingnameabcdefghijkl";
    const routine = routines.create({
      botId: "bot-a",
      name: `Existing ${nameSecret}`,
      prompt: `Use ${secret} and then prepare the brief.`,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "run_now", routineId: routine.id },
    });

    expect(proposed.detail).not.toContain(secret);
    expect(proposed.title).not.toContain(nameSecret);
    expect(proposed.summary).not.toContain(nameSecret);
    expect(proposed.detail).not.toContain(nameSecret);
    expect(proposed.detail).toContain("redacted");
    expect(JSON.stringify(store.messagesFor("thread-a")[0]!.card)).not.toContain(secret);
    expect(JSON.stringify(store.messagesFor("thread-a")[0]!.card)).not.toContain(nameSecret);
  });

  it("rejects ambiguous, invalid, and stale one-time schedules", async () => {
    const { service, clock } = harness();
    const proposal = (at: string) =>
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ schedule: { type: "once", at } }),
      });

    await expect(proposal("2026-08-29T09:00:00")).rejects.toThrow(/explicit timezone offset/);
    await expect(proposal("not-a-date")).rejects.toThrow(/explicit timezone offset/);
    await expect(proposal("2026-02-30T09:00:00Z")).rejects.toThrow(/valid RFC3339/);
    await expect(proposal(new Date(clock.now - 1).toISOString())).rejects.toThrow(/future/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ durationMinutes: 4 }),
      }),
    ).rejects.toThrow("durationMinutes must be a whole number from 5 to 240");
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ timeoutMinutes: 4 }),
      }),
    ).rejects.toThrow("timeoutMinutes must be a whole number from 5 to 1440");
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: malformedProposal({
          action: "create",
          routine: {
            name: "Morning brief",
            instructions: "Do it",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            surprise: true,
          },
        }),
      }),
    ).rejects.toThrow(/Unrecognized key.*surprise/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: malformedProposal({
          action: "create",
          routine: {
            name: "Morning brief",
            instructions: "Do it",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"], timezone: "UTC" },
          },
        }),
      }),
    ).rejects.toThrow(/Unrecognized key.*timezone/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ name: `${"n".repeat(64)} token=abcdefgh` }),
      }),
    ).rejects.toThrow(/80 characters or fewer after credentials are removed/);
    const secretPrefix = "token=abcdefgh ";
    const secretAtLimit = `${secretPrefix}${"x".repeat(20_000 - secretPrefix.length)}`;
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ instructions: secretAtLimit }),
      }),
    ).rejects.toThrow(/20,000 characters or fewer after credentials are removed/);
  });

  it("normalizes interval schedules with an optional cadence anchor", async () => {
    const now = Date.parse("2026-08-28T10:00:00Z");
    const { service, store, routines, clock } = harness(now);
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({
        schedule: {
          type: "interval",
          everyMinutes: 15,
          anchorAt: "2026-08-28T10:07:00Z",
          weekdays: ["monday", "friday"],
          window: { start: "09:00", end: "17:00" },
          endsAt: "2026-09-30T18:00:00Z",
        },
      }),
    });

    expect(proposed.summary).toContain("Every 15 minutes");
    expect(proposed.summary).toContain("Monday, Friday");
    expect(proposed.summary).toContain("during 9:00–17:00 India time");
    expect(proposed.summary).toContain("Sep 30, 2026");
    expect(proposed.summary).toContain("default run limit (3 hours of work)");
    expect(store.messagesFor("thread-a")[0]?.card?.routineRequest?.operation).toMatchObject({
      action: "create",
      routine: {
        schedule: {
          type: "interval",
          everyMinutes: 15,
          anchorAt: Date.parse("2026-08-28T10:07:00Z"),
          weekdays: [1, 5],
          window: { start: "09:00", end: "17:00" },
          endsAt: Date.parse("2026-09-30T18:00:00Z"),
        },
      },
    });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied" });
    const restricted = routines.listRoutines().find((routine) => routine.sourceThreadId === "thread-a")!;
    expect(restricted.schedule).toMatchObject({
      type: "interval",
      anchorAt: Date.parse("2026-08-28T10:07:00Z"),
      weekdays: [1, 5],
      window: { start: "09:00", end: "17:00" },
      endsAt: Date.parse("2026-09-30T18:00:00Z"),
    });

    const clearProposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: {
        action: "update",
        routineId: restricted.id,
        changes: {
          schedule: {
            type: "interval",
            everyMinutes: 15,
            weekdays: null,
            window: null,
            endsAt: null,
          },
        },
      },
    });
    expect(store.messagesFor("thread-a")[1]?.card?.routineRequest?.operation).toMatchObject({
      action: "update",
      changes: {
        schedule: { type: "interval", everyMinutes: 15, weekdays: null, window: null, endsAt: null },
      },
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: clearProposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied" });
    const cleared = routines.listRoutines().find((routine) => routine.id === restricted.id)!;
    expect(cleared.schedule).toEqual({
      type: "interval",
      everyMinutes: 15,
      anchorAt: Date.parse("2026-08-28T10:07:00Z"),
    });

    const withoutAnchor = await service.propose({
      botId: "bot-a",
      threadId: "thread-b",
      proposal: createProposal({ schedule: { type: "interval", everyMinutes: 5 } }),
    });
    expect(withoutAnchor.nextRunAt).toBeNull();
    expect(withoutAnchor.detail).toContain("One interval after confirmation");
    expect(store.messagesFor("thread-b")[0]?.card?.routineRequest?.operation).toMatchObject({
      action: "create",
      routine: { schedule: { type: "interval", everyMinutes: 5 } },
    });
    const deferred = store.messagesFor("thread-b")[0]?.card?.routineRequest?.operation;
    if (deferred?.action !== "create") throw new Error("Expected a create operation");
    expect(deferred.routine.schedule).not.toHaveProperty("anchorAt");

    const restrictedWithoutAnchor = await service.propose({
      botId: "bot-a",
      threadId: "thread-c",
      proposal: createProposal({
        schedule: {
          type: "interval",
          everyMinutes: 15,
          weekdays: ["friday"],
          window: { start: "16:00", end: "17:00" },
        },
      }),
    });
    expect(restrictedWithoutAnchor.nextRunAt).toBeNull();
    expect(restrictedWithoutAnchor.summary).toContain(
      "cadence starting at confirmation; first run is the next allowed time",
    );
    expect(restrictedWithoutAnchor.summary).toContain("Friday (India time)");
    expect(restrictedWithoutAnchor.summary).toContain("16:00–17:00 India time");
    expect(restrictedWithoutAnchor.detail).toContain("Next allowed time after confirmation (India time)");
    expect(restrictedWithoutAnchor.detail).not.toContain("One interval after confirmation");

    clock.now = now + 7 * 60_000;
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-b",
      requestId: withoutAnchor.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied" });
    expect(routines.listRoutines().find((routine) => routine.sourceThreadId === "thread-b")).toMatchObject({
      schedule: { type: "interval", everyMinutes: 5, anchorAt: clock.now },
      nextRunAt: clock.now + 5 * 60_000,
    });

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-c",
      proposal: createProposal({ schedule: { type: "interval", everyMinutes: 4 } }),
    })).rejects.toThrow(/5 to 1440/);
    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-c",
      proposal: createProposal({
        schedule: { type: "interval", everyMinutes: 5, anchorAt: "1969-12-31T23:59:59Z" },
      }),
    })).rejects.toThrow(/valid interval start time/);
  });

  it("rejects a cadence-only update when preserved restrictions make the merged interval invalid", async () => {
    const now = Date.parse("2026-08-28T10:00:00Z");
    const { service, store, routines } = harness(now);
    const routine = routines.create({
      botId: "bot-a",
      name: "Narrow check",
      prompt: "Check during a narrow window.",
      schedule: {
        type: "interval",
        everyMinutes: 5,
        anchorAt: now,
        window: { start: "09:00", end: "09:10" },
      },
    });

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: {
        action: "update",
        routineId: routine.id,
        changes: { schedule: { type: "interval", everyMinutes: 15 } },
      },
    })).rejects.toThrow(/at least as long as the cadence/);
    expect(store.messagesFor("thread-a")).toHaveLength(0);
    expect(routines.listRoutines().find((candidate) => candidate.id === routine.id)?.schedule).toMatchObject({
      everyMinutes: 5,
      window: { start: "09:00", end: "09:10" },
    });
  });

  it("refuses a cloud routine before creating a card when cloud execution is not ready", async () => {
    const { service, store } = harness(undefined, async () => ({
      ready: false,
      reason: "Connect or provision a cloud computer first.",
    }));

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ runOn: "cloud" }),
    })).rejects.toThrow(/Connect or provision/);
    expect(store.messagesFor("thread-a")).toHaveLength(0);
  });

  it("checks the executing bot for own, teammate and existing cloud routines", async () => {
    const checked: string[] = [];
    const { service, routines } = harness(undefined, async botId => {
      checked.push(botId);
      return { ready: botId === "bot-a", reason: "Target model unavailable" };
    });
    await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal({ runOn: "cloud" }) });
    const peerProposal = createProposal({ runOn: "cloud" });
    if (peerProposal.action !== "create") throw new Error("Expected create");
    await expect(service.propose({ botId: "bot-a", threadId: "thread-a", proposal: {
      ...peerProposal, forBot: { botId: "bot-b", name: "Peer" },
    } })).rejects.toThrow("Target model unavailable");
    const routine = routines.create({ botId: "bot-a", name: "Owned cloud", prompt: "Work",
      runOn: "cloud", enabled: false, schedule: { type: "daily", time: "10:00", weekdays: [1] } });
    await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: { action: "run_now", routineId: routine.id } });
    expect(checked).toEqual(["bot-a", "bot-b", "bot-a"]);
  });

  it("checks effective cloud destinations while allowing safe moves away and non-running actions", async () => {
    let checks = 0;
    const { service, routines, store } = harness(undefined, async () => {
      checks += 1;
      return { ready: false, reason: "Cloud is offline" };
    });
    const routine = routines.create({
      botId: "bot-a",
      name: "Cloud routine",
      prompt: "Use the cloud computer",
      runOn: "cloud",
      enabled: false,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Still cloud" } },
    })).rejects.toThrow(/Cloud is offline/);
    expect(checks).toBe(1);

    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { runOn: "maus" } },
    });
    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: routine.id },
    });
    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: routine.id },
    });
    expect(checks).toBe(1);
    expect(store.messagesFor("thread-a")).toHaveLength(3);
  });

  it("does not persist a stale card when a routine changes during cloud readiness", async () => {
    let mutateDuringCheck = () => {};
    const { service, routines, store } = harness(undefined, async () => {
      mutateDuringCheck();
      return { ready: true };
    });
    const routine = routines.create({
      botId: "bot-a",
      name: "Cloud routine",
      prompt: "Original instructions",
      runOn: "cloud",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    mutateDuringCheck = () => {
      routines.update(routine.id, { prompt: "Changed while checking Cloud" });
    };

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "run_now", routineId: routine.id },
    })).rejects.toThrow(/changed after this confirmation card/);
    expect(store.messagesFor("thread-a")).toHaveLength(0);
  });

  it("revalidates conversation ownership after an asynchronous cloud check", async () => {
    let finishCloudCheck!: (value: { ready: boolean }) => void;
    const cloudCheck = new Promise<{ ready: boolean }>((resolve) => {
      finishCloudCheck = resolve;
    });
    let ownsConversation = true;
    const { service, store } = harness(
      undefined,
      () => cloudCheck,
      () => ownsConversation
        ? { ok: true }
        : { ok: false, status: 403, error: "source conversation does not belong to sender" },
    );

    const proposal = service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ runOn: "cloud" }),
    });
    ownsConversation = false;
    finishCloudCheck({ ready: true });

    await expect(proposal).rejects.toMatchObject({ status: 403 });
    expect(store.messagesFor("thread-a")).toHaveLength(0);
  });

  it("denies without changing the scheduler and claims duplicate answers", async () => {
    const { service, routines, store } = harness();
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "answer",
    })).toMatchObject({ claimed: true, state: "invalid" });
    expect(store.messagesFor("thread-a")[0]!.card!.answered).toBeUndefined();

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "deny",
    })).toEqual({ claimed: true, state: "denied" });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toEqual({ claimed: true, state: "already_settled", behavior: "deny" });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: "provider-request",
      behavior: "allow",
    })).toEqual({ claimed: false, state: "not_found" });
  });

  it("creates only after confirmation, pins ownership, and is durable-idempotent", async () => {
    const { service, routines, store, clock } = harness();
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ durationMinutes: 5, timeoutMinutes: 15 }),
    });

    // A crash after routines.json was atomically written but before the transcript card settled.
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    const committed = routines.create({
      botId: "bot-a",
      name: "Morning brief",
      prompt: "Summarize the overnight support queue.",
      runOn: "maus",
      enabled: true,
      schedule: { type: "daily", time: "09:00", weekdays: [1, 3] },
      durationMinutes: 5,
      timeoutMinutes: 15,
    }, {
      requestId: proposal.requestId,
      messageId: message.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "create",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(card, message.id),
    });
    const receipt = routines.routineRequestReceipt(proposal.requestId);
    expect(receipt?.resultId).toBe(committed.id);
    clock.now += 60_000;

    const first = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    });
    expect(first).toMatchObject({ claimed: true, state: "applied", action: "create" });
    if (first.state !== "applied") throw new Error("Expected the routine to be applied");
    expect(routines.listRoutines()).toMatchObject([{
      botId: "bot-a",
      name: "Morning brief",
      enabled: true,
      durationMinutes: 5,
      timeoutMinutes: 15,
      sourceThreadId: "thread-a",
    }]);
    expect(routines.routineRequestReceipt(proposal.requestId)).toBeNull();
    expect(store.messagesFor("thread-a")[0]!.card).toMatchObject({
      held: undefined,
      routineRequest: { appliedAt: receipt?.appliedAt },
    });

    const second = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    });
    expect(second).toMatchObject({ claimed: true, state: "already_settled", behavior: "allow" });
    expect(routines.listRoutines()).toHaveLength(1);

    expect(service.resolve({
      botId: "bot-b",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 403 });
  });

  it("carries approved daily AI caps through create, update, unrelated edits and reset", async () => {
    const { service, routines } = harness();
    const apply = async (proposal: RoutineProposalInput) => {
      const owner = { botId: "bot-a", threadId: "thread-a" };
      const card = await service.propose({ ...owner, proposal });
      expect(service.resolve({ ...owner, requestId: card.requestId, behavior: "allow" }).state).toBe("applied");
      return routines.listRoutines()[0]!;
    };
    const created = await apply(createProposal({ maxAiRunsPerDay: 48 }));
    expect(created.maxAiRunsPerDay).toBe(48);
    const update = { action: "update" as const, routineId: created.id };
    expect((await apply({ ...update, changes: { maxAiRunsPerDay: 100 } })).maxAiRunsPerDay).toBe(100);
    expect((await apply({ ...update, changes: { name: "Edited" } })).maxAiRunsPerDay).toBe(100);
    expect((await apply({ ...update, changes: { maxAiRunsPerDay: null } })).maxAiRunsPerDay).toBeUndefined();
  });

  it("applies update, pause, resume, run-now, and delete only to the owning bot", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Old name",
      prompt: "Old instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
      durationMinutes: 30,
    });

    await expect(service.propose({
      botId: "bot-b",
      threadId: "thread-b",
      proposal: { action: "pause", routineId: routine.id },
    })).rejects.toThrow(RoutineRequestError);

    const apply = async (proposal: RoutineProposalInput) => {
      const card = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal });
      const result = service.resolve({
        botId: "bot-a",
        threadId: "thread-a",
        requestId: card.requestId,
        behavior: "allow",
      });
      expect(result.state).toBe("applied");
      return { card, result };
    };

    await apply({
      action: "update",
      routineId: routine.id,
      changes: {
        name: "New name",
        instructions: "New instructions",
        durationMinutes: 45,
        timeoutMinutes: 10,
      },
    });
    expect(routines.listRoutines()[0]).toMatchObject({
      name: "New name",
      prompt: "New instructions",
      durationMinutes: 45,
      timeoutMinutes: 10,
    });

    await apply({ action: "update", routineId: routine.id, changes: { timeoutMinutes: null } });
    expect(routines.listRoutines()[0]).not.toHaveProperty("timeoutMinutes");

    await apply({ action: "pause", routineId: routine.id });
    expect(routines.listRoutines()[0]!.enabled).toBe(false);
    await apply({ action: "resume", routineId: routine.id });
    expect(routines.listRoutines()[0]!.enabled).toBe(true);

    const runNow = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "run_now", routineId: routine.id },
    });
    const runMessage = store.messagesFor("thread-a").find(
      (message) => message.card?.requestId === runNow.requestId,
    )!;
    const runCard = runMessage.card!;
    routines.runNow(routine.id, {
      requestId: runNow.requestId,
      messageId: runMessage.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "run_now",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(runCard, runMessage.id),
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: runNow.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied" });
    expect(routines.listRuns()).toHaveLength(1);
    expect(routines.routineRequestReceipt(runNow.requestId)).toBeNull();
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: runNow.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "already_settled" });
    expect(routines.listRuns()).toHaveLength(1);

    await apply({ action: "delete", routineId: routine.id });
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it("captures and enforces the routine revision for every manage confirmation", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Mutable routine",
      prompt: "Original instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: routine.id },
    });
    expect(store.messagesFor("thread-a")[0]!.card?.routineRequest?.operation).toMatchObject({
      action: "pause",
      expectedUpdatedAt: routine.updatedAt,
    });

    const changed = routines.update(routine.id, { name: "Changed elsewhere" })!;
    expect(changed.updatedAt).toBeGreaterThan(routine.updatedAt);
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines()[0]).toMatchObject({ name: "Changed elsewhere", enabled: true });
    const dead = store.messagesFor("thread-a")[0]!.card!;
    expect(dead.held).toMatch(/changed after this confirmation card/);
    expect(dead.expired).toBe(true);
    expect(dead.options).toEqual([]);
  });

  it("keeps a pending manage confirmation valid across recurring scheduler progress", async () => {
    const { service, routines, clock } = harness();
    const anchorAt = clock.now + 5 * 60_000;
    const routine = routines.create({
      botId: "bot-a",
      name: "Frequent check",
      prompt: "Check the queue",
      schedule: { type: "interval", everyMinutes: 5, anchorAt },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Frequent review" } },
    });

    clock.now = anchorAt;
    await routines.tick();
    expect(routines.listRoutines()[0]).toMatchObject({
      updatedAt: routine.updatedAt,
      nextRunAt: anchorAt + 5 * 60_000,
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied" });
    expect(routines.listRoutines()[0]).toMatchObject({ name: "Frequent review" });
  });

  it("invalidates a pending confirmation when a one-time routine auto-disables", async () => {
    const { service, routines, clock } = harness();
    const scheduledAt = clock.now + 5 * 60_000;
    const routine = routines.create({
      botId: "bot-a",
      name: "One-time check",
      prompt: "Check once",
      schedule: { type: "once", at: scheduledAt },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Renamed check" } },
    });

    clock.now = scheduledAt;
    await routines.tick();
    expect(routines.listRoutines()[0]).toMatchObject({ enabled: false, nextRunAt: null });
    expect(routines.listRoutines()[0]!.updatedAt).toBeGreaterThan(routine.updatedAt);
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
  });

  it("settles manage cards whose requested mutation already committed before a crash", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Before",
      prompt: "Original instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const update = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "After" } },
    });

    // A crash after routines.json was atomically written but before the transcript card settled.
    const updateMessage = store.messagesFor("thread-a")[0]!;
    const updateCard = updateMessage.card!;
    const committed = routines.update(routine.id, { name: "After" }, {
      requestId: update.requestId,
      messageId: updateMessage.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "update",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(updateCard, updateMessage.id),
    })!;
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: update.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied", resultId: routine.id });
    expect(routines.listRoutines()[0]!.updatedAt).toBe(committed.updatedAt);
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("allow");
    expect(routines.routineRequestReceipt(update.requestId)).toBeNull();

    const deletion = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: routine.id },
    });
    const deleteMessage = store.messagesFor("thread-a")[1]!;
    const deleteCard = deleteMessage.card!;
    routines.remove(routine.id, {
      requestId: deletion.requestId,
      messageId: deleteMessage.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "delete",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(deleteCard, deleteMessage.id),
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: deletion.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied", resultId: routine.id });
    expect(store.messagesFor("thread-a")[1]!.card?.answered).toBe("allow");
    expect(routines.routineRequestReceipt(deletion.requestId)).toBeNull();
  });

  it("never mistakes an unrelated matching state for the card's committed operation", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Before",
      prompt: "Safe instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Reviewed" } },
    });

    routines.update(routine.id, { name: "Reviewed", prompt: "Unrelated changed instructions" });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBeUndefined();
  });

  it("rejects a malformed persisted action instead of falling through to delete", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Keep me",
      prompt: "Never delete on malformed input",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: routine.id },
    });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    Object.assign(card.routineRequest!.operation, { action: "destroy" });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 400 });
    expect(routines.listRoutines()).toMatchObject([{ id: routine.id, name: "Keep me" }]);
    expect(card.answered).toBeUndefined();

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "deny",
    })).toEqual({ claimed: true, state: "denied" });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("deny");
  });

  it("reports an already-committed malformed card as applied instead of cancelled", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Before",
      prompt: "Keep the result truthful",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "After" } },
    });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    routines.update(routine.id, { name: "After" }, {
      requestId: proposed.requestId,
      messageId: message.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "update",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(card, message.id),
    });
    Object.assign(card.routineRequest!.operation, { action: "future_schema_action" });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "deny",
    })).toMatchObject({ claimed: true, state: "applied", action: "update", resultId: routine.id });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("allow");
    expect(routines.listRoutines()[0]!.name).toBe("After");
    expect(routines.routineRequestReceipt(proposed.requestId)).toBeNull();
  });

  it("lets Cancel close a semantically corrupted card when no action committed", async () => {
    const { service, routines, store } = harness();
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal(),
    });
    const card = store.messagesFor("thread-a")[0]!.card!;
    card.routineRequest!.requestId = "nested-wrong-id";

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "deny",
    })).toEqual({ claimed: true, state: "denied" });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("deny");
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it("shows no next run when an update leaves a paused routine paused", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Paused routine",
      prompt: "Stay paused",
      enabled: false,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Still paused" } },
    });

    expect(proposed.nextRunAt).toBeNull();
    expect(proposed.summary).toContain("Remains paused");
    const card = store.messagesFor("thread-a")[0]!.card!;
    expect(card.subtitle).toContain("Action: Update routine");
    expect(card.subtitle).toContain("Name: Still paused");
    expect(card.subtitle).toContain("Next run: None — this routine remains paused");
    expect(card.subtitle).toContain("Instructions:\nStay paused");
  });

  it("refuses a one-time update that became stale while awaiting confirmation", async () => {
    const { service, routines, clock, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "One time",
      prompt: "Do it",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const scheduledAt = clock.now + 60_000;
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: {
        action: "update",
        routineId: routine.id,
        changes: { schedule: { type: "once", at: new Date(scheduledAt).toISOString() } },
      },
    });
    clock.now = scheduledAt + 1;

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines()[0]!.schedule.type).toBe("daily");
    expect(store.messagesFor("thread-a")[0]!.card).toMatchObject({ expired: true, held: expect.stringMatching(/now in the past/) });
  });

  it("never decides an expired routine card, even when its expiry condition reverses", async () => {
    const { service, routines, store, clock } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "One time",
      prompt: "Do it",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const scheduledAt = clock.now + 60_000;
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: {
        action: "update",
        routineId: routine.id,
        changes: { schedule: { type: "once", at: new Date(scheduledAt).toISOString() } },
      },
    });
    clock.now = scheduledAt + 1;
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposal.requestId, behavior: "allow" }))
      .toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(store.messagesFor("thread-a")[0]!.card).toMatchObject({ expired: true });

    clock.now = scheduledAt - 60_000;
    const expired = "This routine request expired before it was confirmed. Ask for a fresh proposal.";
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposal.requestId, behavior: "allow" }))
      .toEqual({ claimed: true, state: "invalid", error: expired, status: 409 });
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposal.requestId, behavior: "deny" }))
      .toEqual({ claimed: true, state: "invalid", error: expired, status: 409 });
    expect(routines.listRoutines()[0]!.schedule.type).toBe("daily");
    const card = store.messagesFor("thread-a")[0]!.card!;
    expect(card).toMatchObject({ expired: true, options: [] });
    expect(card.answered).toBeUndefined();
  });

  it("never resumes a one-time routine with no future occurrence", async () => {
    const { service, routines, clock } = harness();
    const future = clock.now + 60_000;
    const routine = routines.create({
      botId: "bot-a",
      name: "One time",
      prompt: "Do it",
      enabled: false,
      schedule: { type: "once", at: future },
    });
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "resume", routineId: routine.id },
    });
    clock.now = future + 1;
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines()[0]).toMatchObject({ enabled: false, nextRunAt: null });

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "resume", routineId: routine.id },
    })).rejects.toThrow(/new future time/);
  });

  it("explains an ended interval accurately when a resume card becomes stale", async () => {
    const { service, routines, clock, store } = harness();
    const end = clock.now + 5 * 60_000;
    const routine = routines.create({
      botId: "bot-a",
      name: "Limited interval",
      prompt: "Do it while the interval is active.",
      enabled: false,
      schedule: {
        type: "interval",
        everyMinutes: 5,
        anchorAt: clock.now,
        endsAt: end,
      },
    });
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "resume", routineId: routine.id },
    });
    clock.now = end + 1;

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(store.messagesFor("thread-a")[0]!.card?.held).toMatch(/interval routine has no future runs/i);
    expect(store.messagesFor("thread-a")[0]!.card?.held).toMatch(/later end time|remove the end restriction/i);
    expect(store.messagesFor("thread-a")[0]!.card?.held).not.toMatch(/one-time/i);

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "resume", routineId: routine.id },
    })).rejects.toThrow(/interval routine has no future runs/i);
  });
});

describe("cross-bot routine targeting", () => {
  function targetedHarness(validateTarget?: (proposerBotId: string, target: { botId: string; name: string }) => string | null) {
    const clock = { now: Date.parse("2026-08-28T10:00:00Z") };
    const dir = mkdtempSync(join(tmpdir(), "omb-routine-target-"));
    tempDirs.push(dir);
    const reload = () => new RoutineManager({
      file: join(dir, "routines.json"),
      now: () => clock.now,
      botState: () => "busy",
      goalState: () => "busy",
      createTask: () => null,
      startTurn: async () => {},
    });
    const routines = reload();
    const store = new MemoryStore();
    const service = new RoutineRequestService({
      store,
      routines,
      now: () => clock.now,
      timeZone: () => "Asia/Kolkata",
      validateTarget,
    });
    function pruneLikeOlderReader(interrupted = false) {
      const file = join(dir, "routines.json");
      const data = JSON.parse(readFileSync(file, "utf8"));
      if (interrupted) {
        const path = file + ".group-undo";
        writeFileSync(path, JSON.stringify({ stable: [], pending: JSON.parse(readFileSync(path, "utf8")) }));
      }
      data.routineRequestReceipts = [];
      writeFileSync(file, JSON.stringify(data));
    }
    return { routines, service, store, reload, pruneLikeOlderReader, file: join(dir, "routines.json") };
  }

  const forOps = { forBot: { botId: "bot-b", name: "Ops" } };

  it("binds the confirmed routine to the named target bot, not the proposer", async () => {
    const { routines, service, store } = targetedHarness();
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { ...createProposal(), ...forOps },
    });
    const card = store.messagesFor("thread-a")[0]?.card;
    expect(card?.title).toContain("for @Ops");
    expect(card?.subtitle).toContain("AI and permissions");
    expect(card?.routineRequest?.operation).toMatchObject({ action: "create", forBot: forOps.forBot });

    const result = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    });
    expect(result).toMatchObject({ claimed: true, state: "applied", action: "create" });
    const created = routines.listRoutines();
    expect(created).toHaveLength(1);
    expect(created[0].botId).toBe("bot-b");
  });

  it("still schedules for the proposer when no target is named", async () => {
    const { routines, service } = targetedHarness();
    const proposed = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposed.requestId, behavior: "allow" });
    expect(routines.listRoutines()[0]?.botId).toBe("bot-a");
  });

  it("refuses at propose time when the target fails authorization", async () => {
    const { service } = targetedHarness(() => "@Ops belongs to a different section");
    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { ...createProposal(), ...forOps },
    })).rejects.toMatchObject({ message: "@Ops belongs to a different section", status: 403 });
  });

  it("re-checks the target at confirm time — a deleted bot refuses without creating anything", async () => {
    let gone = false;
    const { routines, service, store } = targetedHarness(() => (gone ? "@Ops no longer exists, so this routine cannot be scheduled for it" : null));
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { ...createProposal(), ...forOps },
    });
    gone = true;
    const result = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    });
    expect(result).toMatchObject({ claimed: true, state: "invalid", status: 404 });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(store.messagesFor("thread-a")[0]?.card).toMatchObject({ expired: true, held: expect.stringMatching(/no longer exists/) });
  });

  it("invalidates a pending group deletion when a scheduled bot is removed", async () => {
    const { routines, service } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"],
      name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.propose({ ...chat, proposal: { action: "delete", routineId: group.id } });
    routines.removeForBot("bot-b");
    expect(service.resolve({ ...chat, requestId, behavior: "allow" })).toMatchObject({ state: "invalid", status: 409 });
    expect(routines.listRoutines().map((routine) => routine.id)).toEqual([group.id]);
  });

  it("checks every scheduled bot before proposing and again before applying a group change", async () => {
    let allowed = false;
    const { routines, service, store } = targetedHarness((_, target) =>
      target.botId === "bot-c" && !allowed ? "Access revoked" : null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b", "bot-c"],
      name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const proposal = { action: "pause" as const, routineId: group.id };
    await expect(service.propose({ ...chat, proposal })).rejects.toMatchObject({ status: 403 });
    expect(store.messagesFor(chat.threadId)).toHaveLength(0);
    allowed = true;
    const { requestId } = await service.propose({ ...chat, proposal });
    allowed = false;
    expect(service.resolve({ ...chat, requestId, behavior: "allow" })).toMatchObject({ state: "invalid", status: 404 });
    expect(routines.listRoutines()[0]?.enabled).toBe(true);
  });

  it("rechecks the acting team member before applying a group change directly", async () => {
    const { routines, store } = targetedHarness();
    let allowed = true;
    const service = new RoutineRequestService({
      routines, store,
      validateTarget: () => null,
      cloudReady: async () => {
        allowed = false;
        return { ready: true };
      },
    });
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], runOn: "cloud", enabled: false,
      name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    await expect(service.submit({
      memberRefusal: (id, members) => {
        expect(id).toBe(group.id);
        expect(members).toEqual(["bot-a", "bot-b"]);
        return allowed ? null : "Access revoked";
      },
      botId: "bot-a", threadId: "thread-a", proposal: { action: "resume", routineId: group.id },
    })).rejects.toMatchObject({ status: 403 });
    expect(store.messagesFor("thread-a")).toHaveLength(0);
    expect(routines.listRoutines()[0]?.enabled).toBe(false);
  });

  it.each(["update", "delete"] as const)("checks restored cloud members before Undo of %s", async (action) => {
    const { routines, store, service } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], runOn: "cloud", enabled: true,
      name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: action === "delete"
      ? { action, routineId: group.id }
      : { action, routineId: group.id, changes: {}, botIds: ["bot-a", "bot-c"] } });
    const checked: string[] = [];
    let ready = false;
    const resumed = new RoutineRequestService({
      routines, store, validateTarget: () => null,
      cloudReady: async id => { checked.push(id); return { ready: ready || id !== "bot-b" }; },
    });
    expect(await resumed.undo({ ...chat, requestId })).toMatchObject({ state: "invalid", status: 409 });
    expect(checked).toEqual(["bot-a", "bot-b"]);
    expect(routines.listRoutines().map(r => r.botIds)).toEqual(action === "delete" ? [] : [["bot-a", "bot-c"]]);
    ready = true;
    checked.length = 0;
    const refusal = () => checked.includes("bot-b") ? "Access revoked" : null;
    expect(await resumed.undo({ ...chat, requestId, refusal })).toMatchObject({
      state: "invalid", status: 403, error: "Access revoked",
    });
    expect(routines.listRoutines().map(r => r.botIds)).toEqual(action === "delete" ? [] : [["bot-a", "bot-c"]]);
    expect(await resumed.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()[0]?.botIds).toEqual(["bot-a", "bot-b"]);
  });

  it("checks every cloud desktop before resuming a group", async () => {
    const { routines, store } = targetedHarness();
    const checked: string[] = [];
    const service = new RoutineRequestService({
      routines, store,
      validateTarget: () => null,
      cloudReady: async (id) => {
        checked.push(id);
        return { ready: id !== "bot-b" };
      },
    });
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], runOn: "cloud", enabled: false,
      name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    await expect(service.propose({
      botId: "bot-a", threadId: "thread-a", proposal: { action: "resume", routineId: group.id },
    })).rejects.toMatchObject({ status: 409 });
    expect(checked).toEqual(["bot-a", "bot-b"]);
    expect(store.messagesFor("thread-a")).toHaveLength(0);
    expect(routines.listRoutines()[0]?.enabled).toBe(false);
  });

  it("does not publish a group card if access changes during the readiness check", async () => {
    const { routines, store } = targetedHarness();
    let allowed = true;
    const service = new RoutineRequestService({
      routines, store,
      validateTarget: () => allowed ? null : "Access revoked",
      cloudReady: async () => {
        allowed = false;
        return { ready: true };
      },
    });
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], runOn: "cloud", enabled: false,
      name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    await expect(service.propose({
      botId: "bot-a", threadId: "thread-a", proposal: { action: "resume", routineId: group.id },
    })).rejects.toMatchObject({ status: 403 });
    expect(store.messagesFor("thread-a")).toHaveLength(0);
    expect(routines.listRoutines()[0]?.enabled).toBe(false);
  });

  it("never recreates a restored group removed by an older reader before retry", async () => {
    const { routines, store, service, reload, pruneLikeOlderReader, file } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: { action: "delete", routineId: group.id } });
    vi.spyOn(store, "patchMessage").mockImplementationOnce(() => { throw new Error("card write failed"); });
    expect(() => service.undo({ ...chat, requestId })).toThrow("card write failed");
    const restoredId = routines.listRoutines()[0]!.id;
    pruneLikeOlderReader(true);
    const disk = JSON.parse(readFileSync(file, "utf8"));
    expect(disk.routines.map((item: { id: string }) => item.id)).toEqual([restoredId]);
    disk.routines = [];
    writeFileSync(file, JSON.stringify(disk));
    const resumed = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    resumed.undo({ ...chat, requestId });
    expect(reload().listRoutines()).toHaveLength(0);
  });

  it("keeps Undo when interrupted before saving the restored routine and downgraded", async () => {
    const { routines, store, service, reload, pruneLikeOlderReader, file } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: { action: "delete", routineId: group.id } });
    const path = file + ".group-undo";
    const [receipt] = JSON.parse(readFileSync(path, "utf8"));
    const staged = ".123.4c9daa7e-e9a6-4324-bbeb-a3c7023273f7.tmp";
    const pending = [{ ...receipt, restoredId: "not-saved" }];
    writeFileSync(file + staged, JSON.stringify({ routineRequestReceipts: pending, routines: [{ id: "not-saved" }] }), { mode: 0o600 });
    writeFileSync(path, JSON.stringify({ stable: [], pending, staged }));
    pruneLikeOlderReader();
    const resumed = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(reload().listRoutines().map(item => item.botIds)).toEqual([group.botIds]);
  });

  it("rejects a pending delete when the settled card timestamp differs", async () => {
    const { routines, store, service, reload, pruneLikeOlderReader } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: { action: "delete", routineId: group.id } });
    const message = store.messagesFor(chat.threadId)[0]!;
    const card = message.card!;
    store.patchMessage(chat.threadId, message.id, { card: { ...card, routineRequest: { ...card.routineRequest!, appliedAt: 123 } } });
    pruneLikeOlderReader(true);
    const resumed = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "invalid" });
    expect(reload().listRoutines()).toHaveLength(0);
  });

  it.each([false, true])("preserves private group Undo across an older reader pruning answered receipts (interrupted: %s)", async (interrupted) => {
    const { routines, store, service, reload, pruneLikeOlderReader } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "private-member"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: { action: "delete", routineId: group.id } });
    const card = store.messagesFor(chat.threadId)[0]?.card;
    expect(card?.answered).toBe("allow");
    expect(card?.routineRequest?.undo?.before).toBeUndefined();
    expect(JSON.stringify(card)).not.toContain("private-member");
    pruneLikeOlderReader(interrupted);
    const resumed = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(reload().listRoutines().map((routine) => routine.botIds)).toEqual([group.botIds]);
  });

  it.each([["throw", false], ["null", false], ["throw", true], ["null", true]] as const)("recovers group Undo when writing the original auto-applied marker fails with %s (interrupted: %s)", async (failure, interrupted) => {
    const { routines, store, service, reload, pruneLikeOlderReader } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const write = store.patchMessage.bind(store);
    const patch = vi.spyOn(store, "patchMessage").mockImplementation((thread, message, change) =>
      {
        if (!change.card.autoApplied) return write(thread, message, change);
        if (failure === "throw") throw new Error("Write failed");
        return null;
      });
    const { requestId } = await service.submit({ ...chat, proposal: { action: "delete", routineId: group.id } });
    if (!interrupted) {
      service.resolve({ ...chat, requestId, behavior: "allow" });
      expect(routines.routineRequestReceipt(requestId)).not.toBeNull();
    }
    patch.mockRestore();
    pruneLikeOlderReader(interrupted);
    expect(routines.listRoutines()).toHaveLength(0);
    const resumed = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(reload().listRoutines().map((routine) => routine.botIds)).toEqual([group.botIds]);
  });

  it.each(["update", "delete"] as const)("retains verified ownership after a failed %s marker and older reader pruning", async action => {
    const { routines, store, reload, pruneLikeOlderReader } = targetedHarness();
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const service = new RoutineRequestService({ store, routines, validateTarget: () => null, isOwnersRoutine: id => id === group.id });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const write = store.patchMessage.bind(store);
    const patch = vi.spyOn(store, "patchMessage").mockImplementation((thread, message, change) =>
      change.card.autoApplied ? null : write(thread, message, change));
    const proposal = { action, routineId: group.id, ...(action === "update" ? { changes: { name: "Renamed" } } : {}) };
    const { requestId } = await service.submit({ ...chat, proposal });
    patch.mockRestore();
    pruneLikeOlderReader(true);
    const resumed = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    const restoreGroupWriter = vi.fn();
    expect(resumed.undo({ ...chat, requestId, restoreGroupWriter })).toMatchObject({ state: "undone", ownersBefore: true });
    if (action === "delete") expect(restoreGroupWriter).toHaveBeenCalledWith(group.id, expect.any(String), true);
  });

  it.each(["stable", "pending", "edited"])("checks the restored group revision after Undo card write fails (%s)", async mode => {
    const { routines, store, reload, pruneLikeOlderReader } = targetedHarness();
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const service = new RoutineRequestService({ store, routines, validateTarget: () => null, isOwnersRoutine: id => id === group.id });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, outsideEdit: true, proposal: { action: "update", routineId: group.id, changes: { name: "Renamed" } } });
    vi.spyOn(store, "patchMessage").mockImplementationOnce(() => { throw new Error("card write failed"); });
    const firstWriter = vi.fn();
    expect(() => service.undo({ ...chat, requestId, restoreGroupWriter: firstWriter })).toThrow("card write failed");
    expect(firstWriter).toHaveBeenCalledWith(group.id, group.id, true, "outside");
    const restored = routines.routineById(group.id)!;
    expect(restored.name).toBe(group.name);
    if (mode === "edited") routines.update(group.id, { name: "Later edit" });
    pruneLikeOlderReader(mode === "pending");
    const restarted = reload();
    const resumed = new RoutineRequestService({ store, routines: restarted, validateTarget: () => null });
    const restoreGroupWriter = vi.fn();
    const result = resumed.undo({ ...chat, requestId, restoreGroupWriter });
    if (mode === "edited") {
      expect(result).toMatchObject({ state: "invalid", stale: true });
      expect(restoreGroupWriter).not.toHaveBeenCalled();
      expect(restarted.routineById(group.id)?.name).toBe("Later edit");
      return;
    }
    expect(result).toMatchObject({ state: "undone", ownersBefore: true });
    expect(restoreGroupWriter).toHaveBeenCalledWith(group.id, group.id, true, "retry");
    expect(restarted.routineById(group.id)?.updatedAt).toBe(restored.updatedAt);
  });

  it.each(["failed save", "later outside edit"])("retries group Undo after restart without confusing writer changes (%s)", async scenario => {
    const { routines, store, reload, file } = targetedHarness();
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const path = file + ".authors";
    const owner = "p_" + "a".repeat(22);
    const authors = createCloudRoutineAuthors(path);
    authors.restoreGroup(group.id, owner, group);
    const service = new RoutineRequestService({ store, routines, validateTarget: () => null, isOwnersRoutine: id => authors.authored(id, group) });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, outsideEdit: true, proposal: { action: "update", routineId: group.id, changes: { name: "Renamed" } } });
    authors.forget(group.id);
    authors.wrote(group.id, CLOUD_OUTSIDE_KEY);
    const restore = (manager: RoutineManager, records: typeof authors): NonNullable<Parameters<RoutineRequestService["undo"]>[0]["restoreGroupWriter"]> =>
      (previous, id, owned, mode) => records.restoreScheduleWriter(previous, id, manager.routineById(id), owner, owned, false, mode);
    const undo = () => service.undo({ ...chat, requestId, restoreGroupWriter: restore(routines, authors) });
    const incomplete = { state: "invalid", status: 409, error: expect.stringMatching(/^Undo incomplete.*owner.*save/) };
    if (scenario === "failed save") {
      renameSync(path, path + ".saved");
      mkdirSync(path);
      expect(undo()).toMatchObject(incomplete);
      rmSync(path, { recursive: true });
      renameSync(path + ".saved", path);
    } else {
      vi.spyOn(store, "patchMessage").mockImplementationOnce(() => { throw new Error("card write failed"); });
      expect(undo).toThrow("card write failed");
      expect(authors.writer(group.id)).toBe(owner);
      authors.forget(group.id);
      authors.wrote(group.id, CLOUD_OUTSIDE_KEY);
    }
    const restarted = reload();
    const records = createCloudRoutineAuthors(path);
    const resumed = new RoutineRequestService({ store, routines: restarted, validateTarget: () => null });
    const retry = () => resumed.undo({ ...chat, requestId, restoreGroupWriter: restore(restarted, records) });
    expect(retry()).toMatchObject(incomplete);
    expect(retry()).toMatchObject(incomplete);
    const persisted = createCloudRoutineAuthors(path);
    expect(persisted.writer(group.id)).toBe(CLOUD_OUTSIDE_KEY);
    expect(persisted.authored(group.id, group)).toBe(false);
    expect(restarted.routineRequestReceipt(requestId)).not.toBeNull();
    records.record(group.id, restarted.routineById(group.id)!);
    records.wrote(group.id, owner, true);
    expect(retry()).toMatchObject({ state: "undone" });
    expect(restarted.routineRequestReceipt(requestId)).toBeNull();
  });

  it("keeps group Undo retryable until writer storage succeeds", async () => {
    const { routines, store, service, reload } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: { action: "delete", routineId: group.id } });
    const restoreGroupWriter = vi.fn().mockImplementationOnce(() => { throw new Error("writer unavailable"); });
    expect(service.undo({ ...chat, requestId, restoreGroupWriter })).toMatchObject({ state: "invalid" });
    const restoredId = routines.listRoutines()[0]!.id;
    const resumed = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId, restoreGroupWriter })).toMatchObject({ state: "undone", restoredId });
    expect(restoreGroupWriter).toHaveBeenCalledTimes(2);
    expect(restoreGroupWriter).toHaveBeenLastCalledWith(group.id, restoredId, false);
    expect(reload().listRoutines().map(item => item.id)).toEqual([restoredId]);
  });

  it("rejects an edited group restoration on retry so the previous writer cannot replace its editor", async () => {
    const { routines, store, service, reload } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: { action: "delete", routineId: group.id } });
    vi.spyOn(store, "patchMessage").mockImplementationOnce(() => { throw new Error("card write failed"); });
    expect(() => service.undo({ ...chat, requestId })).toThrow("card write failed");
    const restoredId = routines.listRoutines()[0]!.id;
    const restarted = reload();
    expect(restarted.update(restoredId, { name: "Changed by another editor" })).toBeTruthy();
    const resumed = new RoutineRequestService({ store, routines: restarted, validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "invalid", status: 409, stale: true });
    expect(reload().listRoutines()).toMatchObject([{ id: restoredId, name: "Changed by another editor" }]);
  });

  it.each(["throw", "null"])("settles the same group restoration after Undo card write returns %s and restart", async (failure) => {
    const { routines, store, service, reload, pruneLikeOlderReader } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: { action: "delete", routineId: group.id } });
    const patch = vi.spyOn(store, "patchMessage");
    if (failure === "throw") {
      patch.mockImplementationOnce(() => { throw new Error("card write failed"); });
      expect(() => service.undo({ ...chat, requestId })).toThrow("card write failed");
    } else {
      patch.mockReturnValueOnce(null);
      expect(service.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    }
    const restoredId = routines.listRoutines()[0]!.id;
    pruneLikeOlderReader(failure === "throw");
    const restarted = reload();
    const resumed = new RoutineRequestService({ store, routines: restarted, validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "undone", restoredId });
    expect(reload().listRoutines().map((routine) => routine.id)).toEqual([restoredId]);
    expect(restarted.routineRequestReceipt(requestId)).toBeNull();
  });

  it("rechecks deleted members and restores the exact group without exposing IDs on the card", async () => {
    let allowed = true;
    const { routines, store, service, reload } = targetedHarness(() => allowed ? null : "Access revoked");
    const botIds = ["bot-a", "private-member-c", "private-member-b"];
    const group = routines.create({
      botId: "bot-a", botIds, name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    }, { action: "create", requestId: "group-create", messageId: "source-message", botId: "bot-a", threadId: "private-origin", fingerprintVersion: 1, fingerprint: "a".repeat(64) });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: { action: "delete", routineId: group.id } });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(JSON.stringify(store.messagesFor(chat.threadId))).not.toContain("private-member");
    expect(JSON.stringify(store.messagesFor(chat.threadId))).not.toContain("private-origin");
    const restarted = reload();
    let sourceAvailable = false;
    const resumed = new RoutineRequestService({
      canRestoreSource: (source, thread) => sourceAvailable && source === "private-origin" && thread === chat.threadId,
      routines: restarted, store, validateTarget: () => allowed ? null : "Access revoked",
    });
    expect(resumed.resolve({ ...chat, requestId, behavior: "allow" })).toMatchObject({ state: "already_settled" });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "invalid", status: 403 });
    expect(restarted.listRoutines()).toHaveLength(0);
    sourceAvailable = true;
    allowed = false;
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "invalid", status: 403 });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(restarted.listRoutines()).toHaveLength(0);
    allowed = true;
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(restarted.routineRequestReceipt(requestId)).toBeNull();
    expect(restarted.listRoutines().map((routine) => routine.botIds)).toEqual([botIds]);
    expect(restarted.listRoutines()[0]?.sourceThreadId).toBe("private-origin");
  });

  it.each(["delete", "update"] as const)("refuses group %s Undo without the private record", async (action) => {
    const { routines, service } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const proposal = action === "delete"
      ? { action, routineId: group.id }
      : { action, routineId: group.id, changes: { name: "New name" } };
    const { requestId } = await service.submit({ ...chat, proposal });
    const applied = structuredClone(routines.listRoutines());
    expect(routines.forgetRoutineRequestReceiptsForThread(chat.threadId)).toBe(1);
    expect(service.undo({ ...chat, requestId })).toMatchObject({ state: "invalid", stale: true });
    expect(routines.listRoutines()).toEqual(applied);
  });

  it.each([{ computer: "local" as const }, { useLentComputer: true as const }])(
    "does not extend computer access to a new member with %o", (access) => {
      const { routines, service } = targetedHarness(() => null);
      const group = routines.create({
        botId: "bot-a", botIds: ["bot-a", "bot-b"], ...access,
        name: "Group digest", prompt: "Summarize operations.",
        schedule: { type: "daily", time: "09:00", weekdays: [1] },
      });
      expect(group).toMatchObject(access);
      const update = (botIds: string[]) => service["targetRefusal"]("bot-a", {
        action: "update", routineId: group.id, expectedUpdatedAt: group.updatedAt, changes: { name: "Updated" }, botIds,
      });
      expect(update(["bot-a", "bot-b"])).toBeNull();
      expect(update(["bot-a"])).toBeNull();
      expect(update(["bot-a", "bot-c"])).toMatch(/computer/i);
    },
  );

  it.each(["create", "update"])("rejects a group script before saving a %s approval card", async (action) => {
    const { service, store, routines } = targetedHarness(() => null);
    const script = { code: "return { send: { prompt: 'Check the queue' } };" };
    const botIds = ["bot-a", "bot-b"];
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const proposal = action === "create"
      ? { ...createProposal({ script }), botIds }
      : {
          action: "update",
          routineId: routines.create({
            botId: chat.botId, botIds, name: "Group", prompt: "Check the queue",
            schedule: { type: "daily", time: "09:00", weekdays: [1] },
          }).id,
          changes: { script },
        };
    await expect(service.submit({ ...chat, proposal })).rejects.toThrow(/one bot/);
    expect(store.messagesFor(chat.threadId)).toHaveLength(0);
  });

  it("explains a denied group change in the conversation language", async () => {
    setConversationLanguage((id) => id === "thread-a" ? "de" : undefined);
    const { service } = targetedHarness(() => "unavailable");
    await expect(service.submit({
      botId: "bot-a", threadId: "thread-a", proposal: { ...createProposal(), botIds: ["bot-b"] },
    })).rejects.toThrow("Du kannst nicht mehr alle Bots in diesem Zeitplan verwalten.");
  });

  it("removes only the unwritten proposal after an append failure", async () => {
    const { service, store, file } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const proposal = { ...createProposal(), botIds: ["bot-b"] };
    const { requestId } = await service.propose({ ...chat, proposal });
    vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("Write failed"); });
    await expect(service.propose({ ...chat, proposal })).rejects.toThrow("Write failed");
    expect(readdirSync(proposalDirectory(file, chat.threadId))).toEqual([requestId]);
  });

  it("preserves private members when an append failure follows persistence", async () => {
    const { service, store, file } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const append = store.appendMessage.bind(store);
    vi.spyOn(store, "appendMessage").mockImplementationOnce((thread, message) => {
      append(thread, message);
      throw new Error("Notification failed");
    });
    await expect(service.propose({ ...chat, proposal: { ...createProposal(), botIds: ["bot-b"] } })).rejects.toThrow("Notification failed");
    expect(readdirSync(proposalDirectory(file, chat.threadId))).toEqual([store.messagesFor(chat.threadId)[0]?.card?.requestId]);
  });

  it.each(["create", "update"])("checks session access to private %s members", async action => {
    const { routines, service, store, file } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const proposal = action === "create"
      ? { ...createProposal(), botIds: ["bot-c"] }
      : { action: "update", routineId: routines.create({
          botId: chat.botId, botIds: ["bot-a", "bot-b"], name: "Group", prompt: "Check the queue",
          schedule: { type: "daily", time: "09:00", weekdays: [1] },
        }).id, changes: {}, botIds: ["bot-c"] };
    const { requestId } = await service.propose({ ...chat, proposal });
    const auth = { kind: "session", session: { id: "s1" } } as RequestAuth;
    let hidden = "bot-c";
    const host = createBotAccessHost({
      visibleFor: () => ({ level: (id: string) => id === hidden ? "none" : "edit" }) as VisibleSet,
      store: () => ({ messagesFor: () => store.messagesFor(chat.threadId), bot: () => undefined, botByThread: () => undefined }) as never,
      routines: () => routines, threadOwner: () => undefined, routineWriter: () => undefined,
    });
    const check = () => host.cardRefusal(auth, chat.threadId, requestId);
    expect(check()).toMatch(/every bot/);
    hidden = "";
    expect(check()).toBeNull();
    rmSync(join(proposalDirectory(file, chat.threadId), requestId));
    expect(check()).toMatch(/every bot/);
    expect(host.cardRefusal(auth, chat.threadId, requestId, "deny")).toBeNull();
  });

  it("preserves pending Undo while private proposal storage is unavailable across another group change", async () => {
    const { routines, service, store, reload, file, pruneLikeOlderReader } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const make = () => routines.create({ botId: "bot-a", botIds: ["bot-a", "bot-b"], name: "Digest",
      prompt: "Summarize operations.", schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    const first = make(), second = make();
    const { requestId } = await service.submit({ ...chat, proposal: {
      action: "update", routineId: first.id, changes: {}, botIds: ["bot-c"],
    } });
    pruneLikeOlderReader(true);
    const path = join(proposalDirectory(file, chat.threadId), requestId);
    renameSync(path, path + ".saved");
    const manager = reload();
    const resumed = new RoutineRequestService({ store, routines: manager, validateTarget: () => null });
    expect(manager.routineRequestReceipt(requestId)).toBeNull();
    await resumed.submit({ ...chat, proposal: { action: "delete", routineId: second.id } });
    expect(reload().routineRequestReceipt(requestId)).toBeNull();
    renameSync(path + ".saved", path);
    const recovered = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    expect(recovered.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(reload().routineById(first.id)?.botIds).toEqual(first.botIds);
  });

  it.each(["missing", "damaged", "intact"])("reopens a private pending proposal after restart with %s membership", async state => {
    const { service, store, reload, file } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.propose({ ...chat, proposal: { ...createProposal(), botIds: ["bot-b"] } });
    expect(JSON.stringify(store.messagesFor(chat.threadId))).not.toContain("bot-b");
    const path = join(proposalDirectory(file, chat.threadId), requestId);
    if (state === "missing") rmSync(path);
    if (state === "damaged") writeFileSync(path, JSON.stringify(["bot-a", "other"]));
    const routines = reload();
    const resumed = new RoutineRequestService({ routines, store, validateTarget: () => null });
    const result = resumed.resolve({ ...chat, requestId, behavior: "allow" });
    if (state === "intact") {
      expect(result.state).toBe("applied");
      expect(routines.listRoutines()[0]?.botIds).toEqual(["bot-a", "bot-b"]);
    } else {
      expect(result.state).toBe("invalid");
      expect(routines.listRoutines()).toHaveLength(0);
    }
    expect(JSON.stringify(store.messagesFor(chat.threadId))).not.toContain("bot-b");
  });

  it("retains group Undo if the private proposal is temporarily unavailable after commit", async () => {
    const { routines, service, store, reload, file } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const group = routines.create({
      botId: chat.botId, botIds: ["bot-a", "bot-b"], name: "Group", prompt: "Check the queue",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const patch = vi.spyOn(store, "patchMessage").mockReturnValue(null);
    const { requestId } = await service.submit({
      ...chat, proposal: { action: "update", routineId: group.id, changes: {}, botIds: ["bot-a", "bot-c"] },
    });
    patch.mockRestore();
    const path = join(proposalDirectory(file, chat.threadId), requestId);
    const saved = readFileSync(path);
    rmSync(path);
    const retry = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    retry.resolve({ ...chat, requestId, behavior: "allow" });
    expect(reload().routineRequestReceipt(requestId)).not.toBeNull();
    writeFileSync(path, saved);
    const resumed = new RoutineRequestService({ store, routines: reload(), validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(reload().listRoutines()[0]?.botIds).toEqual(group.botIds);
    expect(JSON.stringify(store.messagesFor(chat.threadId))).not.toContain("bot-c");
  });

  it("removes private proposal data only for the deleted conversation, even without receipts", async () => {
    const { service, reload, file } = targetedHarness(() => null);
    const submit = (threadId: string) => service.propose({
      botId: "bot-a", threadId, proposal: { ...createProposal(), botIds: ["bot-b"] },
    });
    const first = await submit("thread-a");
    const second = await submit("thread-b");
    reload().forgetRoutineRequestReceiptsForThread("thread-a");
    expect(existsSync(join(proposalDirectory(file, "thread-a"), first.requestId))).toBe(false);
    expect(existsSync(join(proposalDirectory(file, "thread-b"), second.requestId))).toBe(true);
  });

  it.each([false, true])("recovers a failed group creation marker and guards later edits (edited=%s)", async edited => {
    const { service, store, reload } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const write = store.patchMessage.bind(store);
    const patch = vi.spyOn(store, "patchMessage").mockImplementation((thread, message, change) =>
      change.card.autoApplied ? null : write(thread, message, change));
    const { requestId } = await service.submit({ ...chat, proposal: { ...createProposal(), botIds: ["bot-b"] } });
    patch.mockRestore();
    const restarted = reload();
    expect(restarted.listRoutines()).toHaveLength(1);
    reconcileGroupCards(store, restarted);
    if (edited) restarted.update(restarted.listRoutines()[0]!.id, { name: "Changed after creation" });
    const resumed = new RoutineRequestService({ store, routines: restarted, validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject(edited ? { state: "invalid", stale: true } : { state: "undone" });
    expect(reload().listRoutines()).toHaveLength(edited ? 1 : 0);
  });

  it("creates a group using fresh conversations and undoes it after restart", async () => {
    const { service, store, reload } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const proposal = createProposal();
    if (proposal.action !== "create") throw new Error("expected create");
    const { requestId } = await service.submit({ ...chat, proposal: { ...proposal, botIds: ["bot-b"] } });
    expect(JSON.stringify(store.messagesFor(chat.threadId))).not.toContain("bot-b");
    const restarted = reload();
    expect(restarted.listRoutines()[0]?.botIds).toEqual(["bot-a", "bot-b"]);
    expect(restarted.listRoutines()[0]?.sameConversation).toBeFalsy();
    const resumed = new RoutineRequestService({ routines: restarted, store, validateTarget: () => null });
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(restarted.listRoutines()).toHaveLength(0);
  });

  it.each([
    { before: ["bot-a"], after: ["bot-a", "bot-b"] },
    { before: ["bot-a", "bot-b"], after: ["bot-a"] },
    { before: ["bot-a", "bot-b"], after: ["bot-a", "bot-c"] },
  ])("persists membership from $before to $after with the previous members for Undo", async ({ before, after }) => {
    const { routines, service, store, reload, pruneLikeOlderReader } = targetedHarness(() => null);
    const group = routines.create({
      botId: "bot-a", botIds: before, name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({
      ...chat, proposal: { action: "update", routineId: group.id, changes: {}, botIds: after },
    });
    if (after.includes("bot-c")) pruneLikeOlderReader(true);
    const restarted = reload();
    for (const id of after.slice(1)) expect(JSON.stringify(store.messagesFor(chat.threadId))).not.toContain(id);
    expect(restarted.listRoutines()[0]?.botIds ?? ["bot-a"]).toEqual(after);
    expect(restarted.listRoutines()[0]?.sameConversation).toBeFalsy();
    let allowed = false;
    const resumed = new RoutineRequestService({ routines: restarted, store, validateTarget: () => allowed ? null : "Access revoked" });
    expect(restarted.routineRequestReceipt(requestId)?.previousBotIds).toEqual(before);
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "invalid", status: 403 });
    expect(restarted.listRoutines()[0]?.botIds ?? ["bot-a"]).toEqual(after);
    allowed = true;
    expect(resumed.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(restarted.listRoutines()[0]?.botIds ?? ["bot-a"]).toEqual(before);
    expect(Boolean(restarted.listRoutines()[0]?.sameConversation)).toBe(before.length === 1);
    expect(restarted.routineRequestReceipt(requestId)).toBeNull();
  });

  it.each([{ checks: ["mail" as const] }, { deliver: "brief" as const }, { target: "room-message" as const, groupId: "room" }])(
    "rejects inherited group restrictions before saving a card: %j", async settings => {
      const { routines, service, store } = targetedHarness(() => null);
      const chat = { botId: "bot-a", threadId: "thread-a" };
      const { id } = routines.create({
        botId: chat.botId, name: "Digest", prompt: "Summarize operations.",
        schedule: { type: "daily", time: "09:00", weekdays: [1] }, ...settings,
      });
      await expect(service.submit({ ...chat, proposal: {
        action: "update", routineId: id, changes: {}, botIds: ["bot-b"],
      } })).rejects.toThrow();
      expect(store.messagesFor(chat.threadId)).toHaveLength(0);
      await service.submit({ ...chat, proposal: {
        action: "update", routineId: id, changes: { name: "New digest" }, botIds: [chat.botId],
      } });
      expect(routines.listRoutines()[0]?.name).toBe("New digest");
    },
  );

  it("rejects group limit resets before saving a card", async () => {
    const { routines, service, store } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const schedule = { type: "limit_reset", engine: "claude", repeat: "once" } as const;
    const proposal = createProposal({ schedule });
    const { id } = routines.create({ botId: "bot-a", name: "Digest", prompt: "Summarize operations.", schedule });
    await expect(service.submit({ ...chat, proposal: { ...proposal, botIds: ["bot-b"] } })).rejects.toThrow();
    await expect(service.submit({ ...chat, proposal: {
      action: "update", routineId: id, changes: {}, botIds: ["bot-b"],
    } })).rejects.toThrow();
    expect(store.messagesFor(chat.threadId)).toHaveLength(0);
  });

  it("rejects explicit shared conversations for groups before saving a card", async () => {
    const { routines, service, store } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const proposal = createProposal({ sameConversation: true });
    const { id } = routines.create({ botId: "bot-a", name: "Digest", prompt: "Summarize operations.", schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    await expect(service.submit({ ...chat, proposal: { ...proposal, botIds: ["bot-b"] } })).rejects.toThrow();
    await expect(service.submit({ ...chat, proposal: {
      action: "update", routineId: id, changes: { sameConversation: true }, botIds: ["bot-b"],
    } })).rejects.toThrow();
    expect(store.messagesFor(chat.threadId)).toHaveLength(0);
  });

  it("keeps a schedule expanded to a group when the original create card is undone", async () => {
    const { routines, service } = targetedHarness(() => null);
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: createProposal() });
    const id = routines.listRoutines()[0]!.id;
    const botIds = ["bot-a", "bot-b"];
    routines.update(id, { botIds, sameConversation: false });
    expect(routines.listRoutines()[0]?.botIds).toEqual(botIds);
    expect(service.undo({ ...chat, requestId })).toMatchObject({ state: "invalid", stale: true });
    expect(routines.listRoutines()[0]?.botIds).toEqual(botIds);
  });

  it("does not undo a group pause after access to a member is revoked", async () => {
    let allowed = true;
    const { routines, service } = targetedHarness(() => allowed ? null : "Access revoked");
    const group = routines.create({
      botId: "bot-a", botIds: ["bot-a", "bot-b"],
      name: "Group digest", prompt: "Summarize operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const chat = { botId: "bot-a", threadId: "thread-a" };
    const { requestId } = await service.submit({ ...chat, proposal: { action: "pause", routineId: group.id } });
    allowed = false;
    expect(service.undo({ ...chat, requestId })).toMatchObject({ state: "invalid", status: 403 });
    expect(routines.listRoutines()[0]?.enabled).toBe(false);
    allowed = true;
    expect(service.undo({ ...chat, requestId })).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()[0]?.enabled).toBe(true);
  });

  it("manages the named bot's routine, not the proposer's", async () => {
    const { routines, service, store } = targetedHarness();
    const peerRoutine = routines.create({
      botId: forOps.forBot.botId,
      name: "Ops digest",
      prompt: "Summarize the section's operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const ownRoutine = routines.create({
      botId: "bot-a",
      name: "Own digest",
      prompt: "Summarize my own work.",
      schedule: { type: "daily", time: "10:00", weekdays: [2] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: peerRoutine.id, forBot: forOps.forBot },
    });
    const card = store.messagesFor("thread-a")[0]?.card;
    expect(card?.title).toContain("for @Ops");
    expect(card?.routineRequest?.operation).toMatchObject({ action: "pause", forBot: forOps.forBot });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied", action: "pause" });
    expect(routines.listRoutines().find((routine) => routine.id === peerRoutine.id))
      .toMatchObject({ botId: forOps.forBot.botId, enabled: false });
    expect(routines.listRoutines().find((routine) => routine.id === ownRoutine.id)?.enabled).toBe(true);

    const updated = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: {
        action: "update",
        routineId: peerRoutine.id,
        changes: { name: "Renamed ops digest" },
        forBot: forOps.forBot,
      },
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: updated.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied", action: "update", resultId: peerRoutine.id });
    expect(routines.listRoutines().find((routine) => routine.id === peerRoutine.id)?.name)
      .toBe("Renamed ops digest");
  });

  it("scopes a targeted action's routine lookup to the named bot", async () => {
    const { routines, service } = targetedHarness();
    const ownRoutine = routines.create({
      botId: "bot-a",
      name: "Own digest",
      prompt: "Summarize my own work.",
      schedule: { type: "daily", time: "10:00", weekdays: [2] },
    });
    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: ownRoutine.id, forBot: forOps.forBot },
    })).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a targeted manage action at propose time when the target fails authorization", async () => {
    const { routines, service, store } = targetedHarness(() => "@Ops belongs to a different section");
    const peerRoutine = routines.create({
      botId: forOps.forBot.botId,
      name: "Ops digest",
      prompt: "Summarize the section's operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: peerRoutine.id, forBot: forOps.forBot },
    })).rejects.toMatchObject({ message: "@Ops belongs to a different section", status: 403 });
    expect(store.messagesFor("thread-a")).toHaveLength(0);
    expect(routines.listRoutines()).toHaveLength(1);
  });

  it("re-checks a targeted manage action at confirm time without touching the routine", async () => {
    let reachable = true;
    const { routines, service, store } = targetedHarness(() => (reachable ? null : "@Ops is no longer in this section"));
    const peerRoutine = routines.create({
      botId: forOps.forBot.botId,
      name: "Ops digest",
      prompt: "Summarize the section's operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: peerRoutine.id, forBot: forOps.forBot },
    });
    reachable = false;
    const result = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    });
    expect(result).toMatchObject({ claimed: true, state: "invalid", status: 404 });
    expect(routines.listRoutines().find((routine) => routine.id === peerRoutine.id)?.enabled).toBe(true);
    expect(store.messagesFor("thread-a")[0]?.card)
      .toMatchObject({ expired: true, held: expect.stringMatching(/no longer in this section/) });
  });

  it("expires a targeted manage action when the target's routine changes under it", async () => {
    const { routines, service } = targetedHarness();
    const peerRoutine = routines.create({
      botId: forOps.forBot.botId,
      name: "Ops digest",
      prompt: "Summarize the section's operations.",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: peerRoutine.id, forBot: forOps.forBot },
    });
    routines.update(peerRoutine.id, { name: "Renamed under the card" });
    const result = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    });
    expect(result).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines().find((routine) => routine.id === peerRoutine.id)).toMatchObject({ enabled: true });
  });
});

describe("consequenceLine", () => {
  it("uses singular wording for one run a day and one day a week", () => {
    expect(consequenceLine({ type: "interval", everyMinutes: 1440 })).toBe(
      "Will run about once a day; each run starts a fresh session.",
    );
    expect(consequenceLine({ type: "daily", time: "09:00", weekdays: [1] })).toBe(
      "Will run one day a week; each run starts a fresh session.",
    );
    expect(consequenceLine({ type: "daily", time: "09:00", weekdays: [1, 3] })).toBe(
      "Will run 2 days a week; each run starts a fresh session.",
    );
    expect(consequenceLine({ type: "once", at: 0 })).toBe("Will run once; that run starts a fresh session.");
  });

  it("says a one-time run continues the conversation when it keeps one", () => {
    expect(consequenceLine({ type: "once", at: 0 }, false, true)).toBe(
      "Will run once; each run continues the previous run's conversation.",
    );
  });
});

describe("a bot's own routine changes", () => {
  const rule: DirectApplyCheck = (botId, threadId, targetBotId) => directApply({
    fullAccess: threadId === "full-thread", botId, targetBotId, blocked: threadId === "guest-thread",
  });
  const own = () => harness(undefined, undefined, undefined, rule);
  const openCards = (store: { messagesFor(threadId: string): RoutineRequestMessage[] }, threadId: string) =>
    store.messagesFor(threadId).filter((message) => message.card && !message.card.answered && !message.card.dismissed);
  const undo = (service: RoutineRequestService, requestId: string, threadId = "ask-thread") =>
    service.undo({ botId: "bot-a", threadId, requestId });

  it("creates, updates, pauses, resumes and deletes its own routine at Ask with no open card", async () => {
    const { service, routines, store } = own();
    const submit = (proposal: RoutineProposalInput) => service.submit({ botId: "bot-a", threadId: "ask-thread", proposal });
    const created = await submit(createProposal());
    expect(created).toMatchObject({ state: "applied", appliedBy: "self", result: { action: "create" } });
    const routineId = created.result!.resultId;
    expect(await submit({ action: "update", routineId, changes: { name: "Renamed brief" } })).toMatchObject({ state: "applied", appliedBy: "self" });
    expect(routines.listRoutines()[0]?.name).toBe("Renamed brief");
    expect(await submit({ action: "pause", routineId })).toMatchObject({ state: "applied" });
    expect(await submit({ action: "resume", routineId })).toMatchObject({ state: "applied" });
    expect(await submit({ action: "delete", routineId })).toMatchObject({ state: "applied" });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(openCards(store, "ask-thread")).toHaveLength(0);
    const cards = store.messagesFor("ask-thread").map((message) => message.card!);
    expect(cards).toHaveLength(5);
    expect(cards.every((card) => card.autoApplied && card.answered === "allow" && card.options.length === 0)).toBe(true);
    expect(cards[0]!.routineRequest?.undo).toMatchObject({ name: "Morning brief", schedule: { type: "daily" } });
    expect(cards[1]!.routineRequest?.undo).toMatchObject({ name: "Renamed brief", before: { name: "Morning brief" } });
  });

  it("applies another bot's routine at Ask, and in a guest-driven turn, with no card left open", async () => {
    const { service, routines, store } = own();
    const proposal = createProposal();
    if (proposal.action !== "create") throw new Error("Expected create");
    expect(await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { ...proposal, forBot: { botId: "bot-b", name: "Peer" } } }))
      .toMatchObject({ state: "applied", result: { action: "create" } });
    expect(await service.submit({ botId: "bot-a", threadId: "guest-thread", proposal: createProposal({ instructions: "A guest's request." }) }))
      .toMatchObject({ state: "applied" });
    expect(routines.listRoutines().map((routine) => routine.botId).sort()).toEqual(["bot-a", "bot-b"]);
    expect(openCards(store, "ask-thread")).toHaveLength(0);
    expect(openCards(store, "guest-thread")).toHaveLength(0);
    const peers = routines.create({ botId: "bot-b", name: "Peer digest", prompt: "Digest.", schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    expect(await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action: "pause", routineId: peers.id, forBot: { botId: "bot-b", name: "Peer" } } }))
      .toMatchObject({ state: "applied" });
    expect(routines.listRoutines().find((routine) => routine.id === peers.id)?.enabled).toBe(false);
  });

  it("has no cap: a bot's 21st enabled routine and a resume past 20 apply like any other", async () => {
    const { service, routines, store } = own();
    const daily = { type: "daily" as const, time: "09:00", weekdays: [1] };
    for (let index = 0; index < 20; index += 1) routines.create({ botId: "bot-a", name: `Own ${index}`, prompt: `Own ${index}.`, schedule: daily });
    const paused = routines.create({ botId: "bot-a", name: "Paused", prompt: "Paused task.", enabled: false, schedule: daily });
    expect(await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: createProposal({ instructions: "The 21st." }) }))
      .toMatchObject({ state: "applied", appliedBy: "self" });
    expect(await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action: "resume", routineId: paused.id } }))
      .toMatchObject({ state: "applied" });
    expect(routines.listRoutines().filter((routine) => routine.enabled)).toHaveLength(22);
    expect(openCards(store, "ask-thread")).toHaveLength(0);
  });

  it("never asks the open-card budget, since no change leaves a card open", async () => {
    const canPersist = vi.fn((_botId: string, _threadId: string, opensCard: boolean) =>
      opensCard ? { ok: false as const, status: 429, error: "confirm or cancel an existing proposal first" } : { ok: true as const });
    const { service, routines } = harness(undefined, undefined, canPersist, rule);
    for (let index = 0; index < 20; index += 1) {
      routines.create({ botId: "bot-a", name: `Routine ${index}`, prompt: `Task ${index}.`, schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    }
    expect(await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: createProposal({ instructions: "Past twenty." }) }))
      .toMatchObject({ state: "applied" });
    expect(canPersist.mock.calls.every(([, , opensCard]) => opensCard === false)).toBe(true);
  });

  it("logs a self-applied routine as the bot's own even if receipt settlement fails", async () => {
    const { service, store } = own();
    const created = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: createProposal() });
    vi.spyOn(store, "patchMessage").mockImplementation(() => { throw new Error("receipt write failed"); });
    const run = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action: "run_now", routineId: created.result!.resultId } });
    expect(run).toMatchObject({ state: "applied", appliedBy: "self", result: { settlementPending: true } });
  });

  it("undoes run on startup: an update switches it back off, a delete restores it", async () => {
    const { service, routines } = own();
    const submit = (proposal: RoutineProposalInput) => service.submit({ botId: "bot-a", threadId: "ask-thread", proposal });
    const routineId = (await submit(createProposal())).result!.resultId;
    const switchedOn = await submit({ action: "update", routineId, changes: { runOnStartup: true } });
    expect(routines.listRoutines()[0]?.runOnStartup).toBe(true);
    expect(undo(service, switchedOn.requestId)).toMatchObject({ state: "undone", action: "update" });
    expect(routines.listRoutines()[0]?.runOnStartup).toBeUndefined();

    const marked = (await submit(createProposal({ instructions: "Start with the app.", runOnStartup: true }))).result!.resultId;
    const deleted = await submit({ action: "delete", routineId: marked });
    expect(undo(service, deleted.requestId)).toMatchObject({ state: "undone", action: "delete" });
    expect(routines.listRoutines().find((routine) => routine.prompt === "Start with the app.")?.runOnStartup).toBe(true);
  });

  it("keeps the person's push line through a bot's update and an undone delete, and no bot can write it", async () => {
    const { service, routines } = own();
    const submit = (proposal: RoutineProposalInput) => service.submit({ botId: "bot-a", threadId: "ask-thread", proposal });
    const routineId = (await submit(createProposal())).result!.resultId;
    routines.update(routineId, { pushLine: "Morning brief is ready" });
    const renamed = await submit({ action: "update", routineId, changes: { name: "Renamed" } });
    expect(routines.listRoutines()[0]).toMatchObject({ name: "Renamed", pushLine: "Morning brief is ready" });
    undo(service, renamed.requestId);
    expect(routines.listRoutines()[0]?.pushLine).toBe("Morning brief is ready");
    const deleted = await submit({ action: "delete", routineId });
    expect(routines.listRoutines()).toEqual([]);
    expect(undo(service, deleted.requestId)).toMatchObject({ state: "undone", action: "delete" });
    expect(routines.listRoutines()[0]?.pushLine).toBe("Morning brief is ready");
    const sneaked = { action: "update", routineId: routines.listRoutines()[0]!.id, changes: { name: "Again", pushLine: "Bot words" } } as RoutineProposalInput;
    await submit(sneaked).catch(() => undefined);
    expect(routines.listRoutines()[0]?.pushLine).toBe("Morning brief is ready");
  });

  it("can undo an update of a routine whose push line looks like a secret, and keeps the line", async () => {
    const { service, routines } = own();
    const submit = (proposal: RoutineProposalInput) => service.submit({ botId: "bot-a", threadId: "ask-thread", proposal });
    const routineId = (await submit(createProposal())).result!.resultId;
    const { name } = routines.listRoutines()[0]!;
    const pushLine = "Key sk-proj-abcdefghijklmnopqrstuv is ready";
    routines.update(routineId, { pushLine });
    const renamed = await submit({ action: "update", routineId, changes: { name: "Renamed" } });
    expect(undo(service, renamed.requestId)).toMatchObject({ state: "undone", action: "update" });
    expect(routines.listRoutines()[0]).toMatchObject({ name, pushLine });
  });

  it.each([
    ["pause", false], ["pause", true], ["resume", false], ["resume", true],
  ] as const)("restores the previous enabled state after %s from %s", async (action, enabled) => {
    const { service, routines, clock } = own();
    const saved = routines.create({ botId: "bot-a", name: "Status fixture", prompt: "Check the queue.", enabled,
      schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    clock.now += 1_000;
    const applied = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action, routineId: saved.id } });
    expect(routines.listRoutines()[0]?.enabled).toBe(action === "resume");
    expect(undo(service, applied.requestId)).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()[0]?.enabled).toBe(enabled);
  });

  it.each(["pause", "resume"] as const)("undoes an unchanged %s without disclosing instructions or losing attachments", async (action) => {
    const { service, routines, store, clock } = own();
    const enabled = action === "resume";
    const prompt = "Use token=fixture-private-value.";
    const attachments = [{ id: "context", name: "Context", path: "/fixture/context.txt", kind: "file" as const, size: 20 }];
    const saved = routines.create({ botId: "bot-a", name: "Private status fixture", prompt, enabled, attachments,
      schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    clock.now += 1_000;
    const applied = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action, routineId: saved.id } });
    const receipt = store.messagesFor("ask-thread")[0]!.card!;
    expect(JSON.stringify(receipt)).not.toContain("fixture-private-value");
    expect(undo(service, applied.requestId)).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()[0]).toMatchObject({ enabled, prompt, attachments });
  });

  it.each(["pause", "resume"] as const)("still undoes a legacy %s receipt without a before snapshot", async (action) => {
    const { service, routines, store, clock } = own();
    const enabled = action === "pause";
    const saved = routines.create({ botId: "bot-a", name: "Legacy status fixture", prompt: "Check the queue.", enabled,
      schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    clock.now += 1_000;
    const applied = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action, routineId: saved.id } });
    delete store.messagesFor("ask-thread")[0]!.card!.routineRequest!.undo!.before;
    expect(undo(service, applied.requestId)).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()[0]?.enabled).toBe(enabled);
  });

  it.each([
    ["pause", "name"], ["resume", "name"], ["pause", "prompt"], ["resume", "prompt"],
  ] as const)("keeps %s Undo valid when redacting a maximum-length %s", async (action, field) => {
    const { service, routines, store, clock } = own();
    const name = field === "name" ? `${"x".repeat(65)} token=12345678` : "Status fixture";
    const prompt = field === "prompt" ? `${"x".repeat(19_985)} token=12345678` : "Check the queue.";
    const enabled = action === "resume";
    const saved = routines.create({ botId: "bot-a", name, prompt, enabled,
      schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    clock.now += 1_000;
    const applied = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action, routineId: saved.id } });
    const receipt = JSON.parse(JSON.stringify(store.messagesFor("ask-thread")[0]!.card!.routineRequest));
    expect(routineRequestCardDataSchema.safeParse(receipt).success).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain("12345678");
    expect(receipt.undo.before.enabled).toBe(enabled);
    expect(undo(service, applied.requestId)).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()[0]).toMatchObject({ name, prompt, enabled });
  });

  it.each(["pause", "resume"] as const)("restores %s state without changing a fractional once timestamp", async (action) => {
    const { service, routines, store, clock } = own();
    const enabled = action === "resume";
    const schedule = { type: "once" as const, at: clock.now + 60_000.5 };
    const saved = routines.create({ botId: "bot-a", name: "Fractional time", prompt: "Check the queue.", enabled, schedule });
    clock.now += 1_000;
    const applied = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action, routineId: saved.id } });
    const receipt = JSON.parse(JSON.stringify(store.messagesFor("ask-thread")[0]!.card!.routineRequest));
    expect(routineRequestCardDataSchema.safeParse(receipt).success).toBe(true);
    expect(receipt.undo.before.enabled).toBe(enabled);
    expect(undo(service, applied.requestId)).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()[0]).toMatchObject({ enabled, schedule });
  });

  it("undoes each kind of change once, and refuses a run or a stale change", async () => {
    const { service, routines, store, clock } = own();
    const submit = (proposal: RoutineProposalInput) => service.submit({ botId: "bot-a", threadId: "ask-thread", proposal });
    const created = await submit(createProposal());
    const routineId = created.result!.resultId;

    const updated = await submit({ action: "update", routineId, changes: { name: "Renamed", schedule: { type: "interval", everyMinutes: 60 } } });
    expect(undo(service, updated.requestId)).toMatchObject({ state: "undone", action: "update", routineId });
    expect(routines.listRoutines()[0]).toMatchObject({ name: "Morning brief", schedule: { type: "daily", time: "09:00", weekdays: [1, 3] } });
    expect(undo(service, updated.requestId)).toMatchObject({ state: "already_undone" });

    const paused = await submit({ action: "pause", routineId });
    expect(undo(service, paused.requestId)).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()[0]?.enabled).toBe(true);
    const pausedAgain = await submit({ action: "pause", routineId });
    const resumed = await submit({ action: "resume", routineId });
    expect(undo(service, resumed.requestId)).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()[0]?.enabled).toBe(false);
    expect(undo(service, pausedAgain.requestId)).toMatchObject({ state: "invalid", stale: true, error: "Changed since, so it can't be undone here." });
    await submit({ action: "resume", routineId });

    const run = await submit({ action: "run_now", routineId });
    expect(run).toMatchObject({ state: "applied", appliedBy: "self", result: { action: "run_now" } });
    expect(openCards(store, "ask-thread")).toHaveLength(0);
    expect(routines.listRuns()).toHaveLength(1);
    expect(undo(service, run.requestId)).toMatchObject({ state: "invalid", status: 409 });

    const stale = await submit({ action: "update", routineId, changes: { name: "Bot's name" } });
    clock.now += 1_000;
    routines.update(routineId, { name: "Person's name" });
    expect(undo(service, stale.requestId)).toMatchObject({ state: "invalid", stale: true });
    expect(routines.listRoutines()[0]?.name).toBe("Person's name");
    expect(store.messagesFor("ask-thread").find((message) => message.card?.requestId === stale.requestId)?.card?.undone).toBeUndefined();

    const deleted = await submit({ action: "delete", routineId });
    expect(routines.listRoutines()).toHaveLength(0);
    const restored = undo(service, deleted.requestId);
    expect(restored).toMatchObject({ state: "undone", action: "delete", restoredId: expect.any(String) });
    expect(routines.listRoutines()).toEqual([expect.objectContaining({ name: "Person's name", prompt: "Summarize the overnight support queue.", botId: "bot-a", enabled: true })]);

    expect(undo(service, created.requestId)).toMatchObject({ state: "invalid", stale: true });
    expect(routines.listRoutines()).toHaveLength(1);
    const second = await submit(createProposal({ instructions: "A second routine." }));
    expect(undo(service, second.requestId)).toMatchObject({ state: "undone" });
    expect(routines.listRoutines().some((routine) => routine.id === second.result!.resultId)).toBe(false);
    expect(store.messagesFor("ask-thread").find((message) => message.card?.requestId === second.requestId)?.card).toMatchObject({ undone: true });
  });

  it("counts a room goal the bot leads as its own", async () => {
    const { service, routines } = own();
    const goal = routines.create({ botId: "bot-a", target: "room-goal", groupId: "room-a", name: "Room goal", prompt: "Plan the week.", schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    const paused = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action: "pause", routineId: goal.id } });
    expect(paused).toMatchObject({ state: "applied", appliedBy: "self" });
    const deleted = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: { action: "delete", routineId: goal.id } });
    expect(undo(service, deleted.requestId)).toMatchObject({ state: "undone" });
    expect(routines.listRoutines()).toEqual([expect.objectContaining({ target: "room-goal", groupId: "room-a", enabled: false, name: "Room goal" })]);
  });

  it("does not undo a change a person confirmed, or from another conversation", async () => {
    const { service } = own();
    const proposed = await service.propose({ botId: "bot-a", threadId: "ask-thread", proposal: createProposal() });
    service.resolve({ botId: "bot-a", threadId: "ask-thread", requestId: proposed.requestId, behavior: "allow" });
    expect(undo(service, proposed.requestId)).toMatchObject({ state: "invalid", status: 409 });
    const applied = await service.submit({ botId: "bot-a", threadId: "ask-thread", proposal: createProposal({ instructions: "Another." }) });
    expect(service.undo({ botId: "bot-b", threadId: "ask-thread", requestId: applied.requestId })).toMatchObject({ state: "invalid", status: 403 });
    expect(undo(service, "missing")).toEqual({ claimed: false });
  });
});
