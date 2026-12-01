import type { Message } from "./store.ts";
import type { LiveCallDeps, LiveSocket } from "./live-call-controller.ts";
import type { LiveEndpoint } from "./live-call.ts";

const MAX_REMEMBERED_LINES = 500;

export function rememberLine(lines: Set<string>, id: string): void {
  lines.add(id);
  if (lines.size > MAX_REMEMBERED_LINES) lines.delete(lines.values().next().value!);
}

/** A check-back, routine or the app itself started a turn here: its answer is the bot's own update. */
export function automatedHere(message: Message): boolean {
  return Boolean(message.automated) && !message.peerAsk && !message.aside && !message.relayed && message.via !== "api";
}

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
