import { useEffect, useState, useSyncExternalStore } from "react";

import { readSessionState, type SessionState } from "./session";
import { forgetSharedSession, onSharedSessionForgotten, SESSION_REUSE_MS, sharedSessionAnsweredAt, sharedSessionRead, type SessionForgotten } from "./session-reuse";

let session: Promise<SessionState | null> | null = null;
const read = (fresh = false) => {
  session = (fresh ? readSessionState() : sharedSessionRead(() => readSessionState())).catch(() => null);
  return session;
};

export function canWriteIn(state: SessionState | null, threadId: string): boolean {
  if (state?.kind !== "session" || !state.cloudGuest) return true;
  return state.openedThreads?.includes(threadId) === true;
}

const writable = new Map<string, boolean>();
const writableListeners = new Set<() => void>();
function subscribeWritable(listener: () => void): () => void {
  writableListeners.add(listener);
  return () => writableListeners.delete(listener);
}

/** False too for a team bot this person can only view. Null until known; a conversation opened before shows what was
 * learned then while it is read again. */
export function useCanWriteIn(threadId: string, level?: string): boolean | null {
  const allowed = useSyncExternalStore(subscribeWritable, () => writable.get(threadId) ?? null, () => null);
  useEffect(() => {
    void (session ?? read()).then(async (state) => {
      const known = canWriteIn(state, threadId) ? state : await read(true);
      const value = canWriteIn(known, threadId);
      if (writable.get(threadId) === value) return;
      writable.set(threadId, value);
      for (const listener of writableListeners) listener();
    });
  }, [threadId]);
  return level === "view" ? false : allowed;
}

/** The key the server gives this viewer's reactions, or null where it names none: the server's own person reacts as
 * "user" wherever they are, so their earlier reactions stay theirs as other people come and go. */
export function reactorOf(state: SessionState | null): string | null {
  return state?.kind === "session" ? state.reactor ?? null : null;
}

/** The id on this viewer's own lines where several people use the server, so the chat names everyone else's; null
 * where nobody else does. The person at this computer has no session but still gets one. */
export function speakerOf(state: SessionState | null): string | null {
  if (!state || (state.kind !== "session" && state.kind !== "loopback")) return null;
  return state.speaker ?? null;
}

let reactor = "user";
let speaker: string | null = null;
let reactorKnownAt: number | null = null;
let reactorRead: Promise<void> | null = null;
let reactorGeneration = 0;
let reactorAfterWrite: ReturnType<typeof setTimeout> | null = null;
const AFTER_WRITE_MS = 300;
let stopWatchingReactor: (() => void) | null = null;
let missedChanges = false;
const reactorListeners = new Set<() => void>();

/** A read that never reached the server says nothing about who this person is: keep what was known. */
function applyReactor(state: SessionState | null): void {
  reactorKnownAt = sharedSessionAnsweredAt();
  if (!state || state.kind === "unreachable") return;
  const next = reactorOf(state) ?? "user", nextSpeaker = speakerOf(state);
  if (next === reactor && nextSpeaker === speaker) return;
  reactor = next;
  speaker = nextSpeaker;
  for (const notify of reactorListeners) notify();
}

/** Re-reads the server's current reactor key and speaker id and syncs subscribers in both directions. */
export function refreshReactor(fetchImpl?: typeof fetch): Promise<void> {
  cancelReadAfterWrite();
  // Only the newest read may apply: an older one still under way must not overwrite it.
  const generation = ++reactorGeneration;
  const request = (fetchImpl ? readSessionState(fetchImpl) : read())
    .catch(() => null)
    .then((state) => { if (generation === reactorGeneration) applyReactor(state); })
    .finally(() => { if (reactorRead === request) reactorRead = null; });
  reactorRead = request;
  return request;
}

function cancelReadAfterWrite(): void {
  if (reactorAfterWrite) clearTimeout(reactorAfterWrite);
  reactorAfterWrite = null;
}

function sessionForgotten(why: SessionForgotten): void {
  session = null;
  if (why === "changed") return void refreshReactor();
  const outdated = dropReadUnderWay();
  if (outdated || why === "write-finished") reactorAfterWrite ??= setTimeout(() => void refreshReactor(), AFTER_WRITE_MS);
}

function dropReadUnderWay(): boolean {
  if (!reactorRead) return false;
  reactorGeneration += 1;
  reactorRead = null;
  return true;
}

function reactorKnown(): boolean {
  const age = reactorKnownAt === null ? -1 : Date.now() - reactorKnownAt;
  return age >= 0 && age < SESSION_REUSE_MS;
}

function subscribeReactor(listener: () => void): () => void {
  reactorListeners.add(listener);
  if (!stopWatchingReactor) {
    if (missedChanges) forgetSharedSession();
    stopWatchingReactor = onSharedSessionForgotten(sessionForgotten);
    void refreshReactor();
  } else if (!reactorKnown() && !reactorRead && !reactorAfterWrite) void refreshReactor();
  return () => {
    reactorListeners.delete(listener);
    if (reactorListeners.size === 0 && stopWatchingReactor) {
      stopWatchingReactor();
      stopWatchingReactor = null;
      missedChanges = true;
      cancelReadAfterWrite();
    }
  };
}

/** The same key outside a render's hooks: "user" until the server's answer arrives, which useReactor asks for. */
export function currentReactor(): string {
  return reactor;
}

/** Whose reactions in the chat are this viewer's: "user" unless the server keys each person of a shared workspace. */
export function useReactor(): string {
  return useSyncExternalStore(subscribeReactor, () => reactor, () => "user");
}

/** The id on this viewer's own lines, which otherSpeaker needs to name everyone else's; null labels nothing. */
export function useSpeakerViewer(): string | null {
  return useSyncExternalStore(subscribeReactor, () => speaker, () => null);
}

/** True once the server says this device is a guest on someone's My Cloud; false for its owner and everywhere else. */
export function useCloudGuest(): boolean {
  const [guest, setGuest] = useState(false);
  useEffect(() => {
    let alive = true;
    void (session ?? read()).then((state) => {
      if (alive) setGuest(state?.kind === "session" && state.cloudGuest === true);
    });
    return () => {
      alive = false;
    };
  }, []);
  return guest;
}
