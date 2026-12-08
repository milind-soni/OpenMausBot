import { draftSummary, foldPoint } from "../compaction-summary.ts";
import { compactBudget, contextWindowFor, lastContextReading, shouldCompact } from "../context-budget.ts";
import { MAX_SUMMARY_BYTES, selectReplay } from "../context-rebuild.ts";
import type { ModelCatalog } from "../contracts.ts";
import type { EngineCompactCheck, EngineCompactOutcome } from "./warm-summary-host.ts";
import { handedStateUsable, type ContextMessage } from "../delta-context.ts";
import { sinceFreshStart } from "../fresh-start.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";

const positive = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const set = (value: string | undefined) => Boolean(value && !/^(0|false|no|off)$/i.test(value.trim()));

/** Claude Code 2.1 turns its own compaction off with DISABLE_AUTO_COMPACT or DISABLE_COMPACT in its environment. */
export function claudeCompactionDisabled(env: Record<string, string | undefined>): boolean {
  return set(env.DISABLE_AUTO_COMPACT) || set(env.DISABLE_COMPACT);
}

/** An engine that compacts itself does so below its limit (Claude Code about 33k tokens under its compaction window, Codex
 * at 90% of the model's window), so a session measured this close to the limit was not compacted by its engine. */
export function foldBackstop(window: number, nativeCompactAt?: number): number {
  const limit = positive(nativeCompactAt) ? Math.min(window, nativeCompactAt) : window;
  return Math.floor(Math.max(limit - 10_000, limit * 0.95));
}

/** When OpenMausBot's own fold runs before a turn. An engine that compacts its own session keeps that session: the fold
 * is only the guard for a session its engine left uncompacted. `context.compactAt` set by the person applies to every engine. */
export function foldDue(input: {
  engineCompacts: boolean; configuredCompactAt?: number; contextTokens?: number; estimatedBytes: number;
  window: number; nativeCompactAt?: number; floor?: number; idleFraction?: number;
}): boolean {
  const { window, nativeCompactAt } = input;
  if (input.engineCompacts && !positive(input.configuredCompactAt)) {
    return positive(input.contextTokens) && input.contextTokens >= foldBackstop(window, nativeCompactAt);
  }
  return shouldCompact({ contextTokens: input.contextTokens, estimatedBytes: input.estimatedBytes,
    budget: compactBudget(window, input.configuredCompactAt, nativeCompactAt) * (input.idleFraction ?? 1), floor: input.floor, window, nativeCompactAt });
}

/** A harness fold keeps only the last two exchanges and summarizes the rest, so a reading taken after it should sit far
 * below what the fold measured. A reading back this close to the fold's own `tokensBefore` means the context refills
 * every turn — something in it (a file that was read, a tool's output) is too large to fold away — and folding again
 * only thrashes: fold, refill, fold, within a few turns each time. */
export function foldThrashing(tokensBefore: number | undefined, tokensNow: number | undefined): boolean {
  return positive(tokensBefore) && positive(tokensNow) && tokensNow >= tokensBefore * 0.9;
}

interface CompactionInstance {
  instanceId: string;
  driverKind: string;
  models?: ModelCatalog;
  adapter: { capabilities: { contextReading?: "meter"; nativeCompaction?: boolean }; compactSession?: unknown };
}

export interface CompactConversationInput {
  bot: BotRecord; threadId: string; generation: string; instance: CompactionInstance; model: string;
  excludedIds: ReadonlySet<string>; manual: boolean; idle?: AbortSignal;
  /** The turn this runs before resumes a coordination, which decides on its own whether it carries on the session. */
  coordinationResumed?: boolean;
}

