import { BACKGROUND_HEADERS } from "./cloud-power.mjs";
import { readFrames } from "./talk-server.mjs";

const EVENTS = "/api/events?screens=off&frames=thread&changes=any&runs=active&replay=merged";
export const LOOK_MS = 5_000;
/** A place that can't be reached is tried again after 5 s, then each time twice as long, up to this. */
const RETRY_MAX_MS = 60_000;
/** The server pings every 15 seconds or so; a stream silent this long is dead (the computer slept, the network changed). */
export const STALE_MS = 40_000;

/**
 * Hears a place's `notify` frames while the app runs with no window, when there is no page to hear them.
 * @param {{
 *   window(): { isDestroyed(): boolean } | null,
 *   stopping(): boolean,
 *   environment(): { origin?: string, team?: unknown } | null,
 *   homeOrigin(): string | null,
 *   localOrigin(): string,
 *   localRequest(route: string, init: { signal: AbortSignal }): Promise<Response>,
 *   fetch: typeof fetch,
 *   show(origin: string, notification: object): unknown,
 *   sleeping?(origin: string): void,
 *   now?: () => number,
 *   setTimer?: typeof setInterval,
 * }} deps `environment`: the saved place the app is on. `homeOrigin`: the Cloud the home window is for, if any.
 * `sleeping`: a Cloud said that it is going to sleep.
 */
export function createWindowlessNotifications({
  window, stopping, environment, homeOrigin, localOrigin, localRequest, fetch, show, sleeping = () => {}, now = Date.now, setTimer = setInterval,
}) {
  let stream = null;
  /** The last event heard, for the server to send what came after it. */
  let heard = null;
  let failures = 0, retryAt = 0;
  let lastOrigin = null;

  /** The origin to hear, null while a window is open. */
  const place = () => {
    const shown = window(), saved = environment();
    // A Team Cloud takes an open stream for its person being there, and holds back what it sends to someone away.
    if (stopping() || saved?.team || (shown && !shown.isDestroyed())) return null;
    return homeOrigin() ?? saved?.origin ?? localOrigin();
  };
  const connect = (origin, route, signal) => (origin === localOrigin() ? localRequest(route, { signal })
    : fetch(`${origin}${route}`, { headers: BACKGROUND_HEADERS, credentials: "include", cache: "no-store", redirect: "error", signal }));

  async function follow(origin) {
    const mine = stream = { origin, stop: new AbortController(), at: now() };
    retryAt = now() + Math.min(LOOK_MS * 2 ** failures++, RETRY_MAX_MS);
    const { signal } = mine.stop;
    try {
      const response = await connect(origin, heard ? `${EVENTS}&since=${encodeURIComponent(heard)}` : EVENTS, signal);
      if (!response.ok || !response.body) { await response.body?.cancel(); return; }
      await readFrames(response.body, (frame, id) => {
        mine.at = now();
        if (frame.kind === "hello") {
          failures = 0;
          retryAt = 0;
          if (frame.resumed !== true) heard = frame.cursor ?? null;
        } else if (id) heard = id;
        if (frame.kind === "power" && frame.state === "sleeping") { sleeping(origin); mine.stop.abort(); }
        if (frame.kind === "notify" && frame.notification && place() === origin) show(origin, frame.notification);
      }, signal);
    } catch { /* the next look connects again */ } finally { if (stream === mine) stream = null; }
  }

  function look() {
    const origin = place();
    if (stream && (stream.origin !== origin || now() - stream.at >= STALE_MS)) {
      stream.stop.abort();
      stream = null;
    }
    if (origin !== lastOrigin) {
      lastOrigin = origin;
      heard = null;
      failures = 0;
      retryAt = 0;
    }
    if (origin && !stream && now() >= retryAt) void follow(origin);
  }

  return {
    /** Looks now, and again every LOOK_MS. */
    start() { setTimer(look, LOOK_MS)?.unref?.(); look(); },
    look,
  };
}
