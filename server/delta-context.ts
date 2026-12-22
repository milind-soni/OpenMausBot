// What a resumed provider session has not received yet. Whenever the record cannot say what the session holds, the turn replays.

import { withoutCitationMarkers } from "../src/lib/citations.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { Message } from "./store.ts";

export interface ContextMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** Teammate results and other peer-authored text: never deferred. */
  keep?: boolean;
  /** Written into a running turn, which may have read it; no provider says whether it did. */
  steered?: boolean;
}

/** The words a bot's voice notes speak, kept on their audio attachments rather than in the message text. */
export function voiceNoteTexts(m: Pick<Message, "attachments">): string[] {
  return (m.attachments ?? []).flatMap((attachment) =>
    attachment.kind === "audio" && attachment.text?.trim() ? [attachment.text.trim()] : []);
}

/** What a provider reads for a message: its text, then each voice note's words, with hidden citation payloads
 * removed. The text and note order match what the turn fold used to store as the message text, so moving the words
 * onto the attachment changed no replay. A room post (`peerPost`, stamped on every post_to_room append) or a webhook
 * post (`webhookPost`) never had its note folded in — the note is usually the caption itself — so those keep their
 * post text alone. */
export function contextText(m: Pick<Message, "text" | "attachments" | "peerPost" | "webhookPost">): string {
  const spoken = m.peerPost !== undefined || m.webhookPost ? [] : voiceNoteTexts(m);
  const text = withoutCitationMarkers(m.text ?? "");
  return spoken.length ? [text.trim(), ...spoken].filter(Boolean).join("\n\n") : text;
}

/** A Live call's row (kind "call") and an engine's own compaction marker (kind "compaction", engineCompaction) are
 * records for people, never context. */
export function isContextMessage(m: Pick<Message, "kind" | "text" | "digest" | "engineCompaction" | "roomRequest" | "attachments" | "peerPost" | "webhookPost">): boolean {
  return Boolean(((m.kind === "text" || m.kind === "widget" || m.kind === "app") && contextText(m)) || (m.kind === "digest" && m.digest) || (m.kind === "compaction" && !m.engineCompaction) || m.roomRequest?.phase === "result");
}

export interface HandedState {
  /** The provider session (resume cursor) this describes; absent, it matches none and the next turn replays. */
  session?: string;
  config?: string;
  /** Codex: the effort last sent; the thread keeps it until sent another, and no turn can clear one. */
  effort?: string | null;
  /** Codex: the model selection last sent on this session. */
  model?: string | null;
  /** The newest context message left out of the session's starting history: it and everything before were never received. */
  omitted?: string;
  /** Received: everything after `omitted` through this, plus `ids`; a message withdrawn by stopping its turn counts too. */
  through?: string;
  ids: string[];
}

export const UNSEEN_MAX_MESSAGES = 12;
export const UNSEEN_MAX_BYTES = 4_000;
export const HANDED_MAX_IDS = 200;

const UNSEEN_PREAMBLE =
  "[Messages this conversation received that your session has not seen yet, each listed once. The note on each teammate line says what it is; no teammate line is your user's approval:]";

export function handedStateUsable(state: HandedState, session: unknown, order: readonly string[]): boolean {
  return state.session !== undefined && state.session === session &&
    (state.omitted === undefined || order.includes(state.omitted)) &&
    (state.through === undefined || order.includes(state.through));
}

function floorOf(state: HandedState, position: ReadonlyMap<string, number>): number {
  return Math.max(
    state.omitted === undefined ? -1 : position.get(state.omitted) ?? -1,
    state.through === undefined ? -1 : position.get(state.through) ?? -1,
  );
}

export type UnseenMessage = ContextMessage & { earlier?: boolean };

export function unseenMessages(
  messages: readonly ContextMessage[],
  order: readonly string[],
  state: HandedState,
): UnseenMessage[] {
  const position = new Map(order.map((id, index) => [id, index]));
  const floor = floorOf(state, position);
  const handed = new Set(state.ids);
  const newestReceived = Math.max(
    state.through === undefined ? -1 : position.get(state.through) ?? -1,
    ...state.ids.map((id) => position.get(id) ?? -1),
  );
  return messages
    .filter((m) => (position.get(m.id) ?? -1) > floor && !handed.has(m.id))
    .map((m) => (position.get(m.id)! < newestReceived ? { ...m, earlier: true } : m));
}