export interface ConversationCompactionDeps {
  store: Pick<Store, "taskByThread" | "activePath" | "patchTask" | "appendMessage">;
  context(): { autoCompact?: boolean; compactAt?: number } | undefined;
  directContext(bot: BotRecord, threadId: string, messages: Message[]): ContextMessage[];
  latestCompaction(messages: readonly Message[]): ({ id: string; firstKeptId?: string } & Record<string, unknown>) | undefined;
  /** Where the engine compacts by itself, in tokens, when OpenMausBot set that point. */
  nativeCompactTokens(instance: CompactionInstance, model: string): number | undefined;
  /** False for an engine whose own compaction is switched off in its environment. */
  engineCompactionOn(instance: CompactionInstance): boolean;
  /** The engine's own compaction of this conversation's session, asked for by the person; `skipped` when it has none to offer now. */
  engineCompact(target: { botId: string; threadId: string; instanceId: string }, signal: AbortSignal, check: EngineCompactCheck): Promise<EngineCompactOutcome>;
  /** Whether the conversation's next turn carries on `session`, by the decision that turn makes before it dispatches. */
  resumesSession(input: CompactConversationInput, session: string): boolean;
  /** The in-flight turn's prompt reached the engine: the delivery record takes the turn's messages in. */
  confirmDelivery(threadId: string, turnId: string | undefined, instanceId: string): void;
  /** The engine instance behind an id, while it is still configured. */
  instance(instanceId: string): CompactionInstance | null | undefined;
  /** The engine instance and model the conversation's next turn would run on now. */
  currentSelection(botId: string, threadId: string): { instanceId: string; model: string | null } | undefined;
  generateText(botId: string, instance: CompactionInstance): ((prompt: string, options?: { signal?: AbortSignal; threadId?: string }) => Promise<string>) | undefined;
  claimIsCurrent(botId: string, generation: string, threadId: string): boolean;
  controllers: Map<string, { generation: string; controller: AbortController }>;
  cancelled(reason: string): Error;
  idleFraction: number;
  /** Told true when a summary of a conversation someone is waiting on starts, and false once it is written, failed or stopped. */
  summarizing?(threadId: string, active: boolean): void;
}

