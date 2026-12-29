/** The JSON-RPC id of a frame as a map key, or undefined when it has none. */
export function frameKey(frame: unknown): string | undefined {
  const id = frame && typeof frame === "object" ? (frame as { id?: unknown }).id : undefined;
  return id === undefined || id === null ? undefined : JSON.stringify(id);
}

function callKey(line: string): string | undefined {
  if (!line.includes('"tools/call"')) return undefined;
  try {
    const frame = JSON.parse(line);
    return frame?.method === "tools/call" ? frameKey(frame) : undefined;
  } catch {
    return undefined;
  }
}

/** Sends one connection's calls one at a time, in order: Cua Driver 0.79 refuses a call that arrives while another runs
 * on the same connection ("A call is in progress. No actions queued."). Every other frame goes out at once. */
export function createCallTurns(write: (line: string) => void) {
  let running: string | undefined;
  let waiting: Array<{ key: string; line: string }> = [];
  let onSent: Array<() => void> = [];
  const next = () => {
    const call = waiting.shift();
    running = call?.key;
    if (call) write(call.line);
    if (waiting.length) return;
    for (const done of onSent) done();
    onSent = [];
  };
  return {
    send(line: string): void {
      const key = callKey(line);
      if (key !== undefined && running !== undefined) {
        waiting.push({ key, line });
        return;
      }
      if (key !== undefined) running = key;
      write(line);
    },
    /** The connection answered this id: the next call goes out. */
    answered(key: string | undefined): void {
      if (running !== undefined && key === running) next();
    },
    /** Settles once every call given so far went out. */
    allSent(): Promise<void> {
      return waiting.length ? new Promise((resolve) => { onSent.push(resolve); }) : Promise.resolve();
    },
    /** The connection is gone: calls not sent yet never are. */
    close(): void {
      waiting = [];
      next();
    },
  };
}
