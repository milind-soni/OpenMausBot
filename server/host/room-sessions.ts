// Invariant: every window line is in the text sent, or was shown to this same native session in exactly this form; any doubt sends the whole window.
import { createHash } from "node:crypto";

import { MAX_WINDOW_MINUTES } from "../cache-keepwarm.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { Handoffs, handedStateUsable, sessionStart, unseenMessages, type HandedState, type HandoffStore, type SessionStart } from "../delta-context.ts";
import { sessionIdlePolicy } from "../drivers/session-idle.ts";
import { roomSessionsEnabled } from "../room-context-settings.ts";
import type { Message, StoreChange } from "../store.ts";
import { roomConfigFingerprint } from "./room-session-config.ts";
import type { RoomSessionStore, StoredRoomSession, StoredRoomSessions } from "./room-session-store.ts";
import { isRoomContextMessage, type RoomLine, type RoomWindow } from "./room-transcript.ts";

export const ROOM_SESSION_ENGINES: Readonly<Record<string, string>> = { claudeAgent: "CLAUDE", codex: "CODEX" };

// How long the driver keeps a quiet process; the room's member record now outlives it.
export function roomSessionIdleMs(driverKind: string, env: Record<string, string | undefined> = process.env): number | undefined {
  return Object.hasOwn(ROOM_SESSION_ENGINES, driverKind) ? sessionIdlePolicy(ROOM_SESSION_ENGINES[driverKind]!, env).idleMs : undefined;
}

const NEAR_COMPACTION = 0.8;

const ABANDONED_TURN_MS = 24 * 60 * 60_000;

export interface RoomSessionEngine {
  instanceId: string;
  driverKind: string;
  adapter: { capabilities: { strictResume?: boolean } };
}

export interface RoomSessionsDeps {
  settings(): { roomSessions?: boolean } | undefined;
  env?: NodeJS.ProcessEnv;
  messagesFor(threadId: string): readonly Message[];
  now?(): number;
  storage?: RoomSessionStore;
  changes?(listener: (change: StoreChange) => void): unknown;
}

export interface RoomDispatchInput {
  threadId: string;
  botId: string;
  claimId: string;
  instance: RoomSessionEngine;
  guestConfined: boolean;
  reset: boolean;
  hooks: boolean;
  context?(): { tokens?: number; window?: number; compactAt?: number } | undefined;
  config: readonly unknown[];
  window: RoomWindow;
  tail: string;
  wrap(body: string): string;
}

export interface RoomDispatch {
  mode: "legacy" | "start" | "resume";
  text: string;
  send: { sessionReset?: true; resumeCursor?: string; recoveryText?: string; ephemeral?: true };
}

export interface RoomSessions {
  dispatch(input: RoomDispatchInput): RoomDispatch;
  bindTurn(threadId: string, claimId: string, turnId: string | undefined): void;
  onEvent(event: RuntimeEvent): void;
  distrust(threadId: string, botId: string): void;
  forget(threadId: string): void;
  forgetBot(botId: string): void;
  liveSessions(): ReadonlySet<string>;
  tracked(): { records: number; flights: number; lines: number; readings: number };
}

const OWN = "";

interface MemberRecord {
  instanceId: string;
  driverKind: string;
  epoch: number;
  handed: HandedState;
  texts: Map<string, string>;
  settledAt?: number;
}

interface Trace {
  ended?: string;
  tokens?: number;
  session?: string;
  at: number;
}

interface Flight {
  botId: string;
  instanceId: string;
  driverKind: string;
  epoch: number;
  claimId: string;
  since: number;
  turnId?: string;
  cursor?: string;
  session?: string;
  distrusted?: true;
  window: Map<string, string>;
  delta: Map<string, string>;
}

type DeltaLine = RoomLine & { earlier?: boolean; updated?: boolean };

const DELTA_NOTE = "[Messages this conversation received since your last turn in this room, oldest first. Your session already holds the conversation before them.]";
const DELTA_NONE = "[Messages this conversation received since your last turn in this room: none.]";

