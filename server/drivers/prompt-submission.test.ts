import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";

import * as procs from "../procs.ts";
import { useClaudeTurns } from "../testing/claude-driver-turns.ts";
import { useCodexTurns } from "../testing/codex-driver-turns.ts";

function providerPipe<T>(receive: (frame: T) => void) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null,
  });
  let pending = "";
  child.stdin.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) if (line) queueMicrotask(() => receive(JSON.parse(line) as T));
  });
  return {
    child: child as unknown as ChildProcessWithoutNullStreams,
    reply: (frame: unknown) => { child.stdout.write(`${JSON.stringify(frame)}\n`); },
    close: () => {
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    },
  };
}

const claude = useClaudeTurns();
const codex = useCodexTurns();

it("confirms Claude prompt submission only after initialization and the live policy check", async () => {
  type Frame = { type: string; request_id?: string; request?: { subtype: string } };
  let init: Frame | undefined;
  const prompts: Frame[] = [];
  const peer = providerPipe<Frame>((frame) => {
    if (frame.request?.subtype === "initialize") init = frame;
    if (frame.type === "user") prompts.push(frame);
  });
  const spawnCli = procs.spawnCli;
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => args[1].includes("--input-format") ? peer.child : spawnCli(...args));
  try {
    await claude.create();
    let enabled = true;
    const submitted = vi.fn();
    const input = { text: "Check the feed", onPromptSubmitted: submitted, promptRefusal: () => enabled ? undefined : "Retry disabled" };
    const { adapter } = claude.instance;
    expect(adapter.capabilities.deferredPromptSubmission).toBe(true);
    const refused = await adapter.sendTurn({ ...input, threadId: "claude-policy" });
    await vi.waitFor(() => expect(init).toBeDefined());
    expect(submitted).not.toHaveBeenCalled();
    enabled = false;
    peer.reply({ type: "control_response", response: { subtype: "success", request_id: init!.request_id, response: { commands: [], agents: [], models: [] } } });
    await expect(claude.recorder.until((e) => e.type === "turn.completed" && e.turnId === refused.turnId)).resolves.toMatchObject({ ok: false });
    expect(claude.recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: "Retry disabled", unsent: true }));
    expect(submitted).not.toHaveBeenCalled();
    expect(prompts).toEqual([]);
    enabled = true;
    await adapter.sendTurn({ ...input, threadId: "claude-policy" });
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(submitted).toHaveBeenCalledTimes(1);
  } finally {
    peer.close();
    spawn.mockRestore();
  }
});

it("confirms Codex prompt submission only when it writes turn/start", async () => {
  type Frame = { id?: number; method?: string };
  let allowSetup = false;
  const calls: string[] = [];
  const peers: Array<ReturnType<typeof providerPipe<Frame>>> = [];
  const spawnCli = procs.spawnCli;
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
    if (!args[1].includes("app-server")) return spawnCli(...args);
    const peer = providerPipe<Frame>(({ id, method }) => {
      if (!method || id === undefined) return;
      calls.push(method);
      const result = method === "config/read" ? { config: {} }
        : method === "thread/start" ? { thread: { id: "native" }, sandbox: { type: "workspaceWrite" } }
        : method === "turn/start" ? { turn: { id: "native-turn" } } : {};
      peer.reply(method === "config/read" && !allowSetup
        ? { jsonrpc: "2.0", id, error: { code: -32000, message: "invalid configuration" } }
        : { jsonrpc: "2.0", id, result });
    });
    peers.push(peer);
    return peer.child;
  });
  try {
    await codex.create();
    const { adapter } = codex.instance;
    const submitted = vi.fn();
    expect(adapter.capabilities.deferredPromptSubmission).toBe(true);
    const failed = await adapter.sendTurn({ threadId: "codex-failed", text: "Check the feed", onPromptSubmitted: submitted });
    await expect(codex.recorder.until((e) => e.type === "turn.completed" && e.turnId === failed.turnId)).resolves.toMatchObject({ ok: false });
    expect(calls).toContain("config/read");
    expect(calls).not.toContain("turn/start");
    expect(submitted).not.toHaveBeenCalled();
    allowSetup = true;
    await adapter.sendTurn({ threadId: "codex-sent", text: "Check the feed", onPromptSubmitted: submitted });
    await vi.waitFor(() => expect(calls).toContain("turn/start"));
    expect(submitted).toHaveBeenCalledTimes(1);
  } finally {
    for (const peer of peers) peer.close();
    spawn.mockRestore();
  }
});