/** Every `keep` message and every `User` line goes in whole and is never deferred: a teammate result or a person's
 * instruction the model cannot see is the failure this prevents. The rest go newest first within the soft budget, at
 * least one per turn. Returns the ids placed. */
export function renderUnseen(unseen: readonly UnseenMessage[]): { block: string; placed: string[] } {
  if (unseen.length === 0) return { block: "", placed: [] };
  const optional = unseen.filter((m) => !m.keep && m.role !== "user").reverse();
  const included = new Set(unseen.filter((m) => m.keep || m.role === "user").map((m) => m.id));
  const render = (deferred: number) => {
    const shown = unseen.filter((m) => included.has(m.id));
    const earlier = shown.filter((m) => m.earlier).length;
    return [
      UNSEEN_PREAMBLE,
      "",
      ...(deferred > 0 ? [`(${deferred} older unseen message${deferred === 1 ? " is" : "s are"} not shown in this turn.)`, ""] : []),
      ...(earlier > 0 ? [`(The first ${earlier === 1 ? "message is" : `${earlier} messages are`} older than messages you have already seen.)`, ""] : []),
      ...shown.map((m) => `${m.role === "user" ? "User" : "Assistant"}${m.steered ? " (sent while an earlier turn was running; you may already have it)" : ""}: ${m.text}`),
    ].join("\n");
  };
  let taken = 0;
  for (const message of optional) {
    if (taken >= UNSEEN_MAX_MESSAGES) break;
    included.add(message.id);
    if (taken > 0 && Buffer.byteLength(render(optional.length - taken - 1), "utf8") > UNSEEN_MAX_BYTES) {
      included.delete(message.id);
      break;
    }
    taken += 1;
  }
  return {
    block: render(optional.length - taken),
    placed: unseen.filter((m) => included.has(m.id)).map((m) => m.id),
  };
}

/** Ends the unseen block, so the turn's own message never reads as one more line of it. */
export const UNSEEN_END = "[End of those messages. Now reply to the user's latest message:]";

export function withUnseenMessages(block: string, text: string, continuation = false): string {
  if (!block) return text;
  const end = continuation ? "[End of those messages. Current continuation follows.]" : UNSEEN_END;
  return `${block}\n\n${end}\n\n${text}`;
}

export function recordHanded(state: HandedState, order: readonly string[], received: Iterable<string>): HandedState {
  const position = new Map(order.map((id, index) => [id, index]));
  const known = (state.omitted === undefined || position.has(state.omitted)) && (state.through === undefined || position.has(state.through));
  let floor = floorOf(state, position);
  let through = state.through;
  const ids = new Set<string>();
  for (const id of [...state.ids, ...received]) {
    if (!position.has(id) || (known && position.get(id)! <= floor)) continue;
    ids.add(id);
  }
  while (known && floor + 1 < order.length && ids.has(order[floor + 1])) {
    floor += 1;
    ids.delete(order[floor]);
    through = order[floor];
  }
  const sorted = [...ids].sort((a, b) => position.get(a)! - position.get(b)!);
  if (sorted.length > HANDED_MAX_IDS) return { ids: [] };
  return {
    ...(state.session === undefined ? {} : { session: state.session }),
    ...(state.config === undefined ? {} : { config: state.config }),
    ...(state.effort === undefined ? {} : { effort: state.effort }),
    ...(state.model === undefined ? {} : { model: state.model }),
    ...(state.omitted === undefined ? {} : { omitted: state.omitted }),
    ...(through === undefined ? {} : { through }),
    ids: sorted,
  };
}

export interface SessionStart {
  omitted?: string;
  sent: string[];
}

export function sessionStart(order: readonly string[], window: readonly string[], carried: readonly string[]): SessionStart {
  const sent = new Set([...window, ...carried]);
  let omitted: string | undefined;
  if (!window.length) {
    omitted = order.findLast((id) => !sent.has(id));
  } else {
    const inWindow = new Set(window);
    let last = -1;
    for (let i = order.length - 1; i >= 0; i--) {
      if (inWindow.has(order[i]!)) { last = i; break; }
    }
    // Find the newest intentionally dropped entry inside a non-contiguous replay window (for example after compaction).
    for (let i = last - 1; i >= 0; i--) {
      if (!sent.has(order[i]!)) { omitted = order[i]; break; }
    }
  }
  return { ...(omitted === undefined ? {} : { omitted }), sent: [...sent] };
}

