import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { enabledMcpMounts, MCP_STARTUP_WAIT_MS, mcpStartupTracker, mcpStartupWaitMs, supportsMcpStartup } from "./codex-mcp-startup.ts";

afterEach(() => {
  vi.useRealTimers();
});

const tracking = (promise: Promise<boolean>) => {
  const state: { result?: boolean } = {};
  void promise.then((result) => { state.result = result; });
  return state;
};
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const live = () => new AbortController().signal;

describe("mcpStartupTracker", () => {
  it("skips unsupported versions and preserves support for newer releases", () => {
    expect(supportsMcpStartup("codex_cli_rs/0.116.0 (test)")).toBe(false);
    expect(supportsMcpStartup("codex_cli_rs/0.117.0 (test)")).toBe(true);
    expect(supportsMcpStartup("codex_cli_rs/1.0.0 (test)")).toBe(true);
  });

  it("honors disabled effective mounts except when thread selection overrides them", () => {
    const config = { mcp_servers: { one: { enabled: false }, two: { enabled: true } } };
    expect(enabledMcpMounts(["one", "two"], config, false)).toEqual(["two"]);
    expect(enabledMcpMounts(["one", "two"], config, true)).toEqual(["one", "two"]);
  });

  it("waits for the later of two servers", async () => {
    const tracker = mcpStartupTracker(new EventEmitter());
    const wait = tracking(tracker.settled(["first", "second"], live(), 60_000));
    tracker.record({ name: "first", status: "ready" });
    await flush();
    expect(wait.result).toBeUndefined();
    tracker.record({ name: "second", status: "ready" });
    await flush();
    expect(wait.result).toBe(true);
  });
  it("does not wait when no server was named", async () => {
    await expect(mcpStartupTracker(new EventEmitter()).settled([], live(), 60_000)).resolves.toBe(true);
  });

  it("waits for a server Codex has not reported yet, through starting, until it is ready", async () => {
    const tracker = mcpStartupTracker(new EventEmitter());
    const wait = tracking(tracker.settled(["openmausbot_connectors"], live(), 60_000));
    await flush();
    expect(wait.result).toBeUndefined();
    tracker.record({ threadId: null, name: "openmausbot_connectors", status: "starting", error: null, failureReason: null });
    await flush();
    expect(wait.result).toBeUndefined();
    tracker.record({ threadId: null, name: "openmausbot_connectors", status: "ready", error: null, failureReason: null });
    await flush();
    expect(wait.result).toBe(true);
  });

  it("treats failed and cancelled as settled", async () => {
    const tracker = mcpStartupTracker(new EventEmitter());
    const wait = tracking(tracker.settled(["agents", "data"], live(), 60_000));
    tracker.record({ name: "agents", status: "failed", error: "MCP client for `agents` timed out after 30 seconds." });
    await flush();
    expect(wait.result).toBeUndefined();
    tracker.record({ name: "data", status: "cancelled" });
    await flush();
    expect(wait.result).toBe(true);
  });

  it("resolves at once for servers that already settled, and ignores servers it was not asked about", async () => {
    const tracker = mcpStartupTracker(new EventEmitter());
    tracker.record({ name: "openmausbot_connectors", status: "ready" });
    tracker.record({ name: "context7", status: "starting" });
    await expect(tracker.settled(["openmausbot_connectors"], live(), 60_000)).resolves.toBe(true);
  });

  it("answers false when the wait is aborted or the app-server exits", async () => {
    const appServer = new EventEmitter();
    const tracker = mcpStartupTracker(appServer);
    const stop = new AbortController();
    const aborted = tracking(tracker.settled(["openmausbot_connectors"], stop.signal, 60_000));
    stop.abort();
    await flush();
    expect(aborted.result).toBe(false);
    await expect(tracker.settled(["openmausbot_connectors"], stop.signal, 60_000)).resolves.toBe(false);

    const exited = tracking(tracker.settled(["openmausbot_connectors"], live(), 60_000));
    appServer.emit("exit", 1, null);
    await flush();
    expect(exited.result).toBe(false);
    await expect(tracker.settled([], live(), 60_000)).resolves.toBe(false);
  });

  it("ends a wait at the time limit without certifying readiness", async () => {
    vi.useFakeTimers();
    const tracker = mcpStartupTracker(new EventEmitter());
    const timed = tracking(tracker.settled(["openmausbot_connectors"], live(), 30_000));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(timed.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(timed.result).toBe(true);
  });

  it("requires a named receipt from this thread for every enabled mount", async () => {
    vi.useFakeTimers();
    const tracker = mcpStartupTracker(new EventEmitter(), () => "current");
    const names = ["agents", "openmausbot_connectors"];
    tracker.record({ threadId: null, name: "agents", status: "ready" });
    tracker.record({ threadId: "other", name: names[1], status: "ready" });
    tracker.record({ threadId: "current", name: "connectors", status: "ready" });
    const pending = tracker.readiness(names, live());
    vi.advanceTimersByTime(30_000);
    tracker.record({ threadId: "current", name: names[1], status: "ready" });
    await expect(pending).resolves.toEqual({ status: "timeout", name: names[1] });
    await expect(tracker.readiness(names, live())).resolves.toEqual({ status: "ready", names });
  });

  it("accepts startup updates with no threadId field from older Codex releases once the thread is bound", async () => {
    let active: string | null = null;
    const tracker = mcpStartupTracker(new EventEmitter(), () => active);
    expect(tracker.record({ name: "agents", status: "ready" })).toBe(false);
    active = "current";
    expect(tracker.record({ name: "agents", status: "ready" })).toBe(true);
    expect(tracker.record({ name: "broken", status: "failed" })).toBe(true);
    await expect(tracker.readiness(["agents"], live())).resolves.toEqual({ status: "ready", names: ["agents"] });
    await expect(tracker.readiness(["broken"], live())).resolves.toEqual({ status: "failed", name: "broken" });
  });

  it("extends the readiness wait to a waited mount's configured startup_timeout_sec above 30s", async () => {
    vi.useFakeTimers();
    const config = {
      mcp_servers: {
        slow: { startup_timeout_sec: 45 },
        fast: { startup_timeout_sec: 10 },
        unwaited: { startup_timeout_sec: 120 },
        invalid: { startup_timeout_sec: Number.POSITIVE_INFINITY },
      },
    };
    expect(mcpStartupWaitMs(["fast", "invalid"], config)).toBe(MCP_STARTUP_WAIT_MS);
    expect(mcpStartupWaitMs(["slow", "fast"], config)).toBe(45_000);
    expect(mcpStartupWaitMs(["slow"], { mcp_servers: { slow: { startup_timeout_sec: 1e9 } } })).toBe(2_147_483_647);

    const tracker = mcpStartupTracker(new EventEmitter(), () => "current");
    const names = ["slow"];
    let settled: unknown;
    const receipt = tracker.readiness(names, live(), undefined, mcpStartupWaitMs(names, config)).then((value) => {
      settled = value;
      return value;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    tracker.record({ threadId: "current", name: "slow", status: "ready" });
    await expect(receipt).resolves.toEqual({ status: "ready", names });

    const slowTimeout = mcpStartupTracker(new EventEmitter(), () => "current");
    const timedOut = slowTimeout.readiness(names, live(), undefined, mcpStartupWaitMs(names, config));
    await vi.advanceTimersByTimeAsync(45_000);
    await expect(timedOut).resolves.toEqual({ status: "timeout", name: "slow" });
  });

  it.each(["failed", "cancelled"] as const)("returns %s before another mount is ready while settled keeps waiting", async (status) => {
    const tracker = mcpStartupTracker(new EventEmitter());
    const names = ["waiting", "agents"];
    const wait = tracking(tracker.settled(names, live()));
    const receipt = tracker.readiness(names, live());
    tracker.record({ name: "agents", status });
    await expect(receipt).resolves.toEqual({ status, name: "agents" });
    expect(wait.result).toBeUndefined();
    tracker.record({ name: "waiting", status: "ready" });
    await flush();
    expect(wait.result).toBe(true);
  });

  it.each(["failed", "cancelled"] as const)("keeps the %s receipt when a late ready follows in the same batch", async status => {
    const tracker = mcpStartupTracker(new EventEmitter());
    const receipt = tracker.readiness(["agents"], live());
    tracker.record({ name: "agents", status });
    tracker.record({ name: "agents", status: "ready" });
    await expect(receipt).resolves.toEqual({ status, name: "agents" });
  });

  it("waits through an immediate restart without inventing a timeout", async () => {
    const tracker = mcpStartupTracker(new EventEmitter());
    const receipt = tracker.readiness(["agents"], live());
    tracker.record({ name: "agents", status: "ready" });
    tracker.record({ name: "agents", status: "starting" });
    await flush();
    tracker.record({ name: "agents", status: "failed" });
    await expect(receipt).resolves.toEqual({ status: "failed", name: "agents" });
  });

  it("revokes readiness on restart, abort or process exit", async () => {
    const child = new EventEmitter();
    const tracker = mcpStartupTracker(child);
    const stop = new AbortController();
    tracker.record({ name: "agents", status: "ready" });
    await expect(tracker.readiness(["agents"], live())).resolves.toMatchObject({ status: "ready" });
    tracker.record({ name: "agents", status: "starting" });
    const pending = tracker.readiness(["agents"], stop.signal);
    stop.abort();
    await expect(pending).resolves.toEqual({ status: "aborted" });
    tracker.record({ name: "agents", status: "ready" });
    child.emit("exit");
    await expect(tracker.readiness(["agents"], live())).resolves.toEqual({ status: "aborted" });
  });

  it("ignores malformed updates", async () => {
    const tracker = mcpStartupTracker(new EventEmitter());
    const wait = tracking(tracker.settled(["agents"], live(), 60_000));
    tracker.record(null);
    tracker.record({ name: 7, status: "ready" });
    tracker.record({ name: "agents" });
    await flush();
    expect(wait.result).toBeUndefined();
    tracker.record({ name: "agents", status: "ready" });
    await flush();
    expect(wait.result).toBe(true);
  });
});
