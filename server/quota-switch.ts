import { type ServerText } from "../shared/server-text.ts";
// Security invariants: only an "answer" may name an engine (a decline, or typed words matching no option, is "Not now"),
// so a bot's own shell with decline-only service trust can never switch the engine or resend the person's message.
// A request the job runtime still holds is never sent again: the runtime reruns its root itself.
import { approvalModeFor, modelSwitchNeedsAsk } from "../shared/approval-mode.ts";
import { sameModelSelection } from "../shared/thread-model.ts";
import type { QuotaSwitchCardData } from "../shared/wire.ts";
import type { RecoveryUse } from "../shared/recovery-compatibility.ts";
import { recoveryAttempts, recoveryCapabilityError, recoveryUseForBot, untriedBackups } from "./automatic-recovery.ts";
import { recoveryPolicy, type RecoveryLimit } from "./limit-failover.ts";
import type { InstanceConfig, EngineAccess, ModelCatalog, ModelSelection, ProviderAdapter, ProviderSnapshot } from "./contracts.ts";
import { noticeFailure } from "./chat-notices.ts";
import type { Coordinator } from "./coordinator.ts";
import { readyToRun, selectDefaultModelSelection, type SelectableInstance } from "./default-model-selection.ts";
import { partialProviderFailure, type PartialProviderFailure } from "./drivers/partial-provider-failure.ts";
import { classifyError } from "./drivers/retry.ts";
import { PROBE_TIMEOUT_MS } from "./engine-install.ts";
import { spokenLineFields } from "./live-call-record.ts";
import type { WorkOrigin } from "./peer-provenance.ts";
import type { BotRecord, Message, Store, TaskRecord } from "./store.ts";
import { nothingRan, type TurnStops } from "./turn-outcome.ts";
import { signedOutStop, type BackupSkip, type LimitTakeover, type SkippedBackup, type TakeoverScope } from "./host/limit-takeover.ts";

export interface QuotaSwitchEngine {
  instanceId: string;
  driverKind: string;
  displayName?: string;
  enabled?: boolean;
  models: ModelCatalog;
  adapter: { capabilities: ProviderAdapter["capabilities"] };
  snapshot: () => Promise<ProviderSnapshot>;
}

export interface QuotaRequest {
  dispatchedSelection?: ModelSelection;
  failureRowId?: string;
  recoveringRowIds?: ReadonlySet<string>;
  attemptedRecoveryModels?: readonly ModelSelection[];
  recoveryLimits?: RecoveryLimit[];
  generations: ReadonlySet<string>;
  messageId?: string;
  turnId: string | null;
  stopped?: boolean;
  origin?: WorkOrigin;
}

export type SettledTurn = Parameters<TurnStops["failureCause"]>[0] & { [partialProviderFailure]?: PartialProviderFailure };

export function incidentAfterRecovery(event: SettledTurn, switched: Promise<Message | null>, report: () => void, current: () => QuotaRequest | undefined) {
  if (event[partialProviderFailure] === undefined) return report;
  const owner = current();
  return async () => {
    if (await switched !== null) return;
    if (owner && current() === owner && !owner.stopped && owner.turnId === event.turnId) report();
  };
}


/** Check again after probing a backup. Only the exact terminal error may follow the partial text. */
export function canRecoverPartial(request: QuotaRequest, event: SettledTurn, path: readonly Message[]): boolean {
  const failure = event[partialProviderFailure];
  if (failure !== "timeout" && failure !== 429 && !(failure !== undefined && Number.isInteger(failure) && failure >= 500 && failure < 600)) return false;
  if (event.ok || event.stopReason !== "error" || !event.turnId || event.turnId !== request.turnId ||
    request.generations.size !== 1 || request.stopped || request.origin?.kind !== "user" || !request.messageId || !request.failureRowId) return false;
  const start = path.findIndex(row => row.id === request.messageId);
  const ask = path[start];
  if (!ask || ask.role !== "user" || ask.kind !== "text" || !ask.text?.trim() || ask.peerAsk || ask.automation || ask.attachments?.length || ask.via) return false;
  const tail = path.at(-1);
  const digest = tail?.kind === "digest" && tail.role === "bot" && tail.turnId === event.turnId &&
    tail.turnSucceeded === false && !tail.tool && !tail.card && !tail.attachments?.length &&
    (!tail.requestMessageId || tail.requestMessageId === ask.id);
  const end = digest ? -2 : -1;
  const last = path.at(end);
  if (!last || last.id !== request.failureRowId || last.requestMessageId !== ask.id || last.role !== "bot" ||
    last.kind !== "activity" || last.tool?.ok !== false || last.tool.itemId || last.attachments?.length || last.card) return false;
  const replies = path.slice(start + 1, end);
  return replies.every(row => row.role === "bot" && row.kind === "text" && row.turnId === event.turnId &&
    row.requestMessageId === ask.id && row.text?.trim() && !row.attachments?.length && !row.tool && !row.card && !row.automation);
}

