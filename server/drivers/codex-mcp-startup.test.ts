import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { enabledMcpMounts, LATE_RETRY_MS, MCP_STARTUP_WAIT_MS, mcpStartupTracker, mcpStartupWaitMs, missingMcpTools, missingToolLines, supportsMcpStartup } from "./codex-mcp-startup.ts";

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

  it("stops waiting at the time limit, and does not wait for that server again until it restarts", async () => {
    vi.useFakeTimers();
    const tracker = mcpStartupTracker(new EventEmitter());
    const timed = tracking(tracker.settled(["openmausbot_connectors"], live(), 30_000));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(timed.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(timed.result).toBe(true);
    await expect(tracker.settled(["openmausbot_connectors"], live(), 30_000)).resolves.toBe(true);
    tracker.record({ name: "openmausbot_connectors", status: "starting" });
    const again = tracking(tracker.settled(["openmausbot_connectors"], live(), 30_000));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(again.result).toBeUndefined();
  });

  it("counts a report only from this thread and for the mount's whole name", async () => {
    const tracker = mcpStartupTracker(new EventEmitter(), () => "current");
    const names = ["agents", "openmausbot_connectors"];
    const wait = tracking(tracker.settled(names, live()));
    tracker.record({ threadId: null, name: "agents", status: "ready" });
    tracker.record({ threadId: "other", name: names[1], status: "ready" });
    tracker.record({ threadId: "current", name: "connectors", status: "ready" });
    await flush();
    expect(wait.result).toBeUndefined();
    tracker.record({ threadId: "current", name: names[1], status: "ready" });
    await flush();
    expect(wait.result).toBe(true);
  });

  it("keeps a report that comes before the thread is bound, in order and only for that thread", async () => {
    let active: string | null = null;
    const tracker = mcpStartupTracker(new EventEmitter(), () => active);
    for (const [threadId, name, status] of [["current", "broken", "starting"], ["current", "broken", "failed"], ["current", "agents", "starting"],
      [null, "unused", "starting"], ["current", "agents", "ready"], ["other", "web", "ready"], ["current", "again", "starting"], [null, "unused", "failed"],
      [null, "late", "ready"]]) tracker.record({ threadId, name, status });
    active = "current";
    tracker.record({ threadId: "current", name: "again", status: "ready" });
    await expect(tracker.settled(["broken", "agents", "again"], live(), 1_000)).resolves.toBe(true);
    expect(tracker.missing(["broken", "agents", "again", "web", "late"])).toEqual({ all: ["broken", "web", "late"], late: [] });
  });

  it("accepts startup updates with no threadId field from older Codex releases once the thread is bound", async () => {
    let active: string | null = null;
    const tracker = mcpStartupTracker(new EventEmitter(), () => active);
    expect(tracker.record({ name: "agents", status: "ready" })).toBe(false);
    active = "current";
    expect(tracker.record({ name: "agents", status: "ready" })).toBe(true);
    expect(tracker.record({ name: "broken", status: "failed" })).toBe(true);
    await expect(tracker.settled(["agents", "broken"], live())).resolves.toBe(true);
    expect(tracker.failed()).toEqual(["broken"]);
  });

  it("extends the wait to a waited mount's configured startup_timeout_sec above 30s", () => {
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
  });

  it.each(["failed", "cancelled"] as const)("keeps waiting for the other servers after one %s, and says a new process should try again", async (status) => {
    const tracker = mcpStartupTracker(new EventEmitter());
    const wait = tracking(tracker.settled(["waiting", "agents"], live()));
    expect(tracker.outdated()).toBe(false);
    tracker.record({ name: "agents", status });
    await flush();
    expect(wait.result).toBeUndefined();
    tracker.record({ name: "waiting", status: "ready" });
    await flush();
    expect(wait.result).toBe(true);
    expect(tracker.outdated()).toBe(true);
  });

  it("waits through an immediate restart", async () => {
    const tracker = mcpStartupTracker(new EventEmitter());
    const wait = tracking(tracker.settled(["agents"], live()));
    tracker.record({ name: "agents", status: "ready" });
    tracker.record({ name: "agents", status: "starting" });
    await flush();
    expect(wait.result).toBeUndefined();
    tracker.record({ name: "agents", status: "failed" });
    await flush();
    expect(wait.result).toBe(true);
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

describe("tools that did not connect", () => {
  const names = ["agents", "web"];

  it("asks for a new process only over a server that was waited for", async () => {
    const tracker = mcpStartupTracker(new EventEmitter());
    tracker.record({ name: "unused", status: "failed" });
    tracker.record({ name: "agents", status: "ready" });
    await tracker.settled(["agents"], live());
    expect(tracker.outdated()).toBe(false);
    tracker.record({ name: "agents", status: "cancelled" });
    expect(tracker.outdated()).toBe(true);
  });

  it("names a missing server once per outage", async () => {
    const tools = missingMcpTools();
    const wait = (web: string) => {
      const tracker = mcpStartupTracker(new EventEmitter());
      tracker.record({ name: "agents", status: "ready" });
      tracker.record({ name: "web", status: web });
      return tools.wait("t", "session", tracker, names, live(), 30_000).then((missing) => missing?.news);
    };
    expect(await wait("failed")).toEqual(["web"]);
    expect(await wait("failed")).toEqual([]);
    expect(await wait("ready")).toEqual([]);
    expect(await wait("failed")).toEqual(["web"]);
    expect(await wait("cancelled")).toEqual([]);
  });

  it.each(["our limit", "Codex's own"])("waits the whole time once for a server that never answers (%s), and again once it was back", async (limit) => {
    vi.useFakeTimers();
    const tools = missingMcpTools();
    const begin = () => {
      const tracker = mcpStartupTracker(new EventEmitter());
      const state: { missing?: string[]; tracker: typeof tracker } = { tracker };
      for (const name of names) tracker.record({ name, status: "starting" });
      tracker.record({ name: "agents", status: "ready" });
      void tools.wait("t", "session", tracker, names, live(), 30_000).then((missing) => { state.missing = missing?.news; });
      return state;
    };
    const first = begin();
    await vi.advanceTimersByTimeAsync(29_900);
    expect(first.missing).toBeUndefined();
    if (limit === "Codex's own") first.tracker.record({ name: "web", status: "failed" });
    await vi.advanceTimersByTimeAsync(100);
    expect(first.missing).toEqual(["web"]);
    expect(first.tracker.failed()).toEqual(limit === "Codex's own" ? ["web"] : []);
    expect(first.tracker.outdated()).toBe(false);
    await vi.advanceTimersByTimeAsync(LATE_RETRY_MS);
    expect(first.tracker.outdated()).toBe(true);

    const second = begin();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second.missing).toEqual([]);
    second.tracker.record({ name: "web", status: "ready" });
    expect((await tools.wait("t", "session", second.tracker, names, live(), 30_000))?.news).toEqual([]);

    const third = begin();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(third.missing).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(third.missing).toEqual(["web"]);
  });

  it("gives the other servers their whole time beside one that never answered", async () => {
    vi.useFakeTimers();
    const tools = missingMcpTools();
    const first = tools.wait("t", "session", mcpStartupTracker(new EventEmitter()), ["web"], live(), 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await first)?.news).toEqual(["web"]);
    const tracker = mcpStartupTracker(new EventEmitter());
    let missing: string[] | undefined;
    void tools.wait("t", "session", tracker, names, live(), 30_000).then((value) => { missing = value?.news; });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(missing).toBeUndefined();
    tracker.record({ name: "agents", status: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    expect(missing).toEqual([]);
  });

  it("starts no turn after a stop or the process's exit", async () => {
    const tools = missingMcpTools();
    const appServer = new EventEmitter(), stop = new AbortController();
    const stopped = tools.wait("t", "session", mcpStartupTracker(new EventEmitter()), names, stop.signal, 30_000);
    const exited = tools.wait("t", "session", mcpStartupTracker(appServer), names, live(), 30_000);
    stop.abort();
    appServer.emit("exit");
    expect([await stopped, await exited]).toEqual([null, null]);
  });

  it("tells the model until a turn that says so was accepted, and again in a new session", async () => {
    const tools = missingMcpTools();
    const wait = async (session: string, web = "failed") => {
      const tracker = mcpStartupTracker(new EventEmitter());
      tracker.record({ name: "agents", status: "ready" });
      tracker.record({ name: "web", status: web });
      return (await tools.wait("t", session, tracker, names, live(), 30_000))!;
    };
    expect(await wait("one")).toMatchObject({ news: ["web"], untold: ["web"] });
    const accepted = await wait("one");
    expect(accepted).toMatchObject({ news: [], untold: ["web"] });
    accepted.told();
    expect(await wait("one")).toMatchObject({ news: [], untold: [] });
    expect(await wait("two")).toMatchObject({ news: [], untold: ["web"] });
    (await wait("one", "ready")).told();
    expect(await wait("one")).toMatchObject({ news: ["web"], untold: ["web"] });
  });

  it("says it with the names people know", () => {
    const named = new Map([["wiki_openmausbot", "wiki"]]), missing = ["wiki_openmausbot", "openmausbot_connectors", "agents"];
    const both = missingToolLines({ news: missing, untold: missing }, named);
    expect(both.person).toContain(": wiki, connected apps, team tools.");
    expect(both.model).toContain(": wiki, connected apps, team tools.");
    expect(missingToolLines({ news: [], untold: ["agents"] }, named)).toEqual({ person: null, model: expect.stringContaining("team tools") });
    expect(missingToolLines({ news: [], untold: [] }, named)).toEqual({ person: null, model: null });
  });
});
