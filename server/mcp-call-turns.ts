import { CONTROL_ACT_WITHIN_MS } from "./control-client.ts";

/** The JSON-RPC id of a frame as a map key, or undefined when it has none. */
export function frameKey(frame: unknown): string | undefined {
  const id = frame && typeof frame === "object" ? (frame as { id?: unknown }).id : undefined;
  return id === undefined || id === null ? undefined : JSON.stringify(id);
}

function parsed(line: string, method: string): any {
  try {
    const frame = JSON.parse(line);
    return frame?.method === method ? frame : undefined;
  } catch {
    return undefined;
  }
}

/** The tools/call request in this line, if it is one that wants an answer. */
export function toolCallOf(line: string): { key: string; id: unknown; meta: unknown } | undefined {
  const frame = parsed(line, "tools/call");
  const key = frameKey(frame);
  return key === undefined ? undefined : { key, id: frame.id, meta: frame.params?._meta };
}

/** The key of the request this line cancels, if it is a cancel. */
export function cancelledKey(line: string): string | undefined {
  const frame = parsed(line, "notifications/cancelled");
  return frameKey(frame) === undefined ? frameKey({ id: frame?.params?.requestId }) : undefined;
}

/** Cua Driver 0.79's refusals of a call while the one before it still runs or stops. Nothing of the call was done. */
const NOT_STARTED = /^(?:A call is in progress|Previous call still stopping)\. No actions queued\./;
const TRY_AGAIN_MS = 50;

interface Call {
  key: string;
  /** The agent's call this one belongs to, which is itself unless a relay makes it. */
  owner: string;
  line: string;
  sent?: true;
}

/** Sends one connection's calls one at a time, in order: Cua Driver 0.79 refuses a call that arrives while another runs
 * on the same connection. Every other frame goes out at once. */
export function createCallTurns(options: {
  write: (line: string) => void;
  /** Asked when the turn of a call comes that waited behind another; false when it may not act any more and was answered. */
  mayStillAct?: (key: string, owner: string) => Promise<boolean>;
  /** The call that went out now, or undefined once none runs. */
  onRunning?: (key: string | undefined) => void;
}) {
  let running: Call | undefined;
  let waiting: Call[] = [];
  /** Until then a cancelled call may still be stopping. */
  let settlesBy = 0;
  const cancelled = new Set<string>();
  const put = (call: Call) => {
    call.sent = true;
    options.write(call.line);
    options.onRunning?.(call.key);
  };
  const next = () => {
    options.onRunning?.(undefined);
    const call = running = waiting.shift();
    if (!call) return;
    if (!options.mayStillAct) return put(call);
    void options.mayStillAct(call.key, call.owner).then((may) => {
      if (running !== call) return;
      if (may) put(call);
      else next();
    });
  };
  return {
    send(line: string, owner?: string): void {
      const key = toolCallOf(line)?.key;
      if (key === undefined) return options.write(line);
      const call: Call = { key, owner: owner ?? key, line };
      if (running) {
        waiting.push(call);
        return;
      }
      running = call;
      put(call);
    },
    /** The connection answered this id, with this error if any. False when the answer is not for the agent: the call was
     * cancelled, or was refused because a cancelled one still stops and is sent again. */
    answered(key: string | undefined, error?: unknown): boolean {
      if (key === undefined) return true;
      if (cancelled.delete(key)) return false;
      const call = running;
      if (key !== call?.key) return true;
      if (typeof error === "string" && NOT_STARTED.test(error) && Date.now() < settlesBy) {
        setTimeout(() => { if (running === call) options.write(call.line); }, TRY_AGAIN_MS);
        return false;
      }
      next();
      return true;
    },
    running(): string | undefined {
      return running?.sent ? running.key : undefined;
    },
    /** Takes a call back that did not go out yet; false when it did, or is not here. */
    withdraw(key: string): boolean {
      const at = waiting.findIndex((call) => call.key === key);
      if (at >= 0) {
        waiting.splice(at, 1);
        return true;
      }
      if (running?.key !== key || running.sent) return false;
      next();
      return true;
    },
    /** Tells the connection to stop the running call and goes on without its answer; false when it does not run. */
    cancel(key: string): boolean {
      if (running?.key !== key || !running.sent) return false;
      options.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: JSON.parse(key), reason: "Stopped" } }));
      cancelled.add(key);
      settlesBy = Date.now() + CONTROL_ACT_WITHIN_MS;
      next();
      return true;
    },
    /** The connection is gone: calls not sent yet never are. */
    close(): void {
      waiting = [];
      next();
    },
  };
}