export function recoveredFailures(request: QuotaRequest, reply: Message, path: readonly Message[]): Message[] {
  const ids = request.recoveringRowIds;
  if (request.stopped || !ids || !request.messageId || !request.turnId ||
    reply.turnId !== request.turnId || reply.requestMessageId !== request.messageId || !reply.text?.trim() ||
    path.findLast(row => row.role === "user")?.id !== request.messageId) return [];
  return path.filter(row => ids.has(row.id) && row.requestMessageId === request.messageId &&
    row.kind === "activity" && row.tool?.terminal === true && row.tool.ok === false && !row.tool.itemId);
}

export interface QuotaSwitchDeps {
  store: Store;
  coordinator: Pick<Coordinator, "newestRoot" | "inThread" | "node">;
  registry: { instances(): QuotaSwitchEngine[] };
  turnStops: Pick<TurnStops, "failureCause"> & Partial<Pick<TurnStops, "read">>;
  canRecoverOn?: (botId: string, threadId: string, candidate: ModelSelection) => boolean;
  retarget?: (botId: string, threadId: string, from: ModelSelection, to: ModelSelection, pinned: boolean) => void;
  configs?: () => Record<string, InstanceConfig | undefined>;
  startupBackups?: (bot: BotRecord) => ModelSelection[];
  /** Which AIs carry on while one is limited or signed out, and the one notice for each stretch of either. */
  takeover?: Pick<LimitTakeover, "weighBackups" | "passedOver" | "tell" | "moved"> & Partial<Pick<LimitTakeover, "modelHeld">>;
  /** A custom endpoint brings its own credential, so its sign-in state does not count. */
  access?: (instanceId: string) => EngineAccess | undefined;
  refusal?: (engine: QuotaSwitchEngine) => string | undefined;
  gate: (thread: BotRecord, selection: ModelSelection) => { ok: true; selection: ModelSelection } | { ok: false; error: string };
  reset?: (from: ModelSelection, to: ModelSelection) => Partial<TaskRecord> | undefined;
  busy: (botId: string, threadId: string) => boolean;
  request: (threadId: string) => QuotaRequest | undefined;
  /** A line spoken on a Live call is resent as spoken, so its words stay out of the log. */
  resend: (botId: string, threadId: string, message: Message, replyTo: Message | undefined, spoken: { via?: "call"; callId?: string }, attemptedRecoveryModels?: readonly ModelSelection[], recoveryLimits?: RecoveryLimit[]) => Promise<{ dispatched: Promise<boolean> }>;
  enabled?: () => boolean;
  after?: (ms: number, run: () => void) => { cancel(): void };
  /** The notice telling the person to sign `instanceId` in again, as this conversation shows it. */
  signedOutNotice?: (threadId: string, instanceId: string, row: Message) => void;
}

export interface QuotaSwitch {
  recoveryPending(threadId: string): boolean;
  /** Returns the resent request, or null if nothing was resent. Never rejects. Nothing moves to a backup before `settled` resolves: until the turn's conversation has settled, and
   * its send to the engine has returned, it still reads busy, and a busy conversation's model cannot change. */
  turnFailed(bot: BotRecord, event: SettledTurn, internal: boolean, settled?: Promise<unknown>): Promise<Message | null>;
  /** Never throws. */
  turnSucceeded(bot: BotRecord, threadId: string): void;
  /** Null when `requestId` is not an open quota card of this thread. "unavailable": refused, and the offer stays open. Never rejects. */
  answer(threadId: string, requestId: string, behavior: "allow" | "deny" | "answer", message: unknown): Promise<QuotaAnswer> | null;
}

