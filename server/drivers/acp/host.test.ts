import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AcpHost, type AcpInbound } from "./host.ts";
import { createAcpDriver } from "./core.ts";
import * as procs from "../../procs.ts";
import { recordEvents } from "../../testing/events.ts";

function fakeChild() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, pid: undefined });
  const written: any[] = [];
  child.stdin.on("data", (chunk: Buffer) => { for (const line of chunk.toString().split("\n").filter(Boolean)) written.push(JSON.parse(line)); });
  const say = (msg: unknown) => child.stdout.write(JSON.stringify(msg) + "\n");
  return { child: child as unknown as ChildProcessWithoutNullStreams, written, say };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function hostWith(key: string | null) {
  const { child, written, say } = fakeChild();
  const refused: any[] = [];
  const host = new AcpHost(child, key, { source: "test.acp", logMessage: (msg) => msg, unrouted: (msg) => refused.push(msg) });
  const heard = new Map<string, any[]>();
  const link = (threadId: string, sessionId: string | null) => {
    const linked = host.link(threadId, `/work/${threadId}`);
    linked.sessionId = sessionId;
    const inbox: any[] = [];
    heard.set(threadId, inbox);
    linked.inbound = { request: (msg) => inbox.push(msg), notification: (msg) => inbox.push(msg), exit: () => {}, error: () => {}, busy: () => false } satisfies AcpInbound;
    return linked;
  };
  return { host, written, say, refused, heard, link };
}

it("confirms prompt submission only after ACP setup and a live policy check succeed", async () => {
  const driver = createAcpDriver({
    driverKind: "submission-test", displayName: "Submission test", defaultCli: process.execPath,
    nativeSource: "test.acp", models: { default: "fake", options: [{ id: "fake", label: "Fake" }] },
    loginNote: "Sign in", spawnArgs: () => [], pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true,
  });
  const peers: ReturnType<typeof fakeChild>[] = [];
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => {
    const peer = fakeChild();
    peers.push(peer);
    peer.child.stdin.on("data", (chunk: Buffer) => {
      const { id, method } = JSON.parse(chunk.toString());
      if (method === "initialize") peer.say({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
      else if (method === "session/new") {
        peer.say(peers.length === 1
          ? { jsonrpc: "2.0", id, error: { code: -32603, message: "Permission denied" } }
          : { jsonrpc: "2.0", id, result: { sessionId: "ready" } });
      }
    });
    return peer.child;
  });
  try {
    const { adapter } = await driver.create({ instanceId: "submission", displayName: undefined, environment: {}, enabled: true, config: driver.defaultConfig() });
    const events = recordEvents(adapter);
    const submitted = vi.fn();
    const failed = await adapter.sendTurn({ threadId: "unsent", text: "go", onPromptSubmitted: submitted });
    expect(await events.until((event) => event.type === "runtime.error" && event.turnId === failed.turnId)).toMatchObject({ unsent: true });
    expect(submitted).not.toHaveBeenCalled();
    expect(peers[0]?.written.map((call) => call.method)).toEqual(["initialize", "session/new"]);

    let enabled = true;
    const off = adapter.onEvent((event) => {
      if (event.type === "session.started" && event.threadId === "disabled") enabled = false;
    });
    const start = (threadId: string) => adapter.sendTurn({ threadId, text: "go", onPromptSubmitted: submitted,
      promptRefusal: () => enabled ? undefined : "Retry disabled" });
    const refused = await start("disabled");
    expect(await events.until((event) => event.type === "runtime.error" && event.turnId === refused.turnId)).toMatchObject({ message: expect.stringContaining("Retry disabled"), unsent: true });
    expect(peers.at(-1)?.written.some((call) => call.method === "session/prompt")).toBe(false);
    expect(submitted).not.toHaveBeenCalled();
    off();
    enabled = true;
    const sent = await start("sent");
    await vi.waitFor(() => expect(submitted).toHaveBeenCalledTimes(1));
    const session = peers.at(-1)!;
    const prompt = session.written.find((call) => call.method === "session/prompt");
    expect(prompt).toBeDefined();
    session.say({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: "ready", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
    } });
    session.say({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } });
    expect(await events.until((event) => event.type === "turn.completed" && event.turnId === sent.turnId)).toMatchObject({ ok: true });
  } finally {
    for (const { child } of peers) child.emit("close", 0, null);
    spawn.mockRestore();
  }
});