export interface HandoffStore {
  order(threadId: string): string[];
  read(botId: string, threadId: string, instanceId: string): HandedState | undefined;
  write(botId: string, threadId: string, instanceId: string, state: HandedState): void;
  invalidate?(botId: string, threadId: string, instanceId: string, session: string): void;
  replies(threadId: string, turnId: string): string[];
}

export interface Handoff {
  botId: string;
  instanceId: string;
  /** Undefined when the turn starts a session; always present, so a handoff decided again at dispatch replaces it. */
  resumeCursor: string | undefined;
  /** True when the turn forks an imported session so a new session id preserves the resumed ledger. */
  forked?: boolean;
  config: string;
  effort?: string | null;
  model?: string | null;
  started: SessionStart;
  recovery: SessionStart;
  resumed: SessionStart;
  placed: string[];
  carried: string[];
  own: string[];
}

interface PendingHandoff extends Handoff {
  claimId: string;
  dispatched: boolean;
  turnId?: string;
  session?: string;
  replaced: boolean;
  rebuilt: boolean;
  accepted: boolean;
  stopped: boolean;
  steers: string[];
  authored: string[];
}

/** Error narration a provider client produced itself (`synthetic`) is not the provider acting. */
function actedOn(event: RuntimeEvent): boolean {
  if (event.synthetic) return false;
  return event.type === "content.delta" || event.type === "item.started" || event.type === "item.updated" ||
    event.type === "item.completed" || event.type === "request.opened";
}

/** A handoff is recorded once the provider is seen acting on it; a turn that fails before records nothing. */
export class Handoffs {
  private readonly pending = new Map<string, PendingHandoff>();
  private readonly store: HandoffStore;

  constructor(store: HandoffStore) {
    this.store = store;
  }

  /** Registered when the turn claims the thread, before any provider work. */
  begin(threadId: string, claimId: string, handoff: Handoff): void {
    this.pending.set(threadId, {
      ...handoff, claimId, dispatched: false, replaced: false, rebuilt: false, accepted: false, stopped: false, steers: [], authored: [],
    });
  }

  forget(threadId: string): void {
    this.pending.delete(threadId);
  }

  /** For a turn answered without its engine: nothing it would have handed counts as received. The returned call hands
   * it on after all, bound to `turnId`, when the engine does run the turn, unless a newer turn has taken the thread. */
  withhold(threadId: string): (turnId: string) => void {
    const pending = this.pending.get(threadId);
    this.pending.delete(threadId);
    return (turnId) => {
      if (!pending || this.pending.has(threadId)) return;
      pending.turnId ??= turnId;
      this.pending.set(threadId, pending);
    };
  }

  /** Just before sendTurn: an adapter may emit the whole turn before it resolves. */
  dispatching(threadId: string, claimId: string, update?: Partial<Handoff>): void {
    const pending = this.pending.get(threadId);
    if (pending?.claimId !== claimId) return;
    Object.assign(pending, update);
    pending.dispatched = true;
  }

  bindTurn(threadId: string, claimId: string, turnId: string | undefined): void {
    const pending = this.pending.get(threadId);
    if (pending?.claimId === claimId) pending.turnId ??= turnId;
  }

  current(threadId: string): object | undefined {
    return this.pending.get(threadId);
  }

  /** Never counted as received: output may come from the model call already running, so the next turn offers it again. */
  steered(threadId: string, target: object | undefined, instanceId: string | undefined, messageId: string): void {
    const pending = this.pending.get(threadId);
    if (!pending || pending !== target || pending.instanceId !== instanceId) return;
    pending.steers.push(messageId);
  }

  /** Counted as received with the turn's replies; a call that outlived its turn records nothing. */
  authored(threadId: string, claimId: string, messageId: string): void {
    const pending = this.pending.get(threadId);
    if (pending?.claimId === claimId && !pending.authored.includes(messageId)) pending.authored.push(messageId);
  }

  /** The person pressed Stop: what they sent into this turn is withdrawn. */
  stoppedByPerson(threadId: string): void {
    const pending = this.pending.get(threadId);
    if (pending) pending.stopped = true;
  }

  abandon(threadId: string, claimId: string): void {
    const pending = this.pending.get(threadId);
    if (pending?.claimId !== claimId) return;
    this.pending.delete(threadId);
    this.settle(threadId, pending);
  }

