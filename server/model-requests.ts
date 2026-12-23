import type { ModelRequestCardData } from "../shared/model-request.ts";
import type { ModelSelection } from "../shared/wire.ts";
import { harnessCapabilityLines, type DriverCapabilities } from "./harness-capabilities.ts";
import { newId } from "./contracts.ts";
import { UNDO_STALE, type DirectApply, type DirectApplyCheck } from "./direct-apply.ts";
import { redactSecretsInText } from "./redact.ts";
import type { BotRecord, TaskPatch, TaskRecord } from "./store.ts";

const MAX_REASON = 500;
const STALE = "This bot's default model changed after this card was prepared. Ask the bot to review it and propose again.";
const STALE_THREAD = "This thread's model changed after this card was prepared. Ask the bot to review it and propose again.";
const NO_SUCH_BOT = "That bot no longer exists";
const NO_SUCH_THREAD = "That thread no longer exists on that bot";
const THREAD_BUSY = "Stop that thread's turn before changing its model";

export interface OptionCardLike {
  title: string;
  subtitle: string;
  options: string[];
  answered?: string;
  dismissed?: boolean;
  requestId?: string;
  tool?: string;
  held?: string;
  autoApplied?: boolean;
  undone?: boolean;
  modelRequest?: ModelRequestCardData;
}

export interface ModelRequestStore {
  bot(id: string): BotRecord | undefined | null;
  messagesFor(threadId: string): Array<{ id: string; card?: OptionCardLike }>;
  appendMessage(
    threadId: string,
    message: {
      role: "bot";
      kind: "options";
      card: OptionCardLike;
      from?: { botId: string; name: string; color: string };
    },
  ): { id: string };
  patchMessage(threadId: string, messageId: string, patch: { card: OptionCardLike }): { id: string } | null;
  applyModelDefault(id: string, selection: ModelSelection): BotRecord | null;
  taskByThread(botId: string, threadId: string): TaskRecord | undefined;
  projectBotForTask(botId: string, threadId: string): BotRecord | null;
  switchTaskModel(botId: string, threadId: string, selection: ModelSelection, updateBotDefault: boolean, resetApprovalToAsk: boolean, taskPatch?: TaskPatch): TaskRecord | null;
}

export interface ModelRequestServiceOptions {
  store: ModelRequestStore;
  now?: () => number;
  /** Server-owned, never request input. */
  autoApply?: DirectApplyCheck;
  canPersist?: (botId: string, threadId: string, opensCard: boolean) => { ok: true } | { ok: false; status: number; error: string };
  validateTarget?: (proposerBotId: string, targetBotId: string) => string | null;
  validateModel?: (selection: ModelSelection, current: BotRecord, thread?: boolean) => string | null;
  driverCapabilities?: (instanceId: string) => DriverCapabilities | undefined;
  /** The patch a thread switch carries when its model changes, as the thread route applies it. */
  threadBusy?: (botId: string, threadId: string) => boolean;
  threadVisible?: (source: string, target: string, ownerOnly: boolean) => boolean;
  modelSwitched?: (botId: string, threadId: string, from: ModelSelection, to: ModelSelection, follows: boolean) => void;
  resetTask?: (from: ModelSelection, to: ModelSelection) => TaskPatch;
}

export class ModelRequestError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "ModelRequestError";
    this.status = status;
  }
}

export type ResolveModelRequestResult =
  | { claimed: false; state: "not_found" }
  | { claimed: true; state: "invalid"; error: string; status: number }
  | { claimed: true; state: "already_settled"; behavior: string }
  | { claimed: true; state: "denied" }
  | { claimed: true; state: "applied"; targetBotId: string; settlementPending?: true; message?: string };

export type UndoModelRequestResult =
  | { claimed: false }
  | { claimed: true; state: "already_undone" }
  | { claimed: true; state: "invalid"; error: string; status: number; stale?: true }
  | { claimed: true; state: "undone"; targetBotId: string };

const sameSelection = (a: ModelSelection, b: ModelSelection) =>
  a.instanceId === b.instanceId && a.model === b.model && a.effort === b.effort && a.variant === b.variant;