describe("an ACP process's exit", () => {
  it("hands each listening thread the code and signal, with the last stderr lines kept masked", async () => {
    const { child } = fakeChild();
    const host = new AcpHost(child, null, { source: "test.acp", logMessage: (msg) => msg, unrouted: () => {} });
    const exits: Array<[number | null, NodeJS.Signals | null, string]> = [];
    const linked = host.link("a", "/work/a");
    linked.inbound = { request: () => {}, notification: () => {}, error: () => {}, busy: () => false, exit: (code, signal) => exits.push([code, signal, host.stderrTail.text]) };
    const stderr = child.stderr as unknown as PassThrough;
    stderr.write("starting\nOpen https://accounts.google.com/o/oauth2/v2/auth?state=private-state\n");
    stderr.write("fatal: out of cheese");
    await flush();
    child.emit("close", null, "SIGABRT");
    expect(exits).toEqual([[null, "SIGABRT", expect.stringMatching(/^starting \| Open https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?«redacted \d+ chars» \| fatal: out of cheese$/u)]]);
    expect(exits[0]![2]).not.toContain("private-state");
  });
});

describe("one ACP process for several threads", () => {
  it("gives each thread only its own session's traffic, and refuses a request for a session no thread holds", async () => {
    const h = hostWith("shared");
    const a = h.link("a", "s-a");
    h.link("b", "s-b");
    h.say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-b", update: { sessionUpdate: "agent_message_chunk" } } });
    h.say({ jsonrpc: "2.0", id: 7, method: "session/request_permission", params: { sessionId: "s-a" } });
    await flush();
    expect(h.heard.get("a")!.map((msg) => msg.id ?? msg.params.sessionId)).toEqual([7]);
    expect(h.heard.get("b")!.map((msg) => msg.params.sessionId)).toEqual(["s-b"]);
    a.close();
    h.say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-a", update: { sessionUpdate: "agent_message_chunk" } } });
    h.say({ jsonrpc: "2.0", id: 8, method: "session/request_permission", params: { sessionId: "s-a" } });
    await flush();
    expect(h.heard.get("b")!).toHaveLength(1);
    expect(h.refused.map((msg) => msg.id)).toEqual([8]);
  });

  it("answers each request to the thread that asked, and fails only that thread's requests when it leaves", async () => {
    const h = hostWith("shared");
    const a = h.link("a", "s-a");
    const b = h.link("b", "s-b");
    const fromA = a.request("session/prompt", { sessionId: "s-a" });
    const fromB = b.request("session/prompt", { sessionId: "s-b" });
    await flush();
    const ids = h.written.map((msg) => msg.id);
    h.say({ jsonrpc: "2.0", id: ids[1], result: { stopReason: "end_turn" } });
    await expect(fromB).resolves.toEqual({ stopReason: "end_turn" });
    a.close();
    await expect(fromA).rejects.toThrow("session closed");
  });

  it("keeps a single thread's process routing everything to it, as before sharing", async () => {
    const h = hostWith(null);
    h.link("only", "s-1");
    h.say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agent-renamed", update: {} } });
    h.say({ jsonrpc: "2.0", method: "session/update", params: { update: {} } });
    await flush();
    expect(h.heard.get("only")).toHaveLength(2);
  });
});

describe("a prompt's silence timer across a sleep", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("does not count the time the computer slept as the agent's silence", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = hostWith(null);
    const link = h.link("a", "s-a");
    let failure: Error | null = null;
    void link.request("session/prompt", { sessionId: "s-a" }, undefined, undefined, 5 * 60_000).catch((error: Error) => { failure = error; });
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    // Asleep for half an hour: the wall clock moves on, the timer does not fire until the computer wakes.
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failure).toBeNull();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(failure).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000 + 1);
    expect(failure).toMatchObject({ acpPromptStall: true });
  });
});