// The note's opening is one escapeNotes defuses in every transcript line, so no line can pose as this block.
export function renderRoomDelta(lines: ReadonlyArray<DeltaLine>): string {
  if (lines.length === 0) return DELTA_NONE;
  const updated = lines.filter((line) => line.updated);
  const earlier = lines.filter((line) => line.earlier && !line.updated);
  const fresh = lines.filter((line) => !line.earlier && !line.updated);
  return [
    DELTA_NOTE,
    ...(updated.length ? [updated.length === 1
      ? "(The first message was shown to you before and has changed since: this copy replaces what you were shown.)"
      : `(The first ${updated.length} messages were shown to you before and have changed since: these copies replace what you were shown.)`] : []),
    ...updated.map((line) => line.text),
    ...(earlier.length ? [`(The ${updated.length ? "next" : "first"} ${earlier.length === 1 ? "message is" : `${earlier.length} messages are`} older than messages you have already seen.)`] : []),
    ...earlier.map((line) => line.text),
    ...fresh.map((line) => line.text),
  ].join("\n");
}

const lineHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function createRoomSessions(deps: RoomSessionsDeps): RoomSessions {
  const now = deps.now ?? Date.now;
  const records = new Map<string, Map<string, MemberRecord>>();
  const inFlight = new Map<string, Flight>();
  const traces = new Map<string, Map<string, Trace>>();
  const adapters = new Map<string, { adapter: object; epoch: number }>();
  const persistence = deps.storage;
  let dirty = false;

  const snapshot = (): StoredRoomSessions => {
    const sessions = new Map<string, Map<string, StoredRoomSession>>();
    for (const [threadId, members] of records) {
      const flight = inFlight.get(threadId);
      const saved = new Map<string, StoredRoomSession>();
      for (const [botId, record] of members) {
        if (record.settledAt === undefined || record.handed.session === undefined || flight?.botId === botId) continue;
        saved.set(botId, {
          instanceId: record.instanceId,
          driverKind: record.driverKind,
          handed: { ...record.handed, ids: [...record.handed.ids] },
          texts: new Map(record.texts),
          settledAt: record.settledAt,
        });
      }
      if (saved.size) sessions.set(threadId, saved);
    }
    return sessions;
  };
  const flush = () => {
    if (!dirty || !persistence) return;
    dirty = false;
    try {
      persistence.write(snapshot());
    } catch (error) {
      console.warn(`room sessions: could not save room sessions (${error instanceof Error ? error.message : String(error)})`);
    }
  };

  const restore = (saved: StoredRoomSessions) => {
    for (const [threadId, members] of saved) {
      const counts = new Map<string, number>();
      for (const member of members.values()) {
        const session = member.handed.session;
        if (session !== undefined) counts.set(session, (counts.get(session) ?? 0) + 1);
      }
      const restored = new Map<string, MemberRecord>();
      for (const [botId, member] of members) {
        if (member.handed.session !== undefined && (counts.get(member.handed.session) ?? 0) > 1) continue;
        restored.set(botId, {
          instanceId: member.instanceId,
          driverKind: member.driverKind,
          epoch: 0,
          handed: { ...member.handed, ids: [...member.handed.ids] },
          texts: new Map(member.texts),
          settledAt: member.settledAt,
        });
      }
      if (restored.size) records.set(threadId, restored);
    }
  };

  const drop = (threadId: string, botId: string) => {
    const members = records.get(threadId);
    if (!members?.delete(botId)) return;
    dirty = true;
    if (!members.size) records.delete(threadId);
  };
  const land = (threadId: string) => {
    inFlight.delete(threadId);
    handoffs.forget(threadId);
  };
  const epochOf = (instance: RoomSessionEngine): number => {
    const known = adapters.get(instance.instanceId);
    if (!known) {
      adapters.set(instance.instanceId, { adapter: instance.adapter, epoch: 0 });
      return 0;
    }
    if (known.adapter !== instance.adapter) {
      known.adapter = instance.adapter;
      known.epoch += 1;
    }
    return known.epoch;
  };
  const clearPersistence = () => {
    if (!persistence) return;
    try {
      persistence.clear();
    } catch (error) {
      console.warn(`room sessions: could not clear saved sessions (${error instanceof Error ? error.message : String(error)})`);
    }
  };
  if (persistence) {
    if (roomSessionsEnabled(deps.settings(), deps.env)) {
      try {
        restore(persistence.read());
      } catch (error) {
        console.warn(`room sessions: could not read saved sessions (${error instanceof Error ? error.message : String(error)})`);
      }
    } else {
      clearPersistence();
    }
  }

  const roomStore: HandoffStore = {
    order: (threadId) => deps.messagesFor(threadId).filter(isRoomContextMessage).map((m) => m.id),
    read: (botId, threadId, instanceId) => {
      const record = records.get(threadId)?.get(botId);
      return record?.instanceId === instanceId ? record.handed : undefined;
    },
    write: (botId, threadId, instanceId, state) => {
      const flight = inFlight.get(threadId);
      if (!flight || flight.distrusted || flight.botId !== botId || flight.instanceId !== instanceId) return;
      const members = records.get(threadId) ?? new Map<string, MemberRecord>();
      records.set(threadId, members);
      let handed = state;
      if (state.session !== undefined) {
        for (const [otherId, other] of members) {
          if (otherId === botId || other.handed.session !== state.session) continue;
          members.delete(otherId);
          dirty = true;
          handed = { ids: [] };
        }
      }
      const previous = members.get(botId);
      const earlier = previous && previous.handed.session === handed.session ? previous.texts : [];
      const texts = handed.session === undefined ? new Map<string, string>()
        : new Map([...earlier, ...(handed.session === flight.cursor ? flight.delta : flight.window)]);
      members.set(botId, { instanceId, driverKind: flight.driverKind, epoch: flight.epoch, handed, texts });
      dirty = true;
    },
    replies: (threadId, turnId) => deps.messagesFor(threadId)
      .filter((m) => m.role === "bot" && m.kind === "text" && m.turnId === turnId).map((m) => m.id),
  };
  const handoffs = new Handoffs(roomStore);

  function clear(): void {
    for (const threadId of inFlight.keys()) handoffs.forget(threadId);
    records.clear();
    inFlight.clear();
    traces.clear();
    dirty = false;
    clearPersistence();
  }

  function prune(at: number): void {
    const life = Math.max(0, ...Object.keys(ROOM_SESSION_ENGINES).map((kind) => roomSessionIdleMs(kind) ?? 0));
    const readingLife = Math.max(ABANDONED_TURN_MS, MAX_WINDOW_MINUTES * 60_000) + 2 * life;
    for (const [threadId, flight] of inFlight) {
      if (at - flight.since <= ABANDONED_TURN_MS) continue;
      land(threadId);
      drop(threadId, flight.botId);
    }
    const flying = (threadId: string, botId: string) => inFlight.get(threadId)?.botId === botId;
    for (const [threadId, members] of traces) {
      for (const [botId, trace] of members) if (!flying(threadId, botId) && at - trace.at > readingLife) members.delete(botId);
      if (!members.size) traces.delete(threadId);
    }
  }

  type Reading = ReturnType<NonNullable<RoomDispatchInput["context"]>>;
  const usable = (value: number | undefined) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);

  function nearCompaction(context: Reading): boolean {
    const tokens = usable(context?.tokens);
    const threshold = Math.min(usable(context?.compactAt) ?? Infinity, usable(context?.window) ?? Infinity);
    return tokens !== undefined && tokens >= NEAR_COMPACTION * threshold;
  }

  function contextFell(trace: Trace | undefined, context: () => Reading): boolean {
    if (trace?.ended === undefined) return false;
    const tokens = usable(context()?.tokens);
    if (tokens === undefined) return false;
    const fell = trace.session === trace.ended && trace.tokens !== undefined && tokens < trace.tokens;
    trace.tokens = tokens;
    trace.session = trace.ended;
    return fell;
  }

  function unseenLines(
    record: MemberRecord | undefined, input: RoomDispatchInput, config: string, context: () => Reading, epoch: number,
  ): { session: string; lines: DeltaLine[]; shown: Map<string, string> } | undefined {
    if (!record || input.reset) return undefined;
    const { handed, texts } = record;
    const { order, lines: window, readable } = input.window;
    if (record.instanceId !== input.instance.instanceId || record.driverKind !== input.instance.driverKind || record.epoch !== epoch) return undefined;
    if (handed.config !== config) return undefined;
    if (record.settledAt === undefined) return undefined;
    if (handed.session === undefined || !handedStateUsable(handed, handed.session, order)) return undefined;
    if (nearCompaction(context())) return undefined;
    if (handed.omitted !== undefined && window.length && order.indexOf(window[0]!.id) <= order.indexOf(handed.omitted)) return undefined;
    const inWindow = new Set(window.map((line) => line.id));
    const unseen = new Map(unseenMessages(readable.map((id) => ({ id, role: "user" as const, text: "" })), order, handed)
      .map((message) => [message.id, message.earlier === true]));
    for (const id of unseen.keys()) if (!inWindow.has(id)) return undefined;
    for (const id of texts.keys()) if (!inWindow.has(id)) texts.delete(id);
    const lines: DeltaLine[] = [];
    const shown = new Map<string, string>();
    for (const line of window) {
      const hash = lineHash(line.text);
      const earlier = unseen.get(line.id);
      const known = texts.get(line.id);
      if (earlier === undefined && known === OWN) {
        texts.set(line.id, hash);
        continue;
      }
      if (earlier === undefined && known === hash) continue;
      shown.set(line.id, hash);
      lines.push(earlier !== undefined ? (earlier ? { ...line, earlier: true } : line)
        : known === undefined ? { ...line, earlier: true } : { ...line, updated: true });
    }
    return { session: handed.session, lines, shown };
  }

  function decide(input: RoomDispatchInput, full: string, today: RoomDispatch["send"]): RoomDispatch {
    const { threadId, botId, instance, window } = input;
    const legacy = (): RoomDispatch => ({ mode: "legacy", text: full, send: { ...today, ephemeral: true } });
    if (!roomSessionsEnabled(deps.settings(), deps.env)) {
      clear();
      return legacy();
    }
    const at = now();
    prune(at);
    const stale = inFlight.get(threadId);
    if (stale) drop(threadId, stale.botId);
    land(threadId);
    const epoch = epochOf(instance);

    if (roomSessionIdleMs(instance.driverKind) === undefined || instance.adapter.capabilities.strictResume !== true
      || (!input.hooks && instance.driverKind !== "codex") || input.guestConfined) {
      drop(threadId, botId);
      const untracked = traces.get(threadId)?.get(botId);
      if (untracked) untracked.ended = undefined;
      return legacy();
    }
    let asked: { reading: Reading } | undefined;
    const context = () => (asked ??= { reading: input.context?.() }).reading;
    if (contextFell(traces.get(threadId)?.get(botId), context)) drop(threadId, botId);

    const config = roomConfigFingerprint(input.config);
    const { order } = window;
    const ids = window.lines.map((line) => line.id);
    const first = ids.length ? order.indexOf(ids[0]!) : order.length;
    const started = sessionStart(order, ids, order.slice(first));
    const nothing: SessionStart = { ...(order.length ? { omitted: order.at(-1)! } : {}), sent: [] };
    const handoff = { botId, instanceId: instance.instanceId, config, started, recovery: started, resumed: nothing, carried: [], own: [] };
    const fly = (delta: Map<string, string>, cursor?: string) => {
      handoffs.dispatching(threadId, input.claimId);
      inFlight.set(threadId, {
        botId, instanceId: instance.instanceId, driverKind: instance.driverKind, epoch, claimId: input.claimId, since: at,
        ...(cursor === undefined ? {} : { cursor }),
        window: new Map(window.lines.map((line) => [line.id, lineHash(line.text)])), delta,
      });
      dirty = true;
    };

    const delta = unseenLines(records.get(threadId)?.get(botId), input, config, context, epoch);
    if (!delta) {
      drop(threadId, botId);
      handoffs.begin(threadId, input.claimId, { ...handoff, resumeCursor: undefined, placed: [] });
      fly(new Map());
      return { mode: "start", text: full, send: today };
    }
    handoffs.begin(threadId, input.claimId, { ...handoff, resumeCursor: delta.session, placed: [...order] });
    fly(delta.shown, delta.session);
    return {
      mode: "resume",
      text: input.wrap(renderRoomDelta(delta.lines) + input.tail),
      send: { ...today, resumeCursor: delta.session, recoveryText: full },
    };
  }

  function forget(threadId: string): void {
    if (records.delete(threadId)) dirty = true;
    if (traces.delete(threadId)) dirty = true;
    land(threadId);
    flush();
  }

  function forgetBot(botId: string): void {
    for (const [threadId, members] of records) {
      if (members.delete(botId)) dirty = true;
      if (!members.size) records.delete(threadId);
    }
    for (const [threadId, members] of traces) {
      members.delete(botId);
      if (!members.size) traces.delete(threadId);
    }
    for (const [threadId, flight] of inFlight) {
      if (flight.botId === botId) {
        flight.distrusted = true;
        land(threadId);
      }
    }
    flush();
  }

  function guarded(threadId: string, work: () => void): void {
    try {
      work();
    } catch (error) {
      try { forget(threadId); } catch { /* nothing more to let go of */ }
      console.warn(`room sessions: forgot the sessions of thread ${threadId} (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  function onEvent(event: RuntimeEvent): void {
    handoffs.onEvent(event);
    if (event.type === "context.compacted") {
      const flight = inFlight.get(event.threadId);
      if (flight && event.providerInstanceId === flight.instanceId && (!flight.turnId || !event.turnId || flight.turnId === event.turnId)) {
        flight.distrusted = true;
        drop(event.threadId, flight.botId);
      } else {
        for (const [botId, record] of records.get(event.threadId) ?? []) {
          if (record.instanceId === event.providerInstanceId) drop(event.threadId, botId);
        }
      }
      return;
    }
    if (event.type !== "turn.completed" && event.type !== "session.started") return;
    const flight = inFlight.get(event.threadId);
    if (!flight || event.providerInstanceId !== flight.instanceId) return;
    if (flight.turnId && event.turnId && event.turnId !== flight.turnId) return;
    if (event.type === "session.started") {
      if (event.sessionId) flight.session = event.sessionId;
      return;
    }
    inFlight.delete(event.threadId);
    const members = traces.get(event.threadId) ?? new Map<string, Trace>();
    traces.set(event.threadId, members);
    members.set(flight.botId, { ...members.get(flight.botId), ended: flight.session, at: now() });
    const record = records.get(event.threadId)?.get(flight.botId);
    if (!event.ok || flight.distrusted || !record || record.handed.session === undefined || record.handed.session !== flight.session) {
      drop(event.threadId, flight.botId);
      return;
    }
    record.settledAt = now();
    dirty = true;
    const turnId = event.turnId ?? flight.turnId;
    if (turnId) for (const id of roomStore.replies(event.threadId, turnId)) record.texts.set(id, OWN);
  }

  deps.changes?.((change) => {
    try {
      if (change.type === "thread.deleted" && change.threadId) forget(change.threadId);
      else if (change.type === "bot.deleted" && change.botId) forgetBot(change.botId);
    } catch (error) {
      console.warn(`room sessions: could not forget a deleted room member (${error instanceof Error ? error.message : String(error)})`);
    }
  });

  return {
    dispatch(input) {
      const full = input.wrap(input.window.text + input.tail);
      const today: RoomDispatch["send"] = {
        ...(input.reset ? { sessionReset: true as const } : {}),
        ...(input.instance.driverKind === "codex" ? { ephemeral: true as const } : {}),
      };
      try {
        const result = decide(input, full, today);
        flush();
        return result;
      } catch (error) {
        try {
          const stale = inFlight.get(input.threadId);
          if (stale) drop(input.threadId, stale.botId);
          land(input.threadId);
          drop(input.threadId, input.botId);
        } catch { /* nothing more to let go of */ }
        flush();
        console.warn(`room sessions: sent the whole window instead on thread ${input.threadId} (${error instanceof Error ? error.message : String(error)})`);
        return { mode: "legacy", text: full, send: { ...today, ephemeral: true } };
      }
    },
    bindTurn(threadId, claimId, turnId) {
      guarded(threadId, () => {
        handoffs.bindTurn(threadId, claimId, turnId);
        const flight = inFlight.get(threadId);
        if (flight?.claimId === claimId) flight.turnId ??= turnId;
      });
    },
    onEvent(event) {
      guarded(event.threadId, () => onEvent(event));
      flush();
    },
    distrust(threadId, botId) {
      guarded(threadId, () => {
        drop(threadId, botId);
        const flight = inFlight.get(threadId);
        if (flight?.botId === botId) flight.distrusted = true;
      });
      flush();
    },
    forget,
    forgetBot,
    liveSessions() {
      const live = new Set<string>();
      for (const members of records.values()) {
        for (const record of members.values()) if (record.handed.session) live.add(record.handed.session);
      }
      return live;
    },
    tracked() {
      const count = (map: Map<string, Map<string, unknown>>) => [...map.values()].reduce((n, inner) => n + inner.size, 0);
      const lines = [...records.values()].flatMap((members) => [...members.values()]).reduce((n, record) => n + record.texts.size, 0);
      return { records: count(records), flights: inFlight.size, lines, readings: count(traces) };
    },
  };
}