export type QuotaAnswer = "answered" | "rejected" | "unavailable";

export const NOT_NOW = "Not now";

const ENDED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** Why a failed turn stopped, when it was its AI's usage limit or a sign-out. A tool call's failure names the tool,
 * never the engine's own limit, whatever its words. */
export function turnLimitScope(event: SettledTurn, flags: { limit?: TakeoverScope } | undefined, cause: string | undefined): TakeoverScope | undefined {
  return signedOutStop(event.stopReason, cause) ? "signed-out"
    : flags?.limit ?? (event.stopReason !== "tool_error" && classifyError({ text: cause ?? "" }).reason === "quota" ? "engine" : undefined);
}

/** On unless OMB_QUOTA_SWITCH=0: a limited AI's work carries on by itself with a backup the person chose (the bot's own,
 * then Automatic recovery's); with none usable the bot waits for the reset. Off, only Automatic recovery's backups take over. */
export function quotaSwitchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMB_QUOTA_SWITCH?.trim() !== "0";
}

const nameOf = (engine: QuotaSwitchEngine): string => engine.displayName || engine.driverKind;

/** Only the person's own request: never a routine's, a webhook's, a relayed or a guest's. */
export function ownRequest(request: QuotaRequest | undefined, turnId: string | undefined, internal: boolean): request is QuotaRequest {
  return !internal && Boolean(request) && !request!.stopped && request!.origin?.kind === "user" && (!request!.turnId || !turnId || request!.turnId === turnId);
}

/** A line a bot delivered (peerAsk) is never resent in the person's name. */
function resendable(store: Store, threadId: string, messageId: string | undefined): Message | undefined {
  if (!messageId) return undefined;
  const message = store.activePath(threadId).find((candidate) => candidate.id === messageId);
  return message?.role === "user" && message.kind === "text" && message.text && !message.peerAsk ? message : undefined;
}

