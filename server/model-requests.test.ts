import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { ModelRequestService, type ModelRequestStore, type OptionCardLike } from "./model-requests.ts";
import type { ModelSelection } from "../shared/wire.ts";
import type { BotRecord, TaskRecord } from "./store.ts";
import { appliesNow, type DirectApplyCheck } from "./direct-apply.ts";

interface StoredMessage {
  id: string;
  card?: OptionCardLike;
}

class MemoryStore implements ModelRequestStore {
  readonly bots = new Map<string, BotRecord>();
  readonly threads = new Map<string, StoredMessage[]>();
  readonly applied: Array<{ id: string; selection: ModelSelection }> = [];
  private sequence = 0;

  bot(id: string): BotRecord | undefined {
    return this.bots.get(id);
  }

  messagesFor(threadId: string): StoredMessage[] {
    return this.threads.get(threadId) ?? [];
  }

  appendMessage(
    threadId: string,
    message: { role: "bot"; kind: "options"; card: OptionCardLike; from?: { botId: string; name: string; color: string } },
  ): StoredMessage {
    const stored: StoredMessage = { id: "message-" + ++this.sequence, card: message.card };
    const messages = this.threads.get(threadId) ?? [];
    messages.push(stored);
    this.threads.set(threadId, messages);
    return stored;
  }

  patchMessage(threadId: string, messageId: string, patch: { card: OptionCardLike }): StoredMessage | null {
    const message = this.messagesFor(threadId).find((candidate) => candidate.id === messageId);
    if (!message) return null;
    message.card = patch.card;
    return message;
  }

  applyModelDefault(id: string, selection: ModelSelection): BotRecord | null {
    const bot = this.bots.get(id);
    if (!bot) return null;
    this.applied.push({ id, selection: structuredClone(selection) });
    bot.modelSelection = structuredClone(selection);
    return bot;
  }

  taskByThread(botId: string, threadId: string): TaskRecord | undefined {
    return this.bots.get(botId)?.tasks?.find((task) => task.threadId === threadId);
  }

  projectBotForTask(botId: string, threadId: string): BotRecord | null {
    const bot = this.bots.get(botId);
    const task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    return { ...bot, threadId, modelSelection: structuredClone(task.modelSelection ?? bot.modelSelection) };
  }

  switchTaskModel(botId: string, threadId: string, selection: ModelSelection): TaskRecord | null {
    const bot = this.bots.get(botId);
    const task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    const sameAsDefault = selection.instanceId === bot.modelSelection.instanceId && selection.model === bot.modelSelection.model
      && selection.effort === bot.modelSelection.effort && selection.variant === bot.modelSelection.variant;
    task.modelSelection = sameAsDefault ? undefined : structuredClone(selection);
    return task;
  }
}

function addBot(store: MemoryStore, name: string, selection: ModelSelection = { instanceId: "claude", model: "sonnet" }): BotRecord {
  const threadId = randomUUID();
  const record = {
    id: randomUUID(), threadId, name, title: "", description: "", soul: "",
    notifications: true, color: "blue", unread: false, resumeCursors: {},
    modelSelection: structuredClone(selection),
    tasks: [{ threadId, title: "Main", createdAt: 1 }],
  } as unknown as BotRecord;
  store.bots.set(record.id, record);
  return record;
}

function addThread(bot: BotRecord, title: string, pinned?: ModelSelection, busy = false): TaskRecord {
  const threadId = randomUUID();
  const task = { threadId, title, createdAt: 2, busy, ...(pinned ? { modelSelection: structuredClone(pinned) } : {}) } as unknown as TaskRecord;
  bot.tasks = [...(bot.tasks ?? []), task];
  return task;
}

const CAPS: Record<string, { driverKind: string; agentsMcp: boolean }> = {
  claude: { driverKind: "claudeAgent", agentsMcp: true },
  codex: { driverKind: "codex", agentsMcp: false },
};
const caps = (instanceId: string) => CAPS[instanceId];

