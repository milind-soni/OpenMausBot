import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  crashVerdict,
  currentTurn,
  FATAL_EXIT_DEADLINE_MS,
  installCrashGuard,
  isTransientTimeoutRejection,
  runInTurn,
  STORM_LIMIT,
  STORM_WINDOW_MS,
  TRANSIENT_LOG_INTERVAL_MS,
  TRANSIENT_STORM_LIMIT,
  withTurnScope,
} from "./crash-guard.ts";
import type { ProviderInstance } from "./contracts.ts";
import { CRASH_EXIT_CODE } from "./restart.ts";

const peerGone = (code: string) => Object.assign(new Error("socket hang up"), { code });

function rig(turnRunning = true) {
  const events = new EventEmitter();
  const calls = { failed: [] as string[], shutdown: [] as number[], exit: [] as number[], log: [] as string[] };
  let clock = 0;
  installCrashGuard({
    failTurn: (turn) => { calls.failed.push(turn.threadId); return turnRunning; },
    shutdown: (code) => calls.shutdown.push(code),
    exit: (code) => calls.exit.push(code),
    log: (line) => calls.log.push(line),
    redact: (text) => text.replaceAll("sk-secret", "[redacted]"),
    now: () => clock,
    on: (event, listener) => events.on(event, listener),
  });
  return {
    calls,
    raise: (kind: "uncaughtException" | "unhandledRejection", error: unknown) => events.emit(kind, error),
    tick: (ms: number) => { clock += ms; },
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("the crash guard's rule", () => {
  it("stops only the turn an error came from, keeps the server up for a rejection or a peer gone, and closes for anything else", () => {
    const turn = { botId: "b", threadId: "t" };
    expect(crashVerdict("exception", new TypeError("x"), turn, 1)).toBe("fail-turn");
    expect(crashVerdict("rejection", new TypeError("x"), turn, 1)).toBe("fail-turn");
    expect(crashVerdict("rejection", new TypeError("x"), undefined, 1)).toBe("keep");
    expect(crashVerdict("exception", peerGone("EPIPE"), undefined, 1)).toBe("keep");
    expect(crashVerdict("exception", peerGone("ECONNRESET"), undefined, 1)).toBe("keep");
    expect(crashVerdict("exception", new TypeError("x"), undefined, 1)).toBe("exit");
    expect(crashVerdict("exception", new RangeError("Maximum call stack size exceeded"), turn, 1)).toBe("exit");
    expect(crashVerdict("rejection", new TypeError("x"), turn, STORM_LIMIT + 1)).toBe("exit");
  });

  it("knows the turn an error came from across a timer and a promise started inside it", async () => {
    const seen: Array<string | undefined> = [];
    await runInTurn({ botId: "b", threadId: "t1" }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      seen.push(currentTurn()?.threadId);
      await Promise.resolve().then(() => seen.push(currentTurn()?.threadId));
    });
    seen.push(currentTurn()?.threadId);
    expect(seen).toEqual(["t1", "t1", undefined]);
  });
});

describe("installCrashGuard", () => {
  it("stops the turn and keeps the server up when a turn's own work throws or rejects", async () => {
    const { calls, raise } = rig();
    await runInTurn({ botId: "b", threadId: "t1" }, async () => {
      await Promise.resolve();
      raise("uncaughtException", new TypeError("cannot read properties of undefined (sk-secret)"));
      raise("unhandledRejection", new Error("later"));
    });
    expect(calls.failed).toEqual(["t1", "t1"]);
    expect(calls.shutdown).toEqual([]);
    expect(calls.exit).toEqual([]);
    expect(calls.log[0]).toContain("uncaught exception in the turn of bot b thread t1: TypeError: cannot read properties of undefined ([redacted])");
    expect(calls.log[0]).not.toContain("sk-secret");
  });

  it("closes when the turn an error is filed under is no longer running: nothing was stopped, so nothing is known to be whole", async () => {
    vi.useFakeTimers();
    const { calls, raise } = rig(false);
    await runInTurn({ botId: "b", threadId: "warm" }, async () => { raise("uncaughtException", new TypeError("late callback")); });
    expect(calls.failed).toEqual(["warm"]);
    expect(calls.shutdown).toEqual([CRASH_EXIT_CODE]);
    expect(calls.log[1]).toContain("no running turn of thread warm to stop");
  });

  it("files only a driver's own work under a turn: what it hands the server through its events runs outside the turn", async () => {
    const seen: Array<string | undefined> = [];
    let emit: (event: never) => void = () => {};
    const instance = withTurnScope({ adapter: {
      sendTurn: async () => { seen.push(currentTurn()?.threadId); await Promise.resolve(); setTimeout(() => emit({} as never), 1); },
      onEvent: (listener: (event: never) => void) => { emit = listener; return () => {}; },
    } } as unknown as Pick<ProviderInstance, "adapter">);
    instance.adapter.onEvent(() => seen.push(currentTurn()?.threadId ?? "outside"));
    await instance.adapter.sendTurn({ threadId: "t9", botId: "b" } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen).toEqual(["t9", "outside"]);
  });

  it("logs a rejection outside any turn and a peer that went away, and stays up", () => {
    const { calls, raise } = rig();
    raise("unhandledRejection", new Error("fetch failed"));
    raise("uncaughtException", peerGone("EPIPE"));
    expect(calls.log).toHaveLength(2);
    expect(calls.log[1]).toContain("[EPIPE]");
    expect(calls.shutdown).toEqual([]);
  });

  it("closes cleanly with the crash code on an error it cannot place, and exits anyway if the close hangs or fails again", () => {
    vi.useFakeTimers();
    const { calls, raise } = rig();
    raise("uncaughtException", new TypeError("x is not a function"));
    expect(calls.shutdown).toEqual([CRASH_EXIT_CODE]);
    expect(calls.exit).toEqual([]);
    vi.advanceTimersByTime(FATAL_EXIT_DEADLINE_MS);
    expect(calls.exit).toEqual([CRASH_EXIT_CODE]);
    // During close: unhandledRejection does not exit early (re-entrancy lock)
    raise("unhandledRejection", new Error("during the close"));
    expect(calls.exit).toEqual([CRASH_EXIT_CODE]);
    // But uncaughtException during close triggers immediate secondary exit
    raise("uncaughtException", new Error("fatal during close"));
    expect(calls.exit).toEqual([CRASH_EXIT_CODE, CRASH_EXIT_CODE]);
    expect(calls.shutdown).toHaveLength(1);
  });

  it("closes when errors keep coming, even ones it would survive alone; a quiet minute resets the count", () => {
    vi.useFakeTimers();
    const { calls, raise, tick } = rig();
    for (let i = 0; i < STORM_LIMIT; i++) raise("unhandledRejection", new Error(`e${i}`));
    tick(STORM_WINDOW_MS + 1);
    for (let i = 0; i < STORM_LIMIT; i++) raise("unhandledRejection", new Error(`f${i}`));
    expect(calls.shutdown).toEqual([]);
    raise("unhandledRejection", new Error("one too many"));
    expect(calls.shutdown).toEqual([CRASH_EXIT_CODE]);
  });
});

describe("transient timeout rejection bucket (5 invariants)", () => {
  it("invariant 1: 20 TimeoutError rejections in 60s do not exit and do not pollute recent fatal bucket", () => {
    vi.useFakeTimers();
    const { calls, raise } = rig();
    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    for (let i = 0; i < 20; i++) {
      raise("unhandledRejection", timeoutErr);
    }
    expect(calls.shutdown).toEqual([]);
    expect(calls.exit).toEqual([]);

    // Fatal bucket (recent) was not polluted, so it still tolerates up to STORM_LIMIT (10) normal rejections
    for (let i = 0; i < STORM_LIMIT; i++) {
      raise("unhandledRejection", new Error(`normal rejection ${i}`));
    }
    expect(calls.shutdown).toEqual([]);

    // 11th normal rejection trips the normal storm limit
    raise("unhandledRejection", new Error("trip fatal bucket"));
    expect(calls.shutdown).toEqual([CRASH_EXIT_CODE]);
  });

  it("invariant 2: 10 TimeoutErrors + 1 normal ECONNRESET still keeps server up", () => {
    vi.useFakeTimers();
    const { calls, raise } = rig();
    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    for (let i = 0; i < 10; i++) {
      raise("unhandledRejection", timeoutErr);
    }
    raise("uncaughtException", peerGone("ECONNRESET"));
    expect(calls.shutdown).toEqual([]);
    expect(calls.exit).toEqual([]);
  });

  it("invariant 3: 101 TimeoutErrors within 60s triggers exitCode=70 fallback protection", () => {
    vi.useFakeTimers();
    const { calls, raise } = rig();
    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    for (let i = 0; i < TRANSIENT_STORM_LIMIT; i++) {
      raise("unhandledRejection", timeoutErr);
    }
    expect(calls.shutdown).toEqual([]);
    expect(calls.exit).toEqual([]);

    // 101st transient rejection trips TRANSIENT_STORM_LIMIT fallback
    raise("unhandledRejection", timeoutErr);
    expect(calls.shutdown).toEqual([CRASH_EXIT_CODE]);
  });

  it("invariant 4: secondary rejection during closing=true does not prematurely hard kill process", () => {
    vi.useFakeTimers();
    const { calls, raise } = rig();
    raise("uncaughtException", new TypeError("fatal bootstrap crash"));
    expect(calls.shutdown).toEqual([CRASH_EXIT_CODE]);
    expect(calls.exit).toEqual([]);

    // While closing: asynchronous rejection must NOT invoke immediate hard exit
    raise("unhandledRejection", new Error("cleanup async timeout"));
    expect(calls.exit).toEqual([]);

    // But uncaughtException during close forces immediate secondary exit
    raise("uncaughtException", new Error("hard error during close"));
    expect(calls.exit).toEqual([CRASH_EXIT_CODE]);
  });

  it("invariant 5: TypeError(cause=TimeoutError) and UND_ERR_HEADERS_TIMEOUT correctly hit transient bucket", () => {
    expect(
      isTransientTimeoutRejection(
        "rejection",
        new TypeError("fetch failed", { cause: Object.assign(new Error("timeout"), { name: "TimeoutError" }) }),
      ),
    ).toBe(true);
    expect(
      isTransientTimeoutRejection(
        "rejection",
        Object.assign(new Error("headers timeout"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
      ),
    ).toBe(true);
    expect(
      isTransientTimeoutRejection(
        "rejection",
        Object.assign(new Error("abort"), { name: "AbortError" }),
      ),
    ).toBe(true);
    expect(
      isTransientTimeoutRejection(
        "rejection",
        Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
      ),
    ).toBe(true);
    expect(
      isTransientTimeoutRejection(
        "rejection",
        new Error("nested cause", { cause: new Error("inner", { cause: Object.assign(new Error(), { code: "ETIMEDOUT" }) }) }),
      ),
    ).toBe(true);

    // Negative cases: exceptions or non-transient rejections do not hit transient bucket
    expect(
      isTransientTimeoutRejection("exception", Object.assign(new Error("timeout"), { name: "TimeoutError" })),
    ).toBe(false);
    expect(
      isTransientTimeoutRejection("rejection", new TypeError("plain type error")),
    ).toBe(false);
    expect(
      isTransientTimeoutRejection("rejection", null),
    ).toBe(false);
  });

  it("folds transient timeout log lines within 5 seconds", () => {
    vi.useFakeTimers();
    const { calls, raise, tick } = rig();
    const timeoutErr = Object.assign(new Error("timeout"), { name: "TimeoutError" });

    // First log line appears immediately
    raise("unhandledRejection", timeoutErr);
    expect(calls.log).toHaveLength(1);
    expect(calls.log[0]).toContain("crash guard: unhandled rejection");

    // Rapid rejections within TRANSIENT_LOG_INTERVAL_MS (5s) are suppressed
    raise("unhandledRejection", timeoutErr);
    raise("unhandledRejection", timeoutErr);
    expect(calls.log).toHaveLength(1);

    // After 5 seconds, next rejection logs suppressed count
    tick(TRANSIENT_LOG_INTERVAL_MS);
    raise("unhandledRejection", timeoutErr);
    expect(calls.log).toHaveLength(2);
    expect(calls.log[1]).toContain("(+2 suppressed in window)");
  });

  it("does not escalate to exit if turn is already ended when transient rejection occurs", async () => {
    const { calls, raise } = rig(false); // failTurn returns false (turn not found)
    const timeoutErr = Object.assign(new Error("timeout"), { name: "TimeoutError" });
    await runInTurn({ botId: "b", threadId: "ended-thread" }, async () => {
      raise("unhandledRejection", timeoutErr);
    });
    // failTurn was attempted, but because it's transient, it does NOT degrade to exit
    expect(calls.failed).toEqual(["ended-thread"]);
    expect(calls.shutdown).toEqual([]);
    expect(calls.exit).toEqual([]);
  });
});

describe("the crash guard in a real process", () => {
  const run = async (body: string) => {
    const { spawn } = await import("node:child_process");
    const guard = new URL("./crash-guard.ts", import.meta.url).href;
    const script = `import { installCrashGuard, runInTurn } from ${JSON.stringify(guard)};
      installCrashGuard({ failTurn: (turn) => { console.log("failed " + turn.threadId); return true; }, shutdown: (code) => { console.log("closing"); setTimeout(() => process.exit(code), 10); }, log: (line) => console.log(line.split("\\n")[0]) });
      ${body}`;
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    return { code, out };
  };

  it("stays up through a turn's own error and exits after its work, and closes with the crash code on an error outside any turn", async () => {
    const survived = await run(`runInTurn({ botId: "b", threadId: "t" }, () => setTimeout(() => { throw new TypeError("boom"); }, 5)); setTimeout(() => { console.log("still up"); }, 50);`);
    expect(survived.code).toBe(0);
    expect(survived.out).toContain("failed t");
    expect(survived.out).toContain("still up");
    const fatal = await run(`setTimeout(() => { throw new TypeError("boom"); }, 5); setTimeout(() => console.log("never"), 5_000);`);
    expect(fatal.code).toBe(CRASH_EXIT_CODE);
    expect(fatal.out).toContain("closing");
    expect(fatal.out).not.toContain("never");
  }, 30_000);
});