import type { SessionState } from "./session";

/** How long an answer serves the readers that come after it. Long enough for one screen's parts to mount, short enough
 * that nobody acts on an old answer. */
export const SESSION_REUSE_MS = 3_000;

let generation = 0;
let kept: { state: SessionState; at: number } | null = null;
let reading: Promise<SessionState> | null = null;
let watching = false;
/** "changed": who is signed in may be different now, so whoever shows them asks at once instead of after the write. */
export type SessionForgotten = "changed" | "write-started" | "write-finished";
const forgottenListeners = new Set<(why: SessionForgotten) => void>();

/** Runs whenever forgetSharedSession() invalidates cached session state. */
export function onSharedSessionForgotten(listener: (why: SessionForgotten) => void): () => void {
  forgottenListeners.add(listener);
  return () => forgottenListeners.delete(listener);
}

/** Whatever may have changed who is signed in or what they may do calls this: the kept answer is dropped, and a read
 * under way is neither kept nor joined by later readers. */
export function forgetSharedSession(why: SessionForgotten = "changed"): void {
  generation += 1;
  kept = null;
  reading = null;
  for (const listener of forgottenListeners) listener(why);
}

/** When the server gave the answer that is kept now, or null when none is. */
export function sharedSessionAnsweredAt(): number | null {
  return kept?.at ?? null;
}

function watchDesktopAccount(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  window.ogb?.cloudAccount?.onState?.(() => forgetSharedSession());
}

/** One session read for readers that ask together: they share the request under way, and its answer serves those that
 * ask within SESSION_REUSE_MS. Only a session or this computer's own trust is kept; a refusal or a failed read is asked
 * again by the next reader. */
export function sharedSessionRead(read: () => Promise<SessionState>, now: () => number = Date.now): Promise<SessionState> {
  watchDesktopAccount();
  if (kept) {
    const age = now() - kept.at;
    if (age >= 0 && age < SESSION_REUSE_MS) return Promise.resolve(kept.state);
    kept = null;
  }
  if (reading) return reading;
  const asked = generation;
  const request = read().then((state) => {
    if (asked === generation && (state.kind === "session" || state.kind === "loopback")) kept = { state, at: now() };
    return state;
  }).finally(() => { if (reading === request) reading = null; });
  reading = request;
  return request;
}