describe("ModelRequestService", () => {
  it("renders engine-switch capability warnings and applies the reviewed change", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const service = new ModelRequestService({ store, driverCapabilities: caps });
    const proposal = service.propose({
      botId: bot.id, threadId: bot.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    expect(proposal.detail).toContain("Default AI and model:");
    expect(proposal.detail).toContain("Loses peer coordination and every team tool");
    expect(proposal.detail).toContain("coordinate_bots");
    expect(proposal.detail).toContain("Loses approval levels: edits.");
    expect(proposal.detail).toContain("Gains approval levels: custom.");
    const result = service.resolve({ botId: bot.id, threadId: bot.threadId, requestId: proposal.requestId, behavior: "allow" });
    expect(result).toMatchObject({ claimed: true, state: "applied", targetBotId: bot.id });
    expect(bot.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fixture" });
    expect(store.applied).toHaveLength(1);
    expect(store.messagesFor(bot.threadId)[0].card).toMatchObject({ answered: "allow", tool: "update_model" });
  });

  it("keeps a same-engine model change plain: no capability lines", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const service = new ModelRequestService({ store, driverCapabilities: caps });
    const proposal = service.propose({
      botId: bot.id, threadId: bot.threadId,
      selection: { instanceId: "claude", model: "opus" }, reason: "asked",
    });
    expect(proposal.detail).toContain("Default AI and model:");
    expect(proposal.detail).not.toContain("peer coordination");
    expect(proposal.detail).not.toContain("approval levels");
  });

  it("fails closed when the default moved after the card was prepared", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const service = new ModelRequestService({ store, driverCapabilities: caps });
    const proposal = service.propose({
      botId: bot.id, threadId: bot.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    bot.modelSelection = { instanceId: "claude", model: "opus" };
    const result = service.resolve({ botId: bot.id, threadId: bot.threadId, requestId: proposal.requestId, behavior: "allow" });
    expect(result).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    if (result.state === "invalid") expect(result.error).toContain("changed after this card was prepared");
    expect(store.applied).toHaveLength(0);
    expect(store.messagesFor(bot.threadId)[0].card?.held).toBeTruthy();
  });

  it("refuses cross-bot proposals at propose and re-checks authority at confirm", () => {
    const store = new MemoryStore();
    const chief = addBot(store, "Clive");
    const peer = addBot(store, "Ada");
    let refuse: string | null = null;
    const validateTarget = vi.fn(() => refuse);
    const service = new ModelRequestService({ store, validateTarget });
    const proposal = service.propose({
      botId: chief.id, threadId: chief.threadId, targetBotId: peer.id,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    expect(validateTarget).toHaveBeenCalledTimes(1);
    expect(proposal.detail).toContain("Whose default model: @Ada");
    refuse = "that bot is not in a team this Chief is allowed to manage";
    const result = service.resolve({ botId: chief.id, threadId: chief.threadId, requestId: proposal.requestId, behavior: "allow" });
    expect(result).toMatchObject({ claimed: true, state: "invalid", status: 404 });
    if (result.state === "invalid") expect(result.error).toContain("not in a team");
    expect(store.applied).toHaveLength(0);
    refuse = "self proposals never consult the cross-bot rule";
    const self = new ModelRequestService({ store, validateTarget });
    self.propose({ botId: chief.id, threadId: chief.threadId, selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked" });
    expect(validateTarget).toHaveBeenCalledTimes(2);
  });

  it("auto-applies under Full Access without exposing an unanswered card", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const service = new ModelRequestService({ store, autoApply: () => "full-access", driverCapabilities: caps });
    const submitted = service.submit({
      botId: bot.id, threadId: bot.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    expect(submitted.state).toBe("applied");
    expect(bot.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fixture" });
    const card = store.messagesFor(bot.threadId)[0].card!;
    expect(card.options).toEqual([]);
    expect(card.dismissed).toBe(true);
    expect(card.answered).toBe("allow");
  });

  it("settles idempotently when the requested selection is already live", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const service = new ModelRequestService({ store });
    const proposal = service.propose({
      botId: bot.id, threadId: bot.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    bot.modelSelection = { instanceId: "codex", model: "gpt-fixture" };
    const result = service.resolve({ botId: bot.id, threadId: bot.threadId, requestId: proposal.requestId, behavior: "allow" });
    expect(result).toMatchObject({ claimed: true, state: "already_settled", behavior: "allow" });
    expect(store.applied).toHaveLength(0);
  });

  it("re-checks cross-bot authority before the idempotent close", () => {
    const store = new MemoryStore();
    const chief = addBot(store, "Clive");
    const peer = addBot(store, "Ada");
    let refuse: string | null = null;
    const validateTarget = vi.fn(() => refuse);
    const service = new ModelRequestService({ store, validateTarget });
    const proposal = service.propose({
      botId: chief.id, threadId: chief.threadId, targetBotId: peer.id,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    peer.modelSelection = { instanceId: "codex", model: "gpt-fixture" };
    refuse = "that bot is not in a team this Chief is allowed to manage";
    const result = service.resolve({ botId: chief.id, threadId: chief.threadId, requestId: proposal.requestId, behavior: "allow" });
    expect(validateTarget).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ claimed: true, state: "invalid", status: 404 });
    expect(store.messagesFor(chief.threadId)[0].card?.answered).toBeFalsy();
    expect(store.applied).toHaveLength(0);
  });

  it("records a cancel even when the requested selection is already live", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const service = new ModelRequestService({ store });
    const proposal = service.propose({
      botId: bot.id, threadId: bot.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    bot.modelSelection = { instanceId: "codex", model: "gpt-fixture" };
    const result = service.resolve({ botId: bot.id, threadId: bot.threadId, requestId: proposal.requestId, behavior: "deny" });
    expect(result).toMatchObject({ claimed: true, state: "denied" });
    expect(store.messagesFor(bot.threadId)[0].card?.answered).toBe("deny");
    expect(store.applied).toHaveLength(0);
  });

  it("rejects no-op, malformed and unattributable proposals", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const service = new ModelRequestService({ store });
    expect(() => service.propose({ botId: bot.id, threadId: bot.threadId, selection: { instanceId: "claude", model: "sonnet" }, reason: "asked" }))
      .toThrow("Nothing would change");
    expect(() => service.propose({ botId: bot.id, threadId: bot.threadId, selection: { instanceId: "claude" }, reason: "asked" }))
      .toThrow("model_selection.model is required");
    expect(() => service.propose({ botId: bot.id, threadId: bot.threadId, selection: { instanceId: "claude", model: "opus" }, reason: "   " }))
      .toThrow("reason is required");
    expect(() => service.propose({ botId: "ghost", threadId: bot.threadId, selection: { instanceId: "claude", model: "opus" }, reason: "asked" }))
      .toThrow("That bot no longer exists");
    expect(store.threads.size).toBe(0);
  });
});

describe("a bot's model changes below Full access", () => {
  const rule: DirectApplyCheck = (_botId, threadId) => appliesNow({ fullAccess: false, ownerMustConfirm: threadId === "guest-thread" });

  it("applies its own switch and a peer's at Ask, and undoes once", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const peer = addBot(store, "Peer");
    const service = new ModelRequestService({ store, autoApply: rule });
    const own = service.submit({ botId: bot.id, threadId: bot.threadId, selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked" });
    expect(own).toMatchObject({ state: "applied", appliedBy: "level" });
    expect(store.messagesFor(bot.threadId)[0]?.card).toMatchObject({ autoApplied: true, answered: "allow" });
    const other = service.submit({ botId: bot.id, threadId: bot.threadId, targetBotId: peer.id, selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked" });
    expect(other).toMatchObject({ state: "applied", appliedBy: "level" });
    expect(peer.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fixture" });

    const undo = () => service.undo({ botId: bot.id, threadId: bot.threadId, requestId: own.requestId });
    expect(undo()).toMatchObject({ state: "undone", targetBotId: bot.id });
    expect(bot.modelSelection).toEqual({ instanceId: "claude", model: "sonnet" });
    expect(undo()).toMatchObject({ state: "already_undone" });
  });

  it("is not held back by the open-card budget, which still holds the owner's card", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const canPersist = (_botId: string, _threadId: string, opensCard: boolean) =>
      opensCard ? { ok: false as const, status: 429, error: "confirm or cancel an existing proposal first" } : { ok: true as const };
    const service = new ModelRequestService({ store, autoApply: rule, canPersist });
    expect(service.submit({ botId: bot.id, threadId: bot.threadId, selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked" }).state)
      .toBe("applied");
    expect(() => service.submit({ botId: bot.id, threadId: "guest-thread", selection: { instanceId: "claude", model: "opus" }, reason: "asked" }))
      .toThrow("confirm or cancel an existing proposal first");
  });

  it("refuses Undo once the default moved, and keeps the switch's own checks", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    let refusal: string | null = null;
    const service = new ModelRequestService({ store, autoApply: rule, validateModel: () => refusal });
    const first = service.submit({ botId: bot.id, threadId: bot.threadId, selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked" });
    store.applyModelDefault(bot.id, { instanceId: "claude", model: "opus" });
    expect(service.undo({ botId: bot.id, threadId: bot.threadId, requestId: first.requestId }))
      .toMatchObject({ state: "invalid", stale: true });
    expect(bot.modelSelection).toEqual({ instanceId: "claude", model: "opus" });

    const second = service.submit({ botId: bot.id, threadId: bot.threadId, selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked" });
    refusal = "Wait for the approval-level confirmation before changing this bot's model";
    expect(service.undo({ botId: bot.id, threadId: bot.threadId, requestId: second.requestId }))
      .toMatchObject({ state: "invalid", error: refusal });
    expect(bot.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fixture" });
  });
});

describe("a thread's model", () => {
  it("keeps the owner-only restriction when a pending thread becomes shared", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Ada");
    const thread = addThread(bot, "Outreach", { instanceId: "codex", model: "gpt-old" });
    let shared = false;
    const service = new ModelRequestService({
      store, threadVisible: (_source, _target, ownerOnly) => !ownerOnly || !shared,
    });
    const proposal = service.propose({
      botId: bot.id, threadId: bot.threadId, targetThreadId: thread.threadId, ownerOnlyTarget: true,
      selection: { instanceId: "codex", model: "gpt-new" }, reason: "asked",
    });
    shared = true;
    expect(service.resolve({
      botId: bot.id, threadId: bot.threadId, requestId: proposal.requestId, behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 404 });
    expect(thread.modelSelection?.model).toBe("gpt-old");
  });

  it("changes only the named thread, checked against its effective model, leaving the bot default alone", () => {
    const store = new MemoryStore();
    const chief = addBot(store, "Clive");
    const peer = addBot(store, "Ada");
    const thread = addThread(peer, "Outreach", { instanceId: "codex", model: "gpt-old" });
    const seen: ModelSelection[] = [];
    const service = new ModelRequestService({
      store,
      validateTarget: () => null,
      validateModel: (_selection, current) => { seen.push(structuredClone(current.modelSelection)); return null; },
    });
    const proposal = service.propose({
      botId: chief.id, threadId: chief.threadId, targetBotId: peer.id, targetThreadId: thread.threadId,
      selection: { instanceId: "codex", model: "gpt-new" }, reason: "asked",
    });
    expect(seen).toEqual([{ instanceId: "codex", model: "gpt-old" }]);
    expect(proposal.title).toContain("Ada's model in “Outreach”");
    expect(proposal.detail).toContain("This thread only.");
    expect(store.messagesFor(chief.threadId)[0].card?.modelRequest).toMatchObject({
      targetThreadId: thread.threadId, targetThreadName: "Outreach", beforePinned: true,
      before: { instanceId: "codex", model: "gpt-old" },
    });
    const result = service.resolve({ botId: chief.id, threadId: chief.threadId, requestId: proposal.requestId, behavior: "allow" });
    expect(result).toMatchObject({ claimed: true, state: "applied", targetBotId: peer.id });
    expect(thread.modelSelection).toEqual({ instanceId: "codex", model: "gpt-new" });
    expect(peer.modelSelection).toEqual({ instanceId: "claude", model: "sonnet" });
    expect(store.applied).toHaveLength(0);
  });

  it("re-checks Chief authority at confirm and fails closed when the thread's model moved", () => {
    const store = new MemoryStore();
    const chief = addBot(store, "Clive");
    const peer = addBot(store, "Ada");
    const thread = addThread(peer, "Outreach");
    let refuse: string | null = null;
    const service = new ModelRequestService({ store, validateTarget: () => refuse });
    const proposal = service.propose({
      botId: chief.id, threadId: chief.threadId, targetBotId: peer.id, targetThreadId: thread.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    refuse = "that bot is not in a team this Chief is allowed to manage";
    const denied = service.resolve({ botId: chief.id, threadId: chief.threadId, requestId: proposal.requestId, behavior: "allow" });
    expect(denied).toMatchObject({ claimed: true, state: "invalid", status: 404 });
    expect(thread.modelSelection).toBeUndefined();

    refuse = null;
    const second = service.propose({
      botId: chief.id, threadId: chief.threadId, targetBotId: peer.id, targetThreadId: thread.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    store.switchTaskModel(peer.id, thread.threadId, { instanceId: "claude", model: "opus" });
    const stale = service.resolve({ botId: chief.id, threadId: chief.threadId, requestId: second.requestId, behavior: "allow" });
    expect(stale).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    if (stale.state === "invalid") expect(stale.error).toContain("This thread's model changed");
    expect(thread.modelSelection).toEqual({ instanceId: "claude", model: "opus" });
  });

  it("refuses an unknown thread, a no-op against the effective model, and a model change while the thread works", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const pinned = addThread(bot, "Pinned", { instanceId: "codex", model: "gpt-old" });
    const busy = addThread(bot, "Busy", undefined, true);
    const service = new ModelRequestService({ store });
    expect(() => service.propose({
      botId: bot.id, threadId: bot.threadId, targetThreadId: "ghost",
      selection: { instanceId: "codex", model: "gpt-new" }, reason: "asked",
    })).toThrow("That thread no longer exists on that bot");
    expect(() => service.propose({
      botId: bot.id, threadId: bot.threadId, targetThreadId: pinned.threadId,
      selection: { instanceId: "codex", model: "gpt-old" }, reason: "asked",
    })).toThrow("Nothing would change");
    expect(() => service.propose({
      botId: bot.id, threadId: bot.threadId, targetThreadId: busy.threadId,
      selection: { instanceId: "codex", model: "gpt-new" }, reason: "asked",
    })).toThrow("Stop that thread's turn before changing its model");
    // An effort-only change on the same model may still be proposed while it works, for its next turn.
    const effortOnly = service.propose({
      botId: bot.id, threadId: bot.threadId, targetThreadId: busy.threadId,
      selection: { instanceId: "claude", model: "sonnet", effort: "high" }, reason: "asked",
    });
    expect(effortOnly.requestId).toBeTruthy();
  });

  it("marks thread proposals when validating the model", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const thread = addThread(bot, "Followalong");
    const validateModel = vi.fn(() => null);
    const service = new ModelRequestService({ store, validateModel });
    service.propose({
      botId: bot.id, threadId: bot.threadId, targetThreadId: thread.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    expect(validateModel).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), true);
    service.propose({
      botId: bot.id, threadId: bot.threadId,
      selection: { instanceId: "codex", model: "gpt-other" }, reason: "asked",
    });
    expect(validateModel).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), false);
  });

  it("applies on its own and undoes back to following the bot's default", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const thread = addThread(bot, "Followalong");
    const modelSwitched = vi.fn();
    let claimed = false;
    const service = new ModelRequestService({ store, autoApply: () => "full-access", modelSwitched, threadBusy: () => claimed });
    const submitted = service.submit({
      botId: bot.id, threadId: bot.threadId, targetThreadId: thread.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    expect(submitted.state).toBe("applied");
    expect(thread.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fixture" });
    expect(store.messagesFor(bot.threadId)[0].card?.modelRequest).toMatchObject({ beforePinned: false });
    expect(modelSwitched).toHaveBeenCalledOnce();
    bot.modelSelection = { instanceId: "claude", model: "opus" };
    claimed = true;
    expect(service.undo({ botId: bot.id, threadId: bot.threadId, requestId: submitted.requestId })).toMatchObject({ state: "invalid" });
    claimed = false;
    expect(service.undo({ botId: bot.id, threadId: bot.threadId, requestId: submitted.requestId }))
      .toMatchObject({ state: "undone", targetBotId: bot.id });
    expect(thread.modelSelection).toBeUndefined();
    expect(modelSwitched).toHaveBeenLastCalledWith(bot.id, thread.threadId, { instanceId: "codex", model: "gpt-fixture" }, bot.modelSelection, false);
  });

  it("still applies and undoes a thread switch when the switch notice fails", () => {
    const store = new MemoryStore();
    const bot = addBot(store, "Scout");
    const thread = addThread(bot, "Followalong");
    const modelSwitched = vi.fn(() => { throw new Error("notice write failed"); });
    const service = new ModelRequestService({ store, autoApply: () => "full-access", modelSwitched });
    const submitted = service.submit({
      botId: bot.id, threadId: bot.threadId, targetThreadId: thread.threadId,
      selection: { instanceId: "codex", model: "gpt-fixture" }, reason: "asked",
    });
    expect(submitted.state).toBe("applied");
    expect(thread.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fixture" });
    expect(service.undo({ botId: bot.id, threadId: bot.threadId, requestId: submitted.requestId }))
      .toMatchObject({ state: "undone", targetBotId: bot.id });
    expect(thread.modelSelection).toBeUndefined();
  });
});
