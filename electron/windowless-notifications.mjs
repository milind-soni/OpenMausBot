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
 *   place(): string | null,
 *   connect(origin: string, route: string, signal: AbortSignal): Promise<Response>,
 *   show(origin: string, notification: object): unknown,
 *   sleeping?(origin: string): void,
 *   now?: () => number,
 *   setTimer?: typeof setInterval,
 * }} deps `place`: the origin to hear, null while a window is open. `sleeping`: a Cloud said that it is going to sleep.
 */
export function createWindowlessNotifications({ place, connect, show, sleeping = () => {}, now = Date.now, setTimer = setInterval }) {
  let stream = null;
  /** The last event heard, for the server to send what came after it. */
  let heard = null;
  let failures = 0, retryAt = 0;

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
    if (!origin) { heard = null; failures = 0; retryAt = 0; }
    else if (!stream && now() >= retryAt) void follow(origin);
  }

  return {
    /** Looks now, and again every LOOK_MS. */
    start() { setTimer(look, LOOK_MS)?.unref?.(); look(); },
    look,
  };
}