function reasonText(value: unknown): string {
  if (typeof value !== "string") throw new ModelRequestError("reason is required");
  const trimmed = value.trim();
  if (!trimmed) throw new ModelRequestError("reason is required");
  if (trimmed.length > MAX_REASON) throw new ModelRequestError("reason must be 500 characters or fewer");
  return redactSecretsInText(trimmed);
}

function parseSelection(input: unknown): ModelSelection {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ModelRequestError("model_selection must be an object with instanceId and model");
  }
  const value = input as { instanceId?: unknown; model?: unknown; effort?: unknown; variant?: unknown };
  if (typeof value.instanceId !== "string" || !value.instanceId.trim()) {
    throw new ModelRequestError("model_selection.instanceId is required");
  }
  if (typeof value.model !== "string" || !value.model.trim()) {
    throw new ModelRequestError("model_selection.model is required");
  }
  const selection: ModelSelection = { instanceId: value.instanceId.trim(), model: value.model.trim() };
  if (value.effort !== undefined) {
    if (typeof value.effort !== "string" || !value.effort.trim()) throw new ModelRequestError("model_selection.effort must be a level name");
    selection.effort = value.effort as ModelSelection["effort"];
  }
  if (value.variant !== undefined) {
    if (typeof value.variant !== "string" || !value.variant.trim()) throw new ModelRequestError("model_selection.variant must be a variant id");
    selection.variant = value.variant;
  }
  return selection;
}

export function modelCardCopy(args: {
  targetName: string;
  crossBot: boolean;
  targetThreadName?: string;
  before: ModelSelection;
  selection: ModelSelection;
  reason: string;
  capabilityLines: string[];
}): { title: string; summary: string; detail: string } {
  const thread = args.targetThreadName;
  const title = thread
    ? (args.crossBot ? "Change @" + args.targetName + "'s model in “" + thread + "”?" : "Change " + args.targetName + "'s model in “" + thread + "”?")
    : args.crossBot
      ? "Change @" + args.targetName + "'s default AI and model?"
      : "Change " + args.targetName + "'s default AI and model?";
  const lines: string[] = args.crossBot
    ? [thread ? "Whose thread: @" + args.targetName + " · " + thread : "Whose default model: @" + args.targetName, "Why: " + args.reason]
    : thread ? ["Thread: " + thread, "Why: " + args.reason] : ["Why: " + args.reason];
  lines.push((thread ? "This thread's AI and model: " : "Default AI and model: ") + JSON.stringify(args.before) + " → " + JSON.stringify(args.selection));
  lines.push(...args.capabilityLines);
  lines.push(thread
    ? "This thread only. Its bot's default model, groups and other threads are unchanged."
    : "Default models apply to groups and new threads. Every existing thread keeps its current model and permissions.");
  lines.push("Nothing runs.");
  return { title, summary: title + (thread ? " · thread AI and model" : " · default AI and model"), detail: lines.join("\n") };
}

export class ModelRequestService {
  private readonly store: ModelRequestStore;
  private readonly now: () => number;
  private readonly canPersist?: ModelRequestServiceOptions["canPersist"];
  private readonly autoApply?: ModelRequestServiceOptions["autoApply"];
  private readonly validateTarget?: ModelRequestServiceOptions["validateTarget"];
  private readonly validateModel?: ModelRequestServiceOptions["validateModel"];
  private readonly driverCapabilities?: ModelRequestServiceOptions["driverCapabilities"];
  private readonly resetTask?: ModelRequestServiceOptions["resetTask"];

  private readonly options: ModelRequestServiceOptions;

  constructor(options: ModelRequestServiceOptions) {
    this.options = options;
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.canPersist = options.canPersist;
    this.autoApply = options.autoApply;
    this.validateTarget = options.validateTarget;
    this.validateModel = options.validateModel;
    this.driverCapabilities = options.driverCapabilities;
    this.resetTask = options.resetTask;
  }

  propose(args: {
    botId: string;
    threadId: string;
    targetBotId?: string;
    targetThreadId?: string;
    ownerOnlyTarget?: boolean;
    selection: unknown;
    reason: unknown;
    from?: { botId: string; name: string; color: string };
  }): { requestId: string; messageId: string; title: string; summary: string; detail: string } {
    return this.prepare(args);
  }

  submit(args: Parameters<ModelRequestService["propose"]>[0]) {
    const proposal = this.prepare(args, true);
    return { ...proposal, state: proposal.result ? "applied" as const : "pending" as const };
  }

  private prepare(args: Parameters<ModelRequestService["propose"]>[0], submitted = false): {
    requestId: string; messageId: string; title: string; summary: string; detail: string;
    result?: Extract<ResolveModelRequestResult, { state: "applied" }>;
    appliedBy?: DirectApply;
  } {
    const reason = reasonText(args.reason);
    const selection = parseSelection(args.selection);

    const targetBotId = args.targetBotId?.trim() || args.botId;
    const target = this.store.bot(targetBotId);
    if (!target) throw new ModelRequestError(NO_SUCH_BOT, 404);
    const crossBot = targetBotId !== args.botId;
    if (crossBot && this.validateTarget) {
      const refusal = this.validateTarget(args.botId, targetBotId);
      if (refusal) throw new ModelRequestError(refusal, 403);
    }
    const targetThreadId = args.targetThreadId?.trim() || undefined;
    if (targetThreadId && this.options.threadVisible?.(args.threadId, targetThreadId, !!args.ownerOnlyTarget) === false) throw new ModelRequestError(NO_SUCH_THREAD, 404);
    const thread = targetThreadId ? this.threadTarget(targetBotId, targetThreadId) : undefined;
    if (targetThreadId && !thread) throw new ModelRequestError(NO_SUCH_THREAD, 404);
    // A thread's own proposal is checked against the bot as that thread runs it: its effective model and permissions.
    const current = thread?.current ?? target;
    const before = structuredClone(current.modelSelection);
    if (sameSelection(selection, before)) throw new ModelRequestError("Nothing would change");
    if (thread?.busy && (selection.instanceId !== before.instanceId || selection.model !== before.model)) {
      throw new ModelRequestError(THREAD_BUSY, 409);
    }
    if (this.validateModel) {
      const refusal = this.validateModel(selection, current, Boolean(thread));
      if (refusal) throw new ModelRequestError(refusal, 400);
    }

    const requestId = newId();
    const targetName = redactSecretsInText(target.name);
    const capabilityLines = this.driverCapabilities
      ? harnessCapabilityLines(this.driverCapabilities(before.instanceId), this.driverCapabilities(selection.instanceId))
      : [];
    const payload: ModelRequestCardData = {
      version: 1,
      requestId,
      botId: args.botId,
      threadId: args.threadId,
      targetBotId,
      targetName,
      ...(thread && args.ownerOnlyTarget ? { ownerOnlyTarget: true } : {}),
      ...(thread ? { targetThreadId: thread.threadId, targetThreadName: thread.name, beforePinned: thread.pinned } : {}),
      createdAt: this.now(),
      reason,
      selection,
      before,
    };
    const copy = modelCardCopy({ targetName, crossBot, targetThreadName: thread?.name, before, selection, reason, capabilityLines });
    const grant = submitted ? this.autoApply?.(args.botId, args.threadId, targetBotId) ?? null : null;
    const automatic = grant !== null;
    const persistence = this.canPersist?.(args.botId, args.threadId, !automatic);
    if (persistence && !persistence.ok) throw new ModelRequestError(persistence.error, persistence.status);
    const messageInput: Parameters<ModelRequestStore["appendMessage"]>[1] = {
      role: "bot",
      kind: "options",
      card: {
        title: copy.title,
        subtitle: copy.detail,
        options: automatic ? [] : ["Confirm", "Cancel"],
        ...(automatic ? { dismissed: true } : {}),
        requestId,
        tool: "update_model",
        modelRequest: payload,
      },
    };
    if (args.from) messageInput.from = args.from;
    const message = this.store.appendMessage(args.threadId, messageInput);
    const proposal = { requestId, messageId: message.id, title: copy.title, summary: copy.summary, detail: copy.detail };
    if (!automatic) return proposal;
    const result = this.resolve({ botId: args.botId, threadId: args.threadId, requestId, behavior: "allow" });
    if (result.state === "applied") {
      if (!result.settlementPending) this.recordAutoApplied(args.threadId, message.id);
      return { ...proposal, result, appliedBy: grant! };
    }
    throw new ModelRequestError(result.state === "invalid" ? result.error : "The model change could not be applied", result.state === "invalid" ? result.status : 409);
  }

