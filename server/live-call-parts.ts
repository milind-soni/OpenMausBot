import type { LiveCallDeps, LiveSocket } from "./live-call-controller.ts";
import type { LiveEndpoint } from "./live-call.ts";

/** Closes a session whose call was cancelled before its sideband attached, so it does not run on unheard. */
export function closeOrphanSession(deps: Pick<LiveCallDeps, "openSocket" | "attachUrl">, sessionId: string, key: string, endpoint: LiveEndpoint, timeoutMs: number): void {
  let socket: LiveSocket;
  try {
    socket = deps.openSocket(deps.attachUrl(sessionId, endpoint), key, endpoint);
  } catch {
    return;
  }
  const done = () => {
    clearTimeout(timer);
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    try { socket.close(1000, "call cancelled"); } catch {}
  };
  const timer = setTimeout(done, timeoutMs);
  timer.unref?.();
  socket.onopen = () => {
    try { socket.send(JSON.stringify({ type: "session.close", event_id: "omb_cancelled" })); } catch {}
    done();
  };
  socket.onerror = done;
  socket.onclose = () => clearTimeout(timer);
}