export function createQuotaSwitch(deps: QuotaSwitchDeps): QuotaSwitch {
  const { store, coordinator } = deps;
  const enabled = deps.enabled ?? (() => quotaSwitchEnabled());
  const after = deps.after ?? ((ms: number, run: () => void) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  });
  /** Until one of their turns completes: when a limit reopens is the provider's to say. */
  const limited = new Set<string>();
  /** A turn that works while engines are probed makes the offer stale before it exists. */
  const building = new Set<{ threadId: string; stale: boolean; recovery?: QuotaRequest }>();
  const recoveryPending = (threadId: string) => {
    for (const build of building) {
      if (build.threadId === threadId && !build.stale && build.recovery && stillAsked(threadId, build.recovery)) return true;
    }
    return false;
  };
  /** A second press while the engine is read is the same answer, never another. */
  const answering = new Map<string, Promise<QuotaAnswer>>();

  const notice = (threadId: string, text: string, ok: boolean, setup = false, words?: ServerText): Message => {
    // `notice:` makes it a status row every client shows, never a folded tool step; `setup`: signing in fixes it.
    return store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: `notice: ${text}`, ...(words ? { nameCode: words.key, nameParams: words.params } : {}), ok, ...(setup ? { setup: true } : {}) } });
  };

  const openCard = (threadId: string): Message | undefined => store.messagesFor(threadId)
    .find((message) => message.card?.quotaSwitch && !message.card.answered && !message.card.dismissed);

  /** Null on a probe timeout: a hung CLI must hold neither a card nor the request that answers one. */
  const described = async (engine: QuotaSwitchEngine): Promise<SelectableInstance | null> => {
    const snapshot = await new Promise<ProviderSnapshot | null>((resolve) => {
      const wait = after(PROBE_TIMEOUT_MS, () => resolve(null));
      // Wrapped so a probe that throws synchronously rejects.
      new Promise<ProviderSnapshot>((read) => read(engine.snapshot())).catch((): ProviderSnapshot => ({ state: "unavailable" }))
        .then((read) => { wait.cancel(); resolve(read); });
    });
    if (!snapshot) return null;
    const access = deps.access?.(engine.instanceId);
    return {
      instanceId: engine.instanceId, driverKind: engine.driverKind, snapshot, models: engine.models, enabled: engine.enabled !== false,
      capabilities: { effortLevels: engine.adapter.capabilities.effortLevels, modelVariants: engine.adapter.capabilities.modelVariants === true },
      ...(access ? { access } : {}),
    };
  };

  /** One rule for the card and for the answer. */
  const takeover = async (engine: QuotaSwitchEngine, bot: BotRecord, current: QuotaSwitchEngine | undefined, use?: RecoveryUse): Promise<ModelSelection | BackupSkip> => {
    // No current engine: no backup check can be made, so none passes.
    if (!current) return "not-configured";
    if (limited.has(engine.instanceId)) return "limited";
    if (recoveryCapabilityError(
      { driverKind: current.driverKind, capabilities: current.adapter.capabilities },
      { driverKind: engine.driverKind, capabilities: engine.adapter.capabilities },
      use,
    )) return "missing-capability";
    if (modelSwitchNeedsAsk(approvalModeFor(bot), current.driverKind, engine.driverKind)) return "needs-approval";
    const context = { refusal: () => deps.refusal?.(engine) };
    const instance = await described(engine);
    if (!instance) return "probe-timed-out";
    if (!readyToRun(instance, context)) return "not-ready";
    const selection = selectDefaultModelSelection([instance], undefined, context);
    return selection.instanceId && selection.model ? selection : "unknown-model";
  };

  /** The newest root: a backup engine's retry or a change of computer begins another root for the same request. */
  const rootOf = (threadId: string, request: QuotaRequest): string | undefined => coordinator.newestRoot(threadId, request.generations)?.id;

  const stillAsked = (threadId: string, request: QuotaRequest): boolean => deps.request(threadId) === request && !request.stopped;
  const sameModel = (a: ModelSelection, b: ModelSelection): boolean => a.instanceId === b.instanceId && a.model === b.model;

  const recovering = new WeakSet<QuotaRequest>();
  const safeToReplay = (botId: string, request: QuotaRequest, event: SettledTurn) =>
    enabled() && stillAsked(event.threadId, request) && !openCard(event.threadId) &&
    !heldBy(botId, event.threadId, rootOf(event.threadId, request)) &&
    canRecoverPartial(request, event, store.activePath(event.threadId));

  const weigh = (bot: BotRecord, scope: TakeoverScope, transient: boolean, use?: RecoveryUse) =>
    deps.takeover?.weighBackups(bot.id, bot.modelSelection, scope, approvalModeFor(bot),
      transient ? deps.startupBackups?.(bot) ?? [] : undefined, use);

  /** Moves the thread to `selection` and sends the person's message that hit the limit (or met a signed-out AI) again
   * there; the resend outcome once it switches, else why that AI cannot take it now. No await from the readiness check to the resend: the
   * gate, the switch and the resend see one state. */
  const continueOn = async (botId: string, threadId: string, selection: ModelSelection, request: QuotaRequest, build: { stale: boolean; from: ModelSelection; ran: boolean; refused: boolean }, resetsAt: number | undefined,
    scope: TakeoverScope, partial?: SettledTurn): Promise<Omit<SkippedBackup, "selection"> | { resent: Message | null }> => {
    const engines = deps.registry.instances();
    const engine = engines.find((candidate) => candidate.instanceId === selection.instanceId);
    const before = store.projectBotForTask(botId, threadId);
    const current = before && engines.find((candidate) => candidate.instanceId === before.modelSelection.instanceId);
    if (!before || !sameModelSelection(before.modelSelection, build.from)) return { why: "conversation-changed" };
    if (!engine || !current) return { why: "not-configured" };
    const recoveryUse = recoveryUseForBot(before, store.taskByThread(botId, threadId));
    const ready = engine.instanceId === current.instanceId ? selection : await takeover(engine, before, current, recoveryUse);
    if (typeof ready === "string") return { why: ready };
    const bot = store.projectBotForTask(botId, threadId);
    if (!bot || build.stale || !store.taskByThread(botId, threadId) || !stillAsked(threadId, request) || !sameModelSelection(bot.modelSelection, build.from)) return { why: "conversation-changed" };
    const transient = !!partial && partial[partialProviderFailure] !== 429;
    const policy = recoveryPolicy(request.recoveryLimits, current, transient ? undefined : scope, deps.configs?.() ?? {});
    if (request.recoveryLimits?.length && !policy.allows(engine)) return { why: "limited" };
    if (partial && !safeToReplay(botId, request, partial)) return { why: "conversation-changed" };
    const weighed = weigh(bot, scope, transient, recoveryUseForBot(bot, store.taskByThread(botId, threadId)));
    if (weighed && !weighed.backups.some((backup) => sameModel(backup, selection))) return { why: weighed.skipped.find((left) => sameModel(left.selection, selection))?.why ?? "not-configured" };
    const checked = deps.gate(bot, selection);
    if (!checked.ok) return { why: "switch-refused", detail: checked.error };
    try {
      const recovery = Boolean(partial || request.attemptedRecoveryModels?.length);
      if (recovery && deps.canRecoverOn?.(botId, threadId, checked.selection) === false) return { why: "not-ready" };
      const reset = deps.reset?.(bot.modelSelection, checked.selection);
      const switched = store.switchTaskModel(botId, threadId, checked.selection, false, false, recovery ? { ...reset, rewound: true } : reset);
      if (transient && switched) deps.retarget?.(botId, threadId, build.from, checked.selection, Boolean(switched.modelSelection));
    } catch (error) {
      return { why: "switch-refused", detail: error instanceof Error ? error.message : String(error) };
    }
    if (!transient) deps.takeover?.moved(botId, threadId, before.modelSelection, checked.selection, resetsAt, scope);
    const name = engine.instanceId === current.instanceId ? `${nameOf(engine)} ${checked.selection.model}` : nameOf(engine);
    const why = scope === "signed-out" ? `while ${nameOf(current)} is signed out` : "after hitting the usage limit";
    const held = heldBy(botId, threadId, rootOf(threadId, request)) ?? (build.ran ? "ran" : null);
    const original = held ? undefined : resendable(store, threadId, request.messageId);
    const continuing = () => notice(threadId, `switched to ${name}. Your request is still under way here and continues on ${name}.`, true, false, { key: "chat.notice.backupRequestUnderWay", params: { name } });
    if (held === "ran") notice(threadId, `switched to ${name}. Part of your request had already run, so it was not sent again. Send what is still to do.`, false, false, { key: "chat.notice.backupAlreadyRan", params: { name } });
    else if (held === "card") notice(threadId, `switched to ${name}. Your request waits on a card above and continues on ${name} once you act on it.`, true, false, { key: "chat.notice.backupCardWaiting", params: { name } });
    else if (held === "runtime") continuing();
    else if (held === "busy") notice(threadId, `switched to ${name}. This conversation is working, so your message was not sent again.`, true, false, { key: "chat.notice.backupConversationBusy", params: { name } });
    else if (held === "question") {
      notice(threadId, `switched to ${name}. A teammate's question is waiting for your answer in this conversation, so your message was not sent again. Answer it, then send your message again.`, false, false, { key: "chat.notice.backupQuestionWaiting", params: { name } });
    } else if (!original) {
      notice(threadId, `switched to ${name}, but your message could not be found to send again. Send it again.`, false, false, { key: "chat.notice.backupMessageMissing", params: { name } });
    } else {
      const refused = build.refused ? noticeFailure("chat.notice.backupAccountRefused", { from: nameOf(current), to: name }) : null;
      if (transient) continuing();
      else notice(threadId, refused?.message ?? `continuing on ${name} ${why}`, true, false, refused?.text ?? { key: scope === "signed-out" ? "chat.notice.backupContinuingSignedOut" : "chat.notice.backupContinuingLimit", params: { name, engine: nameOf(current) } });
      try {
        const replyTo = original.replyToId ? store.messagesFor(threadId).find(message => message.id === original.replyToId) : undefined;
        const spoken = spokenLineFields(original.via, original.callId);
        const receipt = partial || request.attemptedRecoveryModels?.length
          ? await deps.resend(botId, threadId, original, replyTo, spoken, recoveryAttempts([...(request.attemptedRecoveryModels ?? [])], build.from, checked.selection), policy.limits)
          : await deps.resend(botId, threadId, original, replyTo, spoken);
        return { resent: await receipt.dispatched ? original : null };
      } catch (error) {
        if (store.taskByThread(botId, threadId)) notice(threadId, `could not continue on ${name}: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`, false, false, { key: "chat.notice.backupCouldNotContinue", params: { name, error: (error instanceof Error ? error.message : String(error)).slice(0, 200) } });
      }
    }
    return { resent: null };
  };

  /** A turn its AI's usage limit refused, or that met its AI signed out: the person's own message carries on with the
   * first AI that can take it, the person hears once for this stretch what carries on meanwhile (a sign-out also in this
   * conversation, where signing in fixes it), and the AI's later turns go there too until the limit resets or it is
   * signed in again (the turn start's own check). */
  const turnFailed = async (bot: BotRecord, event: SettledTurn, internal: boolean, settled?: Promise<unknown>): Promise<Message | null> => {
    const { threadId } = event;
    try {
      // Read before any await: the record is this turn's only now.
      const request = deps.request(threadId);
      const flags = deps.turnStops.read?.(threadId, event.turnId)?.flags;
      const cause = deps.turnStops.failureCause(event);
      const partial = event[partialProviderFailure] !== undefined;
      const transient = partial && event[partialProviderFailure] !== 429;
      const scope = partial ? "engine" : turnLimitScope(event, flags, cause);
      if (!scope) return null;
      const thread = store.projectBotForTask(bot.id, threadId) ?? bot;
      const from = thread.modelSelection;
      if (partial) {
        if (!ownRequest(request, event.turnId, internal) || recovering.has(request) ||
          (request.dispatchedSelection && !sameModel(request.dispatchedSelection, from))) return null;
        recovering.add(request);
      }
      if (!transient && scope === "engine") limited.add(from.instanceId);
      // OMB_QUOTA_SWITCH=0: nothing carries on by itself; the person still hears once that the bot waits.
      const { backups: available, skipped } = enabled() ? weigh(thread, scope, transient, recoveryUseForBot(thread, store.taskByThread(bot.id, threadId))) ?? { backups: [], skipped: [] } : { backups: [], skipped: [] };
      const backups = request?.attemptedRecoveryModels?.length
        ? untriedBackups(available, from, [...request.attemptedRecoveryModels])
        : available;
      const resetsAt = scope === "signed-out" ? undefined : flags?.limitResetsAt ?? deps.takeover?.modelHeld?.(from)?.resetsAt;
      // A sign-out is told once, first and without a backup's name: what the person must do is sign in again.
      const told = scope === "signed-out" ? deps.takeover?.tell(thread, from, { scope }) : undefined;
      if (told) {
        const row = notice(threadId, told, true, true);
        deps.signedOutNotice?.(threadId, from.instanceId, row);
      }
      const tell = (backup?: ModelSelection) => {
        if (!transient && scope !== "signed-out") deps.takeover?.tell(thread, from, { ...(resetsAt ? { resetsAt } : {}), scope, ...(backup ? { backup } : {}) });
      };
      const own = ownRequest(request, event.turnId, internal);
      const relayed = request?.messageId && store.messagesFor(threadId).find((message) => message.id === request.messageId)?.peerAsk;
      if (!own || !request || relayed || !enabled() || openCard(threadId)) {
        if (!transient) deps.takeover?.passedOver(thread, from, scope, skipped);
        tell(backups[0]);
        return null;
      }
      const recovery = backups.length && (partial || request.attemptedRecoveryModels?.length);
      const build = { threadId, stale: false, from, ran: false, refused: scope === "signed-out" && flags?.accountRefused === true, ...(recovery ? { recovery: request } : {}) };
      building.add(build);
      try {
        await settled;
        if (!stillAsked(threadId, request)) return null;
        // Rows land until the turn's conversation has settled: a file it made, the last of its reply, and a routine's
        // report held back while the conversation worked, which this turn did not run.
        const path = store.activePath(threadId);
        const asked = path.findIndex((message) => message.id === request.messageId);
        if (partial && !safeToReplay(bot.id, request, event)) return null;
        build.ran = !partial && asked >= 0 && !nothingRan(path.slice(asked + 1).filter((message) => !message.automation), 0, event.turnId, cause);
        for (const selection of backups) {
          const why = await continueOn(bot.id, threadId, selection, request, build, resetsAt, scope, partial ? event : undefined);
          if ("resent" in why) {
            tell(selection);
            return why.resent;
          }
          skipped.push({ selection, ...why });
        }
      } finally {
        building.delete(build);
        if (!transient) deps.takeover?.passedOver(thread, from, scope, skipped);
      }
      tell();
      return null;
    } catch (error) {
      console.warn(`quota switch: could not continue ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  const turnSucceeded = (bot: BotRecord, threadId: string): void => {
    limited.delete(bot.modelSelection.instanceId);
    for (const build of building) if (build.threadId === threadId) build.stale = true;
    try {
      const open = openCard(threadId);
      if (open?.card) store.patchMessage(threadId, open.id, { card: { ...open.card, answered: "unavailable", dismissed: true } });
    } catch (error) {
      console.warn(`quota switch: stale card left open in ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /** "question": a teammate's waiting question would take the resend as its answer. "busy": a thread already on the
   * chosen engine never meets the switch gate, and its running turn may be the same message typed again. */
  const heldBy = (botId: string, threadId: string, rootId: string | undefined): "card" | "runtime" | "busy" | "question" | null => {
    const root = rootId ? coordinator.node(rootId) : undefined;
    if (root && !ENDED.has(root.status)) return root.cards?.length ? "card" : "runtime";
    if (deps.busy(botId, threadId)) return "busy";
    const asked = coordinator.inThread(threadId, { open: true }).some((node) => node.parentId !== undefined
      && node.status === "waiting" && node.question !== undefined && !node.cards?.length);
    return asked ? "question" : null;
  };

  /** True once the thread runs on the engine; only then is the offer spent. */
  const decide = async (botId: string, threadId: string, cardId: string, chosen: QuotaSwitchCardData["engines"][number]): Promise<boolean> => {
    const offer = () => {
      const card = store.messagesFor(threadId).find((message) => message.id === cardId)?.card;
      return card?.quotaSwitch && !card.answered && !card.dismissed ? card : undefined;
    };
    /** Rewrites the card even when unchanged: a client folds it on press and must show it open again. */
    const refuse = (why: string, left: (card: NonNullable<Message["card"]>) => Partial<NonNullable<Message["card"]>> = () => ({})): false => {
      const card = offer();
      if (!card) return false;
      notice(threadId, why, false);
      store.patchMessage(threadId, cardId, { card: { ...card, ...left(card) } });
      return false;
    };
    const closed = () => ({ answered: "unavailable", dismissed: true });
    if (!enabled()) return refuse("continuing with another AI is switched off — nothing switched.", closed);
    const engines = deps.registry.instances();
    const engine = engines.find((candidate) => candidate.instanceId === chosen.instanceId);
    if (!engine) {
      const rest = (offer()?.quotaSwitch!.engines ?? []).filter((other) => other.instanceId !== chosen.instanceId);
      if (!rest.length) return refuse(`${chosen.name} is no longer configured, and the card offered no other AI — nothing switched.`, closed);
      return refuse(`${chosen.name} is no longer configured — nothing switched.`,
        (card) => ({ options: [...rest.map((other) => other.name), NOT_NOW], quotaSwitch: { ...card.quotaSwitch!, engines: rest } }));
    }
    const before = store.projectBotForTask(botId, threadId);
    if (!before) return false;
    const current = engines.find((candidate) => candidate.instanceId === before.modelSelection.instanceId);
    if (!current) return refuse("this conversation's own AI is no longer configured here, so no other AI can be checked against it — nothing switched. Choose a model for this conversation instead.", closed);
    const selection = await takeover(engine, before, current, recoveryUseForBot(before, store.taskByThread(botId, threadId)));
    // No await from here to the resend: the gate, the switch and the resend must see one state.
    const card = offer();
    const bot = store.projectBotForTask(botId, threadId);
    if (!card || !bot) return false;
    if (selection === "probe-timed-out") return refuse(`${chosen.name} did not answer in time — nothing switched. Try again in a moment.`);
    if (typeof selection === "string") return refuse(`${chosen.name} is no longer available — nothing switched.`);
    const already = bot.modelSelection.instanceId === selection.instanceId;
    if (!already) {
      const checked = deps.gate(bot, selection);
      if (!checked.ok) return refuse(`could not switch to ${chosen.name} — ${checked.error}`);
      try {
        store.switchTaskModel(botId, threadId, checked.selection, false, false, deps.reset?.(bot.modelSelection, checked.selection));
      } catch {
        return refuse(`could not switch to ${chosen.name} — the model switch could not be saved.`);
      }
    }
    store.patchMessage(threadId, cardId, { card: { ...card, answered: "answer", answeredText: chosen.name } });
    const now = `${already ? "already on" : "switched to"} ${chosen.name}`;
    const held = heldBy(botId, threadId, card.quotaSwitch!.rootId);
    const original = held ? undefined : resendable(store, threadId, card.quotaSwitch!.messageId);
    if (held === "card") notice(threadId, `${now}. Your request waits on a card above and continues on ${chosen.name} once you act on it.`, true);
    else if (held === "runtime") notice(threadId, `${now}. Your request is still under way here and continues on ${chosen.name}.`, true);
    else if (held === "busy") notice(threadId, `${now}. This conversation is working, so your message was not sent again.`, true);
    else if (held === "question") {
      notice(threadId, `${now}. A teammate's question is waiting for your answer in this conversation, so your message was not sent again — answer it, then send your message again.`, false);
    } else if (!original) {
      notice(threadId, `${now}, but the message that hit quota could not be found to resend — send it again.`, false);
    } else {
      notice(threadId, `continuing on ${chosen.name} after hitting quota`, true);
      try {
        await deps.resend(botId, threadId, original, original.replyToId ? store.messagesFor(threadId).find((message) => message.id === original.replyToId) : undefined, spokenLineFields(original.via, original.callId));
      } catch (error) {
        if (store.taskByThread(botId, threadId)) {
          notice(threadId, `could not continue on ${chosen.name} — ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`, false);
        }
      }
    }
    return true;
  };

  const answer: QuotaSwitch["answer"] = (threadId, requestId, behavior, message) => {
    const cardMessage = store.messagesFor(threadId).find((candidate) => candidate.card?.requestId === requestId);
    const card = cardMessage?.card;
    const offer = card?.quotaSwitch;
    if (!cardMessage || !card || !offer || card.answered || card.dismissed) return null;
    const index = behavior === "answer" && typeof message === "string" ? card.options.indexOf(message) : -1;
    const chosen = index >= 0 ? offer.engines[index] : undefined;
    const bot = store.botByThread(threadId);
    if (!chosen || !bot) {
      store.patchMessage(threadId, cardMessage.id, { card: { ...card, answered: "answer", answeredText: NOT_NOW } });
      return Promise.resolve(behavior === "answer" ? "answered" : "rejected");
    }
    let deciding = answering.get(requestId);
    if (!deciding) {
      deciding = decide(bot.id, threadId, cardMessage.id, chosen)
        .then((switched): QuotaAnswer => switched ? "answered" : "unavailable", (error): QuotaAnswer => {
          console.warn(`quota switch: answer for ${threadId} failed: ${error instanceof Error ? error.message : String(error)}`);
          return "unavailable";
        })
        .finally(() => answering.delete(requestId));
      answering.set(requestId, deciding);
    }
    return deciding;
  };

  return { recoveryPending, turnFailed, turnSucceeded, answer };
}