export function createConversationCompaction(deps: ConversationCompactionDeps) {
  const { store } = deps;

  const engineCompactedThrough = (input: CompactConversationInput, task: { resumeCursors: Record<string, unknown>; engineCompacted?: { instanceId: string; session: string; throughId: string } }, history: ContextMessage[]): number => {
    const marked = task.engineCompacted;
    if (!marked || input.coordinationResumed || marked.instanceId !== input.instance.instanceId || task.resumeCursors[marked.instanceId] !== marked.session) return -1;
    return deps.resumesSession(input, marked.session) ? history.findIndex((entry) => entry.id === marked.throughId) : -1;
  };

  const receivedThrough = (botId: string, threadId: string, instanceId: string, context: ContextMessage[]) => {
    const task = store.taskByThread(botId, threadId);
    const session = task?.resumeCursors[instanceId];
    const handed = task?.handedMessages?.[instanceId];
    if (typeof session !== "string" || !handed?.through || !handedStateUsable(handed, session, context.map((entry) => entry.id))) return undefined;
    return { instanceId, session, throughId: handed.through };
  };

  const noteEngineCompaction = (bot: BotRecord | undefined, threadId: string, turnId: string | undefined, reportedInstanceId: string | undefined, notice: () => void): void => {
    notice();
    if (!bot) return;
    const instanceId = reportedInstanceId ?? store.taskByThread(bot.id, threadId)?.lastInstanceId;
    const instance = instanceId === undefined ? undefined : deps.instance(instanceId);
    if (instanceId === undefined || !instance?.adapter.compactSession || instance.adapter.capabilities.nativeCompaction === true) return;
    deps.confirmDelivery(threadId, turnId, instanceId);
    const context = deps.directContext(bot, threadId, sinceFreshStart(store.activePath(threadId)));
    const through = receivedThrough(bot.id, threadId, instanceId, context);
    if (through) store.patchTask(bot.id, threadId, { engineCompacted: through });
  };

  return Object.assign(async function compactConversation(input: CompactConversationInput): Promise<void> {
    const { bot, threadId, generation, instance, model, excludedIds, manual, idle } = input;
    const task = store.taskByThread(bot.id, threadId);
    const settings = deps.context();
    if (!task || (!manual && settings?.autoCompact === false)) return;
    const messages = sinceFreshStart(store.activePath(threadId));
    const context = deps.directContext(bot, threadId, messages);
    const record = deps.latestCompaction(messages) as ({ id: string; firstKeptId?: string; summary: string; foldedThroughId?: string; by?: string; tokensBefore?: number } | undefined);
    // A retry must apply the existing record before considering another fold.
    if (!manual && record && record.id !== task.appliedCompactionId) return;
    if (manual && record?.id === messages.at(-1)?.id && !record?.firstKeptId) return;
    if (manual && messages.at(-1)?.kind === "compaction" && messages.at(-1)?.engineCompaction) return;
    const selected = selectReplay(context, {
      budgetBytes: Math.max(1_024, context.reduce((n, entry) => n + Buffer.byteLength(entry.text) + 16, 0) + 4 * MAX_SUMMARY_BYTES + 1_024),
      maxMessages: Number.MAX_SAFE_INTEGER, excludedIds, compaction: record as never,
    });
    const history = selected.transcript.filter(entry => entry.id);
    if (!history.length) return;
    const measurement = lastContextReading(instance, model, task);
    const window = contextWindowFor(model, instance.models, measurement?.window);
    const bytes = history.reduce((n, entry) => n + Buffer.byteLength(entry.text), 0);
    let floor = task.contextFloor, seededFloor = false;
    if (record && record.id === task.appliedCompactionId && floor === undefined && measurement?.tokens) {
      floor = measurement.tokens;
      seededFloor = true;
      if (!manual) store.patchTask(bot.id, threadId, { contextFloor: floor });
    }
    const engineCompacts = instance.adapter.capabilities.nativeCompaction === true && deps.engineCompactionOn(instance);
    const compactedAt = !engineCompacts && !manual ? engineCompactedThrough(input, task, history) : -1;
    const timedBytes = compactedAt < 0 ? bytes : history.slice(compactedAt + 1).reduce((n, entry) => n + Buffer.byteLength(entry.text), 0);
    if (!manual && !foldDue({ engineCompacts, configuredCompactAt: settings?.compactAt, contextTokens: measurement?.tokens, estimatedBytes: timedBytes,
      window, nativeCompactAt: deps.nativeCompactTokens(instance, model), floor, idleFraction: idle ? deps.idleFraction : 1 })) return;
    // A fold that did not shrink the context refills within a few turns and would fold again each time. Say what is
    // happening once, and leave the conversation for the person instead of thrashing. Compact now still folds.
    if (!manual && record?.by === "harness" && foldThrashing(record.tokensBefore, measurement?.tokens)) {
      const note = serverLine(conversationLanguage(threadId), "server.compaction.thrashing");
      if (!messages.some((m) => m.kind === "activity" && m.tool?.name === note)) {
        store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: note, ok: false } });
      }
      return;
    }
    const fold = manual ? { folded: history, firstKeptId: "" } : foldPoint(history);
    if (!fold) return;
    const foldedThroughId = manual
      ? context.findLast(entry => !excludedIds.has(entry.id))?.id
      : fold.folded.at(-1)?.id;
    if (!foldedThroughId) return;
    const prefix = JSON.stringify(messages);
    const controller = new AbortController();
    idle?.addEventListener("abort", () => controller.abort(), { once: true });
    if (idle?.aborted) controller.abort();
    deps.controllers.set(threadId, { generation, controller });
    // Someone waits on this summary (not an idle one): the status line says so until every way out below, in the finally.
    let shown = false;
    try {
      const asksEngine = manual && deps.engineCompactionOn(instance) && (engineCompacts || instance.adapter.compactSession !== undefined);
      const engine = asksEngine ? await deps.engineCompact({ botId: bot.id, threadId, instanceId: instance.instanceId }, controller.signal, {
        model, compactAtSet: positive(settings?.compactAt), resumes: (session) => deps.resumesSession(input, session), selectionNow: () => deps.currentSelection(bot.id, threadId),
        current: () => deps.claimIsCurrent(bot.id, generation, threadId),
        ...(engineCompacts ? {} : { boundary: () => receivedThrough(bot.id, threadId, instance.instanceId, context) }),
      }) : "skipped";
      controller.signal.throwIfAborted();
      if (engine !== "skipped") return;
      if (seededFloor && manual) store.patchTask(bot.id, threadId, { contextFloor: floor });
      if (!idle && deps.summarizing) { shown = true; deps.summarizing(threadId, true); }
      const summary = await draftSummary(fold.folded, { signal: controller.signal, threadId, generateText: deps.generateText(bot.id, instance) });
      if (!idle && !deps.claimIsCurrent(bot.id, generation, threadId)) throw deps.cancelled("context summarization stopped");
      controller.signal.throwIfAborted();
      if (prefix !== JSON.stringify(sinceFreshStart(store.activePath(threadId)).slice(0, messages.length))) {
        if (manual) throw new Error("the conversation changed during summarization — please retry");
        return;
      }
      store.appendMessage(threadId, {
        role: "bot", kind: "compaction",
        compaction: { summary, firstKeptId: fold.firstKeptId, foldedThroughId,
          tokensBefore: measurement?.tokens ?? Math.ceil(bytes / 4), by: manual ? "person" : "harness" },
      }, { kind: "compaction.append", key: `${threadId}:${messages.at(-1)?.id}:${fold.firstKeptId}` });
    } finally {
      if (shown) deps.summarizing?.(threadId, false);
      if (deps.controllers.get(threadId)?.generation === generation) deps.controllers.delete(threadId);
    }
  }, { noteEngineCompaction });
}
