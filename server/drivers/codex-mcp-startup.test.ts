import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { enabledMcpMounts, mcpStartupTracker, supportsMcpStartup } from "./codex-mcp-startup.ts";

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
    expect(tracker.ready("first")).toBe(true);
    expect(tracker.ready("second")).toBe(false);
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
    expect(tracker.ready("agents")).toBe(false);
    expect(tracker.ready("data")).toBe(false);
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

  it("stops waiting at the time limit and lets the turn start", async () => {
    vi.useFakeTimers();
    const tracker = mcpStartupTracker(new EventEmitter());
    const timed = tracking(tracker.settled(["openmausbot_connectors"], live(), 30_000));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(timed.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(timed.result).toBe(true);
    expect(tracker.ready("openmausbot_connectors")).toBe(false);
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
