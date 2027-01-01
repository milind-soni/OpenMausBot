import type { LiveStep } from "../../shared/turn-progress.ts";
import type { WireMessage, WireToolDiff } from "../../shared/wire.ts";
import { nativeToolIdentity } from "../harness/event-redaction.ts";
import { redactWireToolDiff } from "../drivers/acp/edit-diff-redact.ts";
import { redactSecretsInText } from "../redact.ts";

type ToolActivity = NonNullable<WireMessage["tool"]>;

function cleanDiff(diff: WireToolDiff, clean: (text: string) => string): WireToolDiff {
  return redactWireToolDiff(diff, clean);
}

export interface ToolActivityPatch {
  name?: string;
  spoken?: string;
  summary?: string;
  displaySummary?: string;
  input?: string;
  step?: LiveStep;
  diff?: WireToolDiff;
  whose?: { person: string; app: string };
}

export function patchToolActivity(existing: ToolActivity, patch: ToolActivityPatch, botId?: string): ToolActivity {
  const clean = (text: string) => redactSecretsInText(text, botId);
  const name = patch.name !== undefined ? clean(patch.name) : existing.name;
  const summary = patch.summary !== undefined ? clean(patch.summary) : existing.summary;
  const displaySummary = patch.displaySummary !== undefined ? clean(patch.displaySummary) : existing.displaySummary;
  const input = patch.input !== undefined ? clean(patch.input) : existing.input;
  const rawStep = patch.step ?? existing.step;
  const step: LiveStep | undefined = rawStep
    ? {
        ...rawStep,
        target: clean(rawStep.target),
        ...(rawStep.detail !== undefined ? { detail: clean(rawStep.detail) } : {}),
      }
    : undefined;
  const spoken = patch.spoken !== undefined ? clean(patch.spoken) : existing.spoken;
  const diff = patch.diff !== undefined ? cleanDiff(patch.diff, clean) : existing.diff;
  const whose = patch.whose ?? existing.whose;
  return {
    ...existing,
    name,
    ...(spoken !== undefined ? { spoken } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(displaySummary !== undefined ? { displaySummary } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(diff !== undefined ? { diff } : {}),
    ...(whose !== undefined ? { whose } : {}),
  };
}

export interface ToolActivityHost {
  turnMessages: ReturnType<typeof createToolTurnMessages>;
  messagesFor(threadId: string): ReadonlyArray<{ id: string; tool?: ToolActivity }>;
  patchMessage(threadId: string, messageId: string, patch: { tool: ToolActivity }): unknown;
  bridgedTitle(threadId: string, title: string, input?: string): string;
  narrate(name: string): string | null | undefined;
  scrub(text: string, botId?: string): string;
  whose(threadId: string, name: string, input?: string): { whose?: { person: string; app: string } };
}

export interface ToolActivityStartEvent {
  threadId: string;
  eventId?: string;
  itemId?: string;
  itemType?: string;
  providerInstanceId?: string;
  title?: string;
  summary?: string;
  displaySummary?: string;
  input?: string;
  step?: LiveStep;
  diff?: WireToolDiff;
}

export interface ToolActivityUpdateEvent {
  threadId: string;
  itemId?: string;
  itemType?: string;
  title?: string;
  summary?: string;
  displaySummary?: string;
  input?: string;
  step?: LiveStep;
  diff?: WireToolDiff;
}

export type PushToolMessage = (message: { role: "bot"; kind: "activity"; tool: ToolActivity; turnId?: string }) => { id: string };

/** Persists a new running tool activity message and records its turn ownership for later updates. */
export function startToolActivity(
  host: ToolActivityHost,
  event: ToolActivityStartEvent,
  turnId: string | undefined,
  botId: string | undefined,
  pushMessage: PushToolMessage,
): void {
  if (event.itemType !== "tool") return;
  const name = host.bridgedTitle(event.threadId, event.title ?? "tool", event.input);
  const native = nativeToolIdentity(event);
  const canonicalName = native
    ? host.bridgedTitle(event.threadId, native.title ?? "tool", native.input)
    : name;
  const diff = event.diff ? cleanDiff(event.diff, (text) => host.scrub(redactSecretsInText(text, botId), botId)) : undefined;
  const message = pushMessage({
    role: "bot",
    kind: "activity",
    tool: {
      name,
      spoken: host.narrate(name) ?? undefined,
      ...(event.step ? { step: event.step } : {}),
      ...(diff !== undefined ? { diff } : {}),
      summary: event.summary,
      ...(event.displaySummary !== undefined ? { displaySummary: host.scrub(redactSecretsInText(event.displaySummary, botId), botId) } : {}),
      input: event.input === undefined ? undefined : host.scrub(event.input, botId),
      itemId: event.itemId ?? event.eventId,
      ...host.whose(event.threadId, canonicalName, event.input),
    },
    turnId,
  });
  if (event.itemId) host.turnMessages.start(event.threadId, turnId, event.itemId, message.id, event.providerInstanceId, canonicalName);
}

/** Patches an in-flight tool activity message in place when delayed tool details arrive on `item.updated`. */
export function applyToolItemUpdate(
  host: ToolActivityHost,
  event: ToolActivityUpdateEvent,
  turnId: string | undefined,
  botId: string | undefined,
): void {
  if (
    event.itemType !== "tool" ||
    !event.itemId ||
    (event.title === undefined && event.summary === undefined && event.displaySummary === undefined && event.input === undefined && event.step === undefined && event.diff === undefined)
  ) {
    return;
  }
  const messageId = host.turnMessages.get(event.threadId, turnId, event.itemId);
  const existing = messageId ? host.messagesFor(event.threadId).find((m) => m.id === messageId)?.tool : undefined;
  if (!messageId || !existing) return;
  const rawName = event.title !== undefined ? host.bridgedTitle(event.threadId, event.title, event.input ?? existing.input) : undefined;
  const native = nativeToolIdentity(event);
  const canonicalName = event.title !== undefined
    ? host.bridgedTitle(event.threadId, native?.title ?? event.title, native?.input ?? event.input ?? existing.input)
    : undefined;
  const whose = host.whose(event.threadId, canonicalName ?? rawName ?? existing.name, event.input ?? existing.input);
  const tool = patchToolActivity(
    existing,
    {
      ...(rawName !== undefined ? { name: rawName, spoken: host.narrate(rawName) ?? undefined } : {}),
      ...(event.summary !== undefined ? { summary: event.summary } : {}),
      ...(event.displaySummary !== undefined ? { displaySummary: event.displaySummary } : {}),
      ...(event.input !== undefined ? { input: event.input } : {}),
      ...(event.step !== undefined ? { step: event.step } : {}),
      ...(event.diff !== undefined ? { diff: event.diff } : {}),
      ...whose,
    },
    botId,
  );
  if (canonicalName !== undefined) host.turnMessages.promoteToolName?.(event.threadId, turnId, event.itemId, canonicalName);
  host.patchMessage(event.threadId, messageId, { tool });
}

const GENERIC_TOOL_NAMES = new Set(["tool", "unknown", "use_tool"]);
function isGenericToolName(name: string | undefined): boolean {
  return !name || GENERIC_TOOL_NAMES.has(name) || name.endsWith("__use_tool");
}
export interface PendingToolEntry { messageId: string; toolName?: string; }
interface PendingToolMessages { instanceId?: string; messages: Map<string, PendingToolEntry>; }

type ToolMessagesByTurn = Map<string, PendingToolMessages>;

export function createToolTurnMessages() {
  const threads = new Map<string, ToolMessagesByTurn>();

  function start(threadId: string, turnId: string | undefined, itemId: string, messageId: string, instanceId?: string, toolName?: string): void {
    if (turnId === undefined) return;
    const turns: ToolMessagesByTurn = threads.get(threadId) ?? new Map();
    const pending = turns.get(turnId) ?? { instanceId, messages: new Map<string, PendingToolEntry>() };
    pending.messages.set(itemId, { messageId, ...(toolName !== undefined ? { toolName } : {}) });
    turns.set(turnId, pending);
    threads.set(threadId, turns);
  }

  function end(threadId: string, turnId: string | undefined): void {
    if (turnId === undefined) return;
    const turns = threads.get(threadId);
    if (!turns) return;
    turns.delete(turnId);
    if (turns.size === 0) threads.delete(threadId);
  }

  function get(threadId: string, turnId: string | undefined, itemId: string): string | undefined {
    return turnId === undefined ? undefined : threads.get(threadId)?.get(turnId)?.messages.get(itemId)?.messageId;
  }
  function takeEntry(threadId: string, turnId: string | undefined, itemId: string): PendingToolEntry | undefined {
    if (turnId === undefined) return undefined;
    const messages = threads.get(threadId)?.get(turnId)?.messages;
    const entry = messages?.get(itemId);
    if (messages?.delete(itemId) && messages.size === 0) end(threadId, turnId);
    return entry;
  }
  function take(threadId: string, turnId: string | undefined, itemId: string): string | undefined {
    return takeEntry(threadId, turnId, itemId)?.messageId;
  }
  function promoteToolName(threadId: string, turnId: string | undefined, itemId: string, nextName: string): void {
    const entry = turnId === undefined ? undefined : threads.get(threadId)?.get(turnId)?.messages.get(itemId);
    if (entry && isGenericToolName(entry.toolName) && !isGenericToolName(nextName)) entry.toolName = nextName;
  }

  function retire(turnId: string): void {
    for (const threadId of threads.keys()) end(threadId, turnId);
  }

  function detach(instanceId: string): void {
    for (const [threadId, turns] of threads) {
      for (const [turnId, pending] of turns) {
        if (pending.instanceId === instanceId) end(threadId, turnId);
      }
    }
  }

  return { start, get, take, takeEntry, promoteToolName, end, retire, detach };
}