  private threadTarget(botId: string, threadId: string) {
    const task = this.store.taskByThread(botId, threadId);
    const current = this.store.projectBotForTask(botId, threadId);
    if (!task || !current) return undefined;
    return { threadId, name: redactSecretsInText(task.title), pinned: task.modelSelection !== undefined, busy: this.options.threadBusy?.(botId, threadId) ?? Boolean(task.busy), current };
  }

  private applySelection(payload: ModelRequestCardData, selection: ModelSelection): boolean {
    if (!payload.targetThreadId) return Boolean(this.store.applyModelDefault(payload.targetBotId, selection));
    const from = this.currentBotOf(payload)?.modelSelection ?? payload.before;
    const saved = this.store.switchTaskModel(payload.targetBotId, payload.targetThreadId, selection, false, false, this.resetTask?.(from, selection) ?? {});
    if (saved) {
      try {
        this.options.modelSwitched?.(payload.targetBotId, payload.targetThreadId, from, selection, false);
      } catch {}
    }
    return Boolean(saved);
  }

  /** The bot as the card's target runs it: the target bot, or that bot projected onto its target thread. */
  private currentBotOf(payload: ModelRequestCardData): BotRecord | undefined {
    if (payload.targetThreadId && this.options.threadVisible?.(payload.threadId, payload.targetThreadId, !!payload.ownerOnlyTarget) === false) return undefined;
    return payload.targetThreadId
      ? this.store.projectBotForTask(payload.targetBotId, payload.targetThreadId) ?? undefined
      : this.store.bot(payload.targetBotId) ?? undefined;
  }

  private busyRefusal(payload: ModelRequestCardData, from: ModelSelection, to: ModelSelection): string | null {
    if (!payload.targetThreadId) return null;
    const task = this.store.taskByThread(payload.targetBotId, payload.targetThreadId);
    return (this.options.threadBusy?.(payload.targetBotId, payload.targetThreadId) ?? task?.busy) && (from.instanceId !== to.instanceId || from.model !== to.model) ? THREAD_BUSY : null;
  }

  private recordAutoApplied(threadId: string, messageId: string): void {
    try {
      const card = this.store.messagesFor(threadId).find((candidate) => candidate.id === messageId)?.card;
      if (card?.modelRequest) this.store.patchMessage(threadId, messageId, { card: { ...card, autoApplied: true } });
    } catch {
    }
  }

  undo(args: { botId: string; threadId: string; requestId: string }): UndoModelRequestResult {
    const message = this.store
      .messagesFor(args.threadId)
      .find((candidate) => candidate.card?.requestId === args.requestId && candidate.card.modelRequest);
    const card = message?.card;
    const payload = card?.modelRequest;
    if (!message || !card || !payload) return { claimed: false };
    if (card.undone) return { claimed: true, state: "already_undone" };
    const cannot = (error: string, status = 409): UndoModelRequestResult => ({ claimed: true, state: "invalid", error, status });
    if (!card.autoApplied || card.answered !== "allow") return cannot("Only a change that applied on its own can be undone here.");
    if (payload.botId !== args.botId || payload.threadId !== args.threadId) {
      return cannot("This model change belongs to another conversation", 403);
    }
    const target = this.store.bot(payload.targetBotId);
    const current = this.currentBotOf(payload);
    if (!target || !current || !sameSelection(current.modelSelection, payload.selection)) {
      return { claimed: true, state: "invalid", error: UNDO_STALE, status: 409, stale: true };
    }
    const restore = payload.targetThreadId && payload.beforePinned === false ? target.modelSelection : payload.before;
    const busy = this.busyRefusal(payload, payload.selection, restore);
    if (busy) return cannot(busy);
    if (this.validateModel) {
      const refusal = this.validateModel(restore, current, Boolean(payload.targetThreadId));
      if (refusal) return cannot(refusal);
    }
    if (!this.applySelection(payload, restore)) return cannot(payload.targetThreadId ? NO_SUCH_THREAD : NO_SUCH_BOT, 404);
    this.store.patchMessage(args.threadId, message.id, { card: { ...card, undone: true } });
    return { claimed: true, state: "undone", targetBotId: target.id };
  }