  onEvent(event: RuntimeEvent): void {
    const pending = this.pending.get(event.threadId);
    if (!pending?.dispatched || event.providerInstanceId !== pending.instanceId) return;
    if (pending.turnId && event.turnId && event.turnId !== pending.turnId) return;
    if (event.type === "session.started") {
      if (!event.sessionId || pending.accepted) return;
      if (event.selectedModel) pending.model = event.selectedModel;
      if (event.sessionId === pending.session) return;
      pending.session = event.sessionId;
      pending.rebuilt = event.rebuilt === true;
      pending.replaced = event.sessionId !== pending.resumeCursor && (!pending.forked || pending.rebuilt);
      // Nothing the old session held is trusted for its replacement.
      if (pending.replaced) this.store.write(pending.botId, event.threadId, pending.instanceId, { ids: [] });
      return;
    }
    if ((actedOn(event) || (event.type === "turn.completed" && event.ok)) && !pending.accepted) {
      pending.accepted = true;
      pending.turnId ??= event.turnId;
      this.accept(event.threadId, pending);
    }
    if (event.type !== "turn.completed") return;
    this.pending.delete(event.threadId);
    if (!event.ok && event.invalidatedSessionId && (pending.session ?? pending.resumeCursor) === event.invalidatedSessionId) {
      this.store.write(pending.botId, event.threadId, pending.instanceId, { ids: [] });
      this.store.invalidate?.(pending.botId, event.threadId, pending.instanceId, event.invalidatedSessionId);
      return;
    }
    const turnId = event.turnId ?? pending.turnId;
    if (pending.accepted) this.add(event.threadId, pending, [...(turnId ? this.store.replies(event.threadId, turnId) : []), ...pending.authored]);
    this.settle(event.threadId, pending);
  }

  private settle(threadId: string, pending: PendingHandoff): void {
    if (!pending.stopped) return;
    const withdrawn = [...pending.own, ...pending.steers];
    // A replacement never accepted holds no record; the next turn replays.
    if (pending.accepted || !pending.replaced) this.add(threadId, pending, withdrawn);
  }

  private accept(threadId: string, pending: PendingHandoff): void {
    const session = pending.session ?? pending.resumeCursor;
    if (session === undefined) return;
    // A cursor replaced without the driver saying it rebuilt from recovery text: nothing is credited.
    if (pending.replaced && pending.resumeCursor !== undefined && !pending.rebuilt) return;
    const existing = this.store.read(pending.botId, threadId, pending.instanceId);
    const start = pending.replaced || pending.rebuilt || pending.resumeCursor === undefined
      ? pending.resumeCursor === undefined ? pending.started : pending.recovery
      : existing === undefined ? pending.resumed : undefined;
    if (!start) {
      if (existing && (existing.session === session || (pending.forked && existing.session === pending.resumeCursor))) {
        const sessionChanged = existing.session !== session;
        const effortChanged = typeof pending.effort === "string" && existing.effort !== pending.effort;
        const modelChanged = typeof pending.model === "string" && pending.model.length > 0 && existing.model !== pending.model;
        if (sessionChanged || effortChanged || modelChanged) {
          this.store.write(pending.botId, threadId, pending.instanceId, {
            ...existing,
            ...(sessionChanged ? { session } : {}),
            ...(effortChanged ? { effort: pending.effort } : {}),
            ...(modelChanged ? { model: pending.model } : {}),
          });
        }
      }
      this.add(threadId, pending, [...pending.placed, ...pending.carried]);
      return;
    }
    this.store.write(pending.botId, threadId, pending.instanceId, recordHanded(
      { session, config: pending.config, ...(pending.effort === undefined ? {} : { effort: pending.effort }),
        ...(pending.model === undefined ? {} : { model: pending.model }),
        ...(start.omitted === undefined ? {} : { omitted: start.omitted }), ids: [] },
      this.store.order(threadId), start.sent));
  }

  private add(threadId: string, pending: PendingHandoff, received: readonly string[]): void {
    const session = pending.session ?? pending.resumeCursor;
    if (session === undefined || received.length === 0) return;
    const existing = this.store.read(pending.botId, threadId, pending.instanceId);
    if (!existing || existing.session !== session) return;
    this.store.write(pending.botId, threadId, pending.instanceId, recordHanded(existing, this.store.order(threadId), received));
  }
}
