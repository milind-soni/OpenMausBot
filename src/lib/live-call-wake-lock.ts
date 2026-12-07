// A running Live call must not lose the screen: when the phone locks, the browser
// suspends the page, the WebRTC connection drops, and the call ends. The Screen
// Wake Lock API keeps the screen on while the call is live; re-acquiring on
// visibility covers lock/unlock and tab switches. Platforms without the API
// (Electron shells, some browsers) are a no-op.

/** The slice of WakeLockSentinel this module relies on. */
interface Sentinel {
  released?: boolean;
  release(): Promise<void>;
}

export interface WakeLockDeps {
  request(): Promise<Sentinel | null>;
  listenVisible(handler: () => void): () => void;
}

const browserDeps: WakeLockDeps = {
  request: async () => {
    const lock = (navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<Sentinel> } }).wakeLock;
    if (!lock) return null;
    try {
      return await lock.request("screen");
    } catch {
      return null;
    }
  },
  listenVisible: (handler) => {
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  },
};

/** Acquires the screen wake lock for a Live call and re-acquires it whenever the page
 * becomes visible again; returns the stop function. Safe to call without the API. */
export function holdLiveCallWakeLock(deps: WakeLockDeps = browserDeps): () => void {
  let current: Sentinel | null = null;
  let stopped = false;
  const acquire = () => {
    void deps.request().then((sentinel) => {
      if (stopped) return void sentinel?.release().catch(() => undefined);
      current = sentinel;
    }, () => undefined);
  };
  acquire();
  const stopListening = deps.listenVisible(() => {
    if (stopped || document.visibilityState !== "visible") return;
    if (current && !current.released) return;
    current = null;
    acquire();
  });
  return () => {
    stopped = true;
    stopListening();
    const sentinel = current;
    current = null;
    void sentinel?.release().catch(() => undefined);
  };
}