  resolve(args: {
    botId: string;
    threadId: string;
    requestId: string;
    behavior: string | undefined;
  }): ResolveModelRequestResult {
    const message = this.store
      .messagesFor(args.threadId)
      .find((candidate) => candidate.card?.requestId === args.requestId && candidate.card.modelRequest);
    const card = message?.card;
    const payload = card?.modelRequest;
    if (!message || !card || !payload) return { claimed: false, state: "not_found" };
    if (payload.requestId !== card.requestId) {
      return { claimed: true, state: "invalid", error: "This model request does not match its card", status: 409 };
    }
    if (args.behavior !== "allow" && args.behavior !== "deny") {
      return { claimed: true, state: "invalid", error: "Model confirmations must be confirmed or cancelled", status: 400 };
    }
    if (payload.botId !== args.botId || payload.threadId !== args.threadId) {
      return { claimed: true, state: "invalid", error: "This model request belongs to another conversation", status: 403 };
    }
    if (card.answered) return { claimed: true, state: "already_settled", behavior: card.answered };
    // Re-check authority before any settle path, outside the try, so the recovery catch cannot recast a refusal as applied.
    if (args.behavior === "allow" && payload.targetBotId !== payload.botId && this.validateTarget) {
      const refusal = this.validateTarget(payload.botId, payload.targetBotId);
      if (refusal) return { claimed: true, state: "invalid", error: refusal, status: 404 };
    }

    try {
      const target = this.store.bot(payload.targetBotId);
      if (!target) throw new ModelRequestError(NO_SUCH_BOT, 404);
      if (args.behavior === "deny") {
        this.store.patchMessage(args.threadId, message.id, { card: { ...card, answered: "deny", held: undefined } });
        return { claimed: true, state: "denied" };
      }
      const current = this.currentBotOf(payload);
      if (!current) throw new ModelRequestError(NO_SUCH_THREAD, 404);
      if (sameSelection(payload.selection, current.modelSelection)) {
        const settled = this.store.patchMessage(args.threadId, message.id, {
          card: { ...card, answered: "allow", held: undefined, modelRequest: { ...payload, appliedAt: payload.appliedAt ?? this.now() } },
        });
        if (!settled) throw new ModelRequestError("This model confirmation card is no longer available", 409);
        return { claimed: true, state: "already_settled", behavior: "allow" };
      }
      if (!sameSelection(payload.before, current.modelSelection)) {
        throw new ModelRequestError(payload.targetThreadId ? STALE_THREAD : STALE, 409);
      }
      const busy = this.busyRefusal(payload, payload.before, payload.selection);
      if (busy) throw new ModelRequestError(busy, 409);
      if (this.validateModel) {
        const refusal = this.validateModel(payload.selection, current, Boolean(payload.targetThreadId));
        if (refusal) throw new ModelRequestError(refusal, 409);
      }
      if (!this.applySelection(payload, payload.selection)) {
        throw new ModelRequestError(payload.targetThreadId ? NO_SUCH_THREAD : NO_SUCH_BOT, 404);
      }

      const appliedAt = this.now();
      const settled = this.store.patchMessage(args.threadId, message.id, {
        card: { ...card, answered: "allow", held: undefined, modelRequest: { ...payload, appliedAt } },
      });
      if (!settled) throw new ModelRequestError("This model confirmation card is no longer available", 409);
      return { claimed: true, state: "applied", targetBotId: target.id };
    } catch (error) {
      const status = error instanceof ModelRequestError ? error.status : 400;
      const detail = error instanceof Error ? error.message : String(error);
      const applied = sameSelection(payload.selection, this.currentBotOf(payload)?.modelSelection ?? payload.before);
      const saved = payload.targetThreadId ? "Thread model saved." : "Default model saved.";
      const notice = card.dismissed && card.options.length === 0
        ? saved + " Recording the operation receipt could not finish; the change will not be applied again."
        : saved + " Confirm again to finish recording this decision; the change will not be applied again.";
      try {
        this.store.patchMessage(args.threadId, message.id, {
          card: { ...card, held: applied ? notice : redactSecretsInText(detail).slice(0, 500) },
        });
      } catch {}
      if (applied) return {
        claimed: true, state: "applied", targetBotId: payload.targetBotId,
        settlementPending: true, message: notice,
      };
      return { claimed: true, state: "invalid", error: detail, status };
    }
  }
}
