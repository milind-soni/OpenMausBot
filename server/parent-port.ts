// The desktop app's private port to this server, and the only place in the server that listens on it.
//
// Electron's utility-process port holds what the app posted until its first listener is attached, then delivers it
// once, to whoever listens at that moment. A receiver that attaches later never sees those messages: the app's owner
// capability, posted as the server starts, was lost that way whenever a module listening at import ran ahead of the
// server's own receiver. So one listener is attached here, as this module loads, and every receiver registers with it
// instead. Each receiver is handed every message in arrival order, including the ones that arrived before it
// registered, and none can consume or drop a message meant for another.
//
// Plain Node (`openmausbot serve`, a Cloud home) has no such port: `desktopParent` is undefined and nothing is kept.

export type ParentMessageEvent = { data?: unknown };
export type ParentMessageListener = (event: ParentMessageEvent) => void;
export interface ParentPortLike {
  on(event: "message", listener: ParentMessageListener): void;
  postMessage(message: object): void;
}
export interface DesktopParent extends ParentPortLike {
  /** Startup is over: receivers that register from now on hear only what arrives after them, and nothing is kept. */
  seal(): void;
}

/** A sealed backlog is the normal state; this only bounds a process that never says its startup is over. */
export const PARENT_BACKLOG_LIMIT = 1024;

type Receiver = { listener: ParentMessageListener; waiting: ParentMessageEvent[] | null };

export function createParentDispatcher(port: ParentPortLike, options: { defer?: (work: () => void) => void; limit?: number } = {}): DesktopParent {
  const defer = options.defer ?? ((work) => void setImmediate(work));
  const limit = options.limit ?? PARENT_BACKLOG_LIMIT;
  const receivers: Receiver[] = [];
  let backlog: ParentMessageEvent[] | null = [];

  const hand = (receiver: Receiver, event: ParentMessageEvent) => {
    try {
      receiver.listener(event);
    } catch (error) {
      console.error(`[desktop-sync] a private parent message receiver failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  port.on("message", (event) => {
    if (backlog && backlog.push(event) >= limit) backlog = null;
    // A snapshot: a receiver registered by another's handling starts with the backlog, which already holds this one.
    for (const receiver of receivers.slice()) {
      if (receiver.waiting) receiver.waiting.push(event);
      else hand(receiver, event);
    }
  });

  return {
    on(event, listener) {
      if (event !== "message") return;
      const receiver: Receiver = { listener, waiting: backlog ? [...backlog] : [] };
      receivers.push(receiver);
      // Never inside the registering call: a receiver registered part-way through a module would run before the
      // values declared after it exist. Earlier messages reach it once the registering code has run on, as the
      // port's own delivery does.
      defer(() => {
        const waiting = receiver.waiting ?? [];
        // Emptied in place, so a message that arrives while these are handled still follows them.
        while (waiting.length) hand(receiver, waiting.shift()!);
        receiver.waiting = null;
      });
    },
    postMessage(message) { port.postMessage(message); },
    seal() { backlog = null; },
  };
}

const port = (process as NodeJS.Process & { parentPort?: ParentPortLike }).parentPort;

/** Only Electron's utility process supplies the port, private to the desktop main process; plain Node leaves it absent. */
export const desktopParent: DesktopParent | undefined = port ? createParentDispatcher(port) : undefined;
