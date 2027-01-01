// Read by the SSE fold too: auto-speak stands down for the bot on a call, or the two deadlock over the speaker.
import { useSyncExternalStore } from "react";

import { stopListening } from "./speech";
import { speaker } from "./tts";

let current: string | null = null;
/** The room thread a room's call is held in: only that thread's view shows it. */
let thread: string | null = null;
const watchers = new Set<() => void>();

// A call holds the speaker in its own page only, while the app's other windows (a chat's own window beside the main
// one) read replies aloud by their own state. While a call is on, this page writes the time and its own name to a key
// every window shares, every half second; a window that finds another page's time fresh reads nothing aloud
// (spoken-reply-stream). A page closed mid-call writes no more, and its time goes stale by itself.
const CALL_KEY = "openmausbot.voiceCall.v1", CALL_BEAT_MS = 500, PAGE = Math.random().toString(36).slice(2, 10);
let beat: ReturnType<typeof setInterval> | undefined, seenElsewhere = false, seenAt = 0;
const callTime = (): [number, string] => {
  const [at, page] = (globalThis.localStorage?.getItem(CALL_KEY) ?? "").split(":");
  return [Number(at) || 0, page ?? ""];
};

function shareCall(on: boolean) {
  if (beat) clearInterval(beat);
  beat = undefined;
  try {
    if (on) {
      const write = () => globalThis.localStorage?.setItem(CALL_KEY, `${Date.now()}:${PAGE}`);
      write();
      beat = setInterval(write, CALL_BEAT_MS);
      beat.unref?.();
    } else if (callTime()[1] === PAGE) {
      globalThis.localStorage?.removeItem(CALL_KEY);
    }
  } catch {
    // A page that cannot store leaves the other windows to their own state.
  }
}

/** Whether a call is on in another window of the app: the shared time is fresh and is another page's. */
export function callOnElsewhere(): boolean {
  const now = Date.now();
  if (now - seenAt < CALL_BEAT_MS / 2) return seenElsewhere;
  seenAt = now;
  try {
    const [at, page] = callTime();
    seenElsewhere = page !== PAGE && now - at < 3 * CALL_BEAT_MS;
  } catch {
    seenElsewhere = false;
  }
  return seenElsewhere;
}

function notify() {
  for (const fn of Array.from(watchers)) fn();
}

export function currentCall(): string | null {
  return current;
}

export function callThread(): string | null {
  return thread;
}

export function startCall(targetId: string, threadId?: string) {
  if (current === targetId && thread === (threadId ?? null)) return;
  // Silence both halves before ownership changes: the old overlay may not unmount until React's next render.
  speaker.stop();
  stopListening();
  current = targetId;
  thread = threadId ?? null;
  shareCall(true);
  notify();
}

/** Called after every start and end; returns its unsubscribe. */
export function onCallChange(fn: () => void): () => void {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}

/** A targetId keeps an async teardown from call A from hanging up a newer call B. */
export function endCall(targetId?: string): boolean {
  if (targetId && current !== targetId) return false;
  if (current === null) return false;
  current = null;
  thread = null;
  speaker.stop();
  stopListening();
  shareCall(false);
  notify();
  return true;
}

/** Deferred: StrictMode probes effects setup -> cleanup -> setup in development. */
export function deferCallCleanup(targetId: string, isMounted: () => boolean): void {
  queueMicrotask(() => {
    if (!isMounted()) endCall(targetId);
  });
}

export function useOnCall(): string | null {
  return useSyncExternalStore(onCallChange, () => current, () => current);
}

export function useCallThread(): string | null {
  return useSyncExternalStore(onCallChange, () => thread, () => thread);
}

const KEEPS_ESCAPE = "[role=menu], [role=listbox], [role=dialog], dialog";
const KEEPS_SPACE = "button, a[href], select, summary, [role=button], [role=menuitem], [role=menuitemradio], [role=option], [role=switch], [role=checkbox], [role=radio], [role=tab]";

/** What a key does on a call shown beside the chat: Escape hangs up and Space stops the reading, unless the key belongs
 * to what has focus (a menu or dialog's Escape, a button's Space, a space typed into a message). */
export function callKey(event: KeyboardEvent): "hang-up" | "stop-reading" | null {
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return null;
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (event.key === "Escape") return target?.closest(KEEPS_ESCAPE) ? null : "hang-up";
  if (event.code !== "Space") return null;
  const popup = target?.closest(KEEPS_ESCAPE);
  if (target?.closest(KEEPS_SPACE) || (popup && !popup.hasAttribute("data-meeting-stage"))) return null;
  const typed = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
    ? target.value
    : target?.isContentEditable ? target.textContent ?? "" : "";
  return typed.trim() ? null : "stop-reading";
}

/** The messages a call has not seen that came after one it has: older history loaded above the chat while the call runs
 * is never read aloud. */
export function newSince<T extends { id: string }>(messages: readonly T[], seen: ReadonlySet<string>): T[] {
  const first = messages.findIndex((message) => seen.has(message.id));
  return messages.filter((message, index) => index > first && !seen.has(message.id));
}
