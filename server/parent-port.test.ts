import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { createParentDispatcher, desktopParent, type ParentMessageListener } from "./parent-port.ts";

/** A port that delivers as the desktop app's does: what was posted is held until the first listener is attached, then
 * handed over a turn later, once, to the listeners attached by then. */
function appPort() {
  const listeners: ParentMessageListener[] = [];
  const held: unknown[] = [];
  const sent: object[] = [];
  let started = false;
  let turn: (() => void) | null = null;
  const deliver = (data: unknown) => { for (const listener of listeners.slice()) listener({ data }); };
  return {
    port: {
      on(_event: "message", listener: ParentMessageListener) {
        listeners.push(listener);
        if (started) return;
        started = true;
        turn = () => { for (const data of held.splice(0)) deliver(data); };
      },
      postMessage(message: object) { sent.push(message); },
    },
    sent,
    /** The app posts. */
    post(data: unknown) { if (turn === null && started) deliver(data); else held.push(data); },
    /** The turn after the first listener: the held messages arrive. */
    turn() { turn?.(); turn = null; },
  };
}

/** Deferred work, run when the test says the registering code has run on. */
function deferred() {
  const waiting: Array<() => void> = [];
  return { defer: (work: () => void) => { waiting.push(work); }, run() { for (const work of waiting.splice(0)) work(); } };
}

const TOKEN = { type: "openmausbot:desktop-mutation-token", token: "t" };
const KEY = { type: "openmausbot:phone-secret-key" };

describe("the desktop app's private port", () => {
  it("loses what the app posted at start for a receiver that listens on the port itself, after another did", () => {
    const app = appPort();
    app.post(TOKEN);
    const early: unknown[] = [];
    const late: unknown[] = [];
    app.port.on("message", ({ data }) => early.push(data)); // a module that listens as it is imported
    app.turn(); // the server's start waits on something
    app.port.on("message", ({ data }) => late.push(data)); // the server's own receiver
    expect(early).toEqual([TOKEN]);
    expect(late).toEqual([]);
  });

  it("hands every receiver what the app posted at start, whenever it registers", () => {
    const app = appPort();
    const later = deferred();
    app.post(TOKEN);
    app.post(KEY);
    const parent = createParentDispatcher(app.port, { defer: later.defer });
    const early: unknown[] = [];
    const late: unknown[] = [];
    parent.on("message", ({ data }) => early.push(data));
    app.turn();
    later.run();
    parent.on("message", ({ data }) => late.push(data));
    later.run();
    app.post({ type: "after" });
    expect(early).toEqual([TOKEN, KEY, { type: "after" }]);
    expect(late).toEqual([TOKEN, KEY, { type: "after" }]);
  });

  it("never runs a receiver inside the call that registers it", () => {
    const app = appPort();
    const later = deferred();
    const parent = createParentDispatcher(app.port, { defer: later.defer });
    app.post(TOKEN);
    app.turn();
    const heard: unknown[] = [];
    parent.on("message", ({ data }) => heard.push(data));
    expect(heard).toEqual([]);
    later.run();
    expect(heard).toEqual([TOKEN]);
  });

  it("keeps arrival order when a message arrives before the earlier ones were handed over", () => {
    const app = appPort();
    const later = deferred();
    const parent = createParentDispatcher(app.port, { defer: later.defer });
    app.post(TOKEN);
    app.turn();
    const heard: unknown[] = [];
    parent.on("message", ({ data }) => heard.push(data));
    app.post(KEY);
    expect(heard).toEqual([]);
    later.run();
    app.post({ type: "after" });
    expect(heard).toEqual([TOKEN, KEY, { type: "after" }]);
  });

  it("lets no receiver consume or drop a message meant for another", () => {
    const app = appPort();
    const later = deferred();
    const parent = createParentDispatcher(app.port, { defer: later.defer });
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const heard: unknown[] = [];
      parent.on("message", () => { throw new Error("not mine"); });
      parent.on("message", ({ data }) => heard.push(data));
      app.post(TOKEN);
      app.turn();
      later.run();
      app.post(KEY);
      expect(heard).toEqual([TOKEN, KEY]);
      expect(failed).toHaveBeenCalledTimes(2);
    } finally {
      failed.mockRestore();
    }
  });

  it("keeps nothing once startup is over, and a later receiver hears only what follows", () => {
    const app = appPort();
    const later = deferred();
    const parent = createParentDispatcher(app.port, { defer: later.defer });
    const before: unknown[] = [];
    parent.on("message", ({ data }) => before.push(data));
    app.post(TOKEN);
    app.turn();
    parent.seal();
    later.run();
    const after: unknown[] = [];
    parent.on("message", ({ data }) => after.push(data));
    later.run();
    app.post(KEY);
    expect(before).toEqual([TOKEN, KEY]);
    expect(after).toEqual([KEY]);
  });

  it("stops keeping messages at its limit, for a process that never says startup is over", () => {
    const app = appPort();
    const later = deferred();
    const parent = createParentDispatcher(app.port, { defer: later.defer, limit: 3 });
    parent.on("message", () => {});
    app.turn();
    for (let n = 0; n < 5; n++) app.post({ n });
    const heard: unknown[] = [];
    parent.on("message", ({ data }) => heard.push(data));
    later.run();
    app.post({ n: 5 });
    expect(heard).toEqual([{ n: 5 }]);
  });

  it("posts to the app through the same port", () => {
    const app = appPort();
    createParentDispatcher(app.port).postMessage({ type: "answer" });
    expect(app.sent).toEqual([{ type: "answer" }]);
  });

  it("is absent under plain Node, where there is no app", () => {
    expect(desktopParent).toBeUndefined();
  });
});

// A second listener on the port itself can be attached after the port started delivering, and then misses what the app
// posted at start. Every receiver registers with parent-port.ts instead; these files name a worker thread's port, which
// is another thing.
const WORKER_THREAD_PORTS = new Set(["server/text-changes.worker.ts", "server/message-search.worker.ts", "server/lending-memory.worker.ts", "server/cloud-sync-walk.worker.ts", "server/workspace-backup.worker.ts", "server/workspace-backup-job.worker.ts", "server/doctor-quick-check.worker.ts", "server/routine-script.worker.ts", "server/host/transcript-mentions.ts", "server/workflows/batches.ts"]);

describe("listening on the desktop app's port", () => {
  it("happens only in parent-port.ts", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const offenders: string[] = [];
    const seen = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(path); continue; }
        if (!/\.(?:ts|mts|cts|mjs|cjs|js)$/.test(entry.name) || /\.test\.[a-z]+$/.test(entry.name)) continue;
        const name = relative(root, path).split(sep).join("/");
        if (name === "server/parent-port.ts" || name.startsWith("server/testing/")) continue;
        if (!/\bparentPort\b/.test(readFileSync(path, "utf8"))) continue;
        seen.add(name);
        if (!WORKER_THREAD_PORTS.has(name)) offenders.push(name);
      }
    };
    walk(join(root, "server"));
    expect(offenders, "register with desktopParent (server/parent-port.ts) instead of naming process.parentPort").toEqual([]);
    // A file that no longer names a port leaves the list, so the list never excuses a new one by an old name.
    expect([...WORKER_THREAD_PORTS].filter((name) => !seen.has(name))).toEqual([]);
  });
});
