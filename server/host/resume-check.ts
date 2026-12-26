import { createHash } from "node:crypto";
import { contextWindowFor, lastContextReading } from "../context-budget.ts";
import { DEFAULT_REBUILD_BYTES, replayToolCalls, selectReplay } from "../context-rebuild.ts";
import { Handoffs, isContextMessage, type ContextMessage } from "../delta-context.ts";
import type { CodexSessionRoute } from "../drivers/codex-catalog.ts";
import { isFreshStart, sinceFreshStart } from "../fresh-start.ts";
import { resumePlan } from "../resume-plan.ts";
import type { BotRecord, Message, Store, TaskRecord } from "../store.ts";
import { replaysNatively } from "../turn-context.ts";
import type { CompactConversationInput } from "./conversation-compaction.ts";

/** About half the window at four bytes a token, leaving the rest to the instructions, tools and the turn's own work. */
const EVERY_TURN_BYTES_PER_WINDOW_TOKEN = 2;

type Compaction = NonNullable<Parameters<typeof selectReplay>[1]>["compaction"];
type TurnEngine = {
  instance: Parameters<typeof lastContextReading>[0] & { driverKind: Parameters<typeof replaysNatively>[0]; models?: Parameters<typeof contextWindowFor>[1] };
  model: string | undefined;
  task: Parameters<typeof lastContextReading>[2];
};

export interface ResumeCheckDeps {
  store: Pick<Store, "taskByThread" | "activePath">;
  directContext(bot: BotRecord, threadId: string, messages: Message[]): ContextMessage[];
  latestCompaction(messages: readonly Message[]): Compaction;
  context(): { rebuildBytes?: number; replayToolHistory?: boolean } | undefined;
  everyBotRules(): string | undefined;
  sectionPrompt(section: string | undefined): string;
  folderToFollow(bot: BotRecord, threadId: string, task: TaskRecord, driverKind: string): string | undefined;
  externalMarker(lastInstanceId: string | undefined): string | undefined;
  strictResume(instanceId: string): boolean;
  codexRoute?(instanceId: string): CodexSessionRoute | undefined;
  currentBot(botId: string, threadId: string): BotRecord | null;
}

export function createResumeCheck(deps: ResumeCheckDeps) {
  const replayInputs = (bot: BotRecord, threadId: string, activeMessages: Message[], skip: ReadonlySet<string>, engine?: TurnEngine) => {
    const context = deps.directContext(bot, threadId, activeMessages);
    const record = deps.latestCompaction(activeMessages);
    const settings = deps.context();
    // Bounds the conversation's text; the engine's replayed tool calls and results come on top, and compaction, timed by
    // the whole request's size, folds both. Only an engine sent the history with every request gets it this way.
    const window = engine && replaysNatively(engine.instance.driverKind)
      ? contextWindowFor(engine.model, engine.instance.models, lastContextReading(engine.instance, engine.model, engine.task)?.window) : undefined;
    const bounds = window ? { budgetBytes: Math.max(DEFAULT_REBUILD_BYTES, Math.floor(window * EVERY_TURN_BYTES_PER_WINDOW_TOKEN)), maxMessages: Number.MAX_SAFE_INTEGER, stable: true } : {};
    const selection = selectReplay(context, { ...bounds, ...(settings?.rebuildBytes ? { budgetBytes: settings.rebuildBytes } : {}), excludedIds: skip, compaction: record, tools: replayToolCalls(activeMessages, settings) });
    return { context, replayable: context.filter((m) => !skip.has(m.id)), record, selection };
  };

  // What a resumed session keeps from its launch; Codex reasserts model and provider on resume, but an in-flight turn and an omitted effort keep the prior selection.
  const sessionConfigFor = (bot: BotRecord, driverKind: string, model: string | undefined, effort: string | undefined) => {
    const rules = deps.everyBotRules()?.trim();
    const persistentConfig = [bot.name, bot.title, bot.description, deps.sectionPrompt(bot.section), ...(rules ? [rules] : []), ...(driverKind === "codex" ? [model, effort ?? null] : [])];
    return (soul: string | undefined): string => createHash("sha256").update(JSON.stringify([...persistentConfig, soul])).digest("hex").slice(0, 16);
  };

  const nextTurnResumes = (input: CompactConversationInput, session: string): boolean => {
    const { threadId, instance } = input;
    const bot = deps.currentBot(input.bot.id, threadId);
    const task = deps.store.taskByThread(input.bot.id, threadId);
    if (!bot || !task || bot.modelSelection.instanceId !== instance.instanceId) return false;
    const { model, effort } = bot.modelSelection;
    const { context, replayable, record, selection } = replayInputs(bot, threadId, sinceFreshStart(deps.store.activePath(threadId)), input.excludedIds);
    const strictResume = deps.strictResume(instance.instanceId);
    const plan = resumePlan({ task, instanceId: instance.instanceId, driverKind: instance.driverKind, model,
      codexRoute: instance.driverKind === "codex" ? deps.codexRoute?.(instance.instanceId) : undefined,
      strictResume, refreshesPrompt: strictResume && instance.driverKind === "claudeAgent", compacted: selection.compacted, recordId: record?.id,
      folderChanged: deps.folderToFollow(bot, threadId, task, instance.driverKind) !== undefined, contextOrder: context.map((m) => m.id), replayable,
      externalMarker: deps.externalMarker(task.lastInstanceId), coordinationResumed: false, effort });
    return plan.cursor === session && plan.resumes(sessionConfigFor(bot, instance.driverKind, model, effort)(bot.soul));
  };

  return { replayInputs, sessionConfigFor, nextTurnResumes };
}


export function codexSessionRoute(config: unknown, auth?: string | null): CodexSessionRoute {
  const raw = config as { endpoint?: unknown; managed?: unknown } | undefined;
  return {
    routedProvider: raw?.endpoint ? "openmaus_endpoint" : raw?.managed ? "openmaus_company" : undefined,
    plan: auth === "browser-pkce",
  };
}

export function latestCompaction(messages: readonly Message[]) {
  const record = messages.findLast(message => message.kind === "compaction" && message.compaction && !isFreshStart(message));
  return record?.compaction ? { ...record.compaction, id: record.id } : undefined;
}

export function createSessionHandoffs(store: Store) {
  return new Handoffs({
    order: (threadId) => sinceFreshStart(store.activePath(threadId)).filter(isContextMessage).map((m) => m.id),
    read: (botId, threadId, instanceId) => store.taskByThread(botId, threadId)?.handedMessages?.[instanceId],
    write: (botId, threadId, instanceId, state) => store.setHandedMessages(botId, threadId, instanceId, state),
    invalidate: (botId, threadId, instanceId, session) => {
      const cursors = store.taskByThread(botId, threadId)?.resumeCursors;
      if (!cursors || cursors[instanceId] !== session) return;
      const next = { ...cursors }; delete next[instanceId];
      store.patchTask(botId, threadId, { resumeCursors: next });
    },
    replies: (threadId, turnId) => store.activePath(threadId)
      .filter((m) => m.role === "bot" && m.kind === "text" && !m.from && m.turnId === turnId).map((m) => m.id),
  });
}
