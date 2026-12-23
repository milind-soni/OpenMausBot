import { serverFetch } from "./relay-server";
// A Cloud home on a plan that sleeps tells its pages it is going to sleep (a `power` frame on the event stream, or an
// "asleep" answer). From then on the page sends nothing in the background: any request reaching the Cloud would wake it.
// The next thing the person does (a click, a key, the window regaining focus) wakes it again, which takes about a second.
// On every other Cloud, and on a computer's own server, nothing here ever changes state.

/** Background requests (polls nobody asked for just now) carry this header, so the home doesn't count them as someone
 * using it (server/cloud-power.ts `countsAsActivity`). */
export const BACKGROUND_HEADER = "x-omb-background";
export const CLOUD_POWER_HEADER = "x-omb-cloud-power";
const WAKE_PATH = "/api/auth/session";

/** `person`: awake again because the person did something here (`markCloudAwake`), not because this app learnt it woke. */
type Listener = (asleep: boolean, person: boolean) => void;
const listeners = new Set<Listener>();
let asleep = false;
let detach: (() => void) | null = null;

export function cloudAsleep(): boolean {
  return asleep;
}

export function onCloudPower(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function set(next: boolean, person = false) {
  if (asleep === next) return;
  asleep = next;
  for (const listener of listeners) listener(next, person);
}

/** The person is back: wake the Cloud by using it. One request the home counts as someone using it (the event stream
 * reconnecting is not one) also ends a sleep it agreed to but has not carried out, so its held polls stop answering
 * "asleep". */
export function markCloudAwake(): void {
  if (!asleep) return;
  void serverFetch(WAKE_PATH).catch(() => {});
  detach?.();
  detach = null;
  set(false, true);
}

/** This app learnt the Cloud is awake again (woken from a phone, on schedule, or by its desktop's window): the page goes on as
 * before it slept, sending nothing on the person's behalf (no request that would count as someone using the Cloud). */
export function markCloudResumed(): void {
  if (!asleep) return;
  detach?.();
  detach = null;
  set(false);
}

/** The home agreed to sleep: stay quiet until the person does something. */
export function markCloudAsleep(target: Pick<Window, "addEventListener" | "removeEventListener"> | undefined = globalThis.window): void {
  if (asleep) return;
  set(true);
  if (!target) return;
  const wake = () => markCloudAwake();
  const events = ["pointerdown", "keydown", "focus", "touchstart"] as const;
  for (const name of events) target.addEventListener(name, wake, { capture: true });
  detach = () => { for (const name of events) target.removeEventListener(name, wake, { capture: true }); };
}

/** The page is out of sight: a background tab, a minimized or hidden window. */
export function pageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** Resolves once the page shows again (at once when it isn't hidden); rejects if `signal` aborts first. */
export function pageShown(signal?: AbortSignal): Promise<void> {
  if (!pageHidden()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => { document.removeEventListener("visibilitychange", check); signal?.removeEventListener("abort", abort); };
    const check = () => { if (!pageHidden()) { done(); resolve(); } };
    const abort = () => { done(); reject(signal?.reason ?? new DOMException("The request was aborted.", "AbortError")); };
    if (signal?.aborted) { abort(); return; }
    document.addEventListener("visibilitychange", check);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** An "asleep" answer from the home (held polls and refused background requests carry it). */
export function asleepAnswer(response: Pick<Response, "status" | "headers">): boolean {
  return response.status === 503 && response.headers.get(CLOUD_POWER_HEADER) === "asleep";
}

/** The event stream's frame for it. */
export function sleepingFrame(frame: { kind: string; state?: unknown }): boolean {
  return frame.kind === "power" && frame.state === "sleeping";
}

/** Tests only. */
export function resetCloudPowerForTests(): void {
  detach?.();
  detach = null;
  asleep = false;
  listeners.clear();
}
