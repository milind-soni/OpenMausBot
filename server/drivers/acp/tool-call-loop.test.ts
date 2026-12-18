import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { acpRpcError } from "./rpc-error.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import { DEVIN_STEER } from "./devin.ts";
import { TOOL_CALL_LOOP_CONTINUE, toolCallLoopContinued, toolCallLoopFollowUp, toolCallLoopSteerFailure, toolCallLoopStopped } from "./tool-call-loop.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const LOOP_ERROR = {
  code: -32603,
  message: "Tool-call loop protection stopped this turn. The session is still available; send a more specific instruction to continue.",
  data: { code: "LOOP_DETECTED", errorKind: "loop_detected", loopType: "consecutive_identical_tool_calls" },
};

const instances: ProviderInstance[] = [];
const folders: string[] = [];

const SUPPORT: AcpSupport = {
  driverKind: "toolCallLoopTest",
  displayName: "Qwen",
  models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] },
  defaultCli: FAKE_CLI,
  nativeSource: "fixture.acp",
  loginNote: "Sign in to fixture",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

function promptsOf(dump: string): Array<{ text: string }> {
  return readFileSync(dump, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { text: string });
}

async function createFixture(once: boolean, extraEnv: Record<string, string> = {}) {
  ensureDirs();
  const folder = mkdtempSync(join(tmpdir(), "acp-tool-call-loop-"));
  folders.push(folder);
  const rpcFile = join(folder, "rpc.jsonl");
  const failureFile = join(folder, "failure.json");
  const dump = join(folder, "prompts.json");
  writeFileSync(failureFile, JSON.stringify(LOOP_ERROR));
  const driver = createAcpDriver(SUPPORT);
  const instance = await driver.create({
    instanceId: randomUUID(),
    displayName: "Qwen",
    enabled: true,
    config: driver.defaultConfig(),
    environment: {
      FAKE_ACP_TEXT_REPLY: "the room reply",
      FAKE_ACP_RPC_APPEND_FILE: rpcFile,
      FAKE_ACP_RPC_FAILURE_FILE: failureFile,
      FAKE_ACP_PROMPT_LOG: dump,
      ...(once ? { FAKE_ACP_RPC_FAILURE_ONCE: "1" } : {}),
      ...extraEnv,
    },
  });
  instances.push(instance);
  const calls = () => readFileSync(rpcFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; method: string; sessionId?: string });
  return { folder, instance, recorder: recordEvents(instance.adapter), calls, dump, failureFile };
}

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  for (const folder of folders.splice(0)) await removeTempDir(folder);
});

describe("toolCallLoopStopped", () => {
  it("matches Qwen's LOOP_DETECTED refusal, including the method suffix acpRpcError adds", () => {
    expect(toolCallLoopStopped(acpRpcError(LOOP_ERROR, "session/prompt"))).toBe(true);
    expect(toolCallLoopStopped(new Error("Tool-call loop protection stopped this turn. The session is still available. (session/prompt)"))).toBe(true);
    expect(toolCallLoopStopped(acpRpcError({ code: -32603, message: "Internal error", data: { details: "HTTP 404: model not found" } }, "session/prompt"))).toBe(false);
  });

  it("marks one follow-up and leaves the session cursor in place", () => {
    const turn = { threadId: "room", text: "the whole room window", system: "You are Ada in the room." };
    const next = toolCallLoopFollowUp(turn, "session-1");
    expect(toolCallLoopContinued(turn)).toBe(false);
    expect(toolCallLoopContinued(next)).toBe(true);
    expect(next).toMatchObject({ text: TOOL_CALL_LOOP_CONTINUE, resumeCursor: "session-1", system: "You are Ada in the room.", sessionReset: undefined });
    expect(next.text).not.toContain("room window");
  });
});

describe("a tool-call loop stop", () => {
  it("continues once on the same session and does not show the error banner", async () => {
    const { folder, instance, recorder, calls, dump } = await createFixture(true);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "room-1", text: "the whole room window", system: "You are Ada in the room.", model: "fixture", cwd: folder,
    });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "runtime.error")).toEqual([]);
    const reply = recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text");
    expect(reply).toMatchObject({ text: "the room reply" });
    const prompts = calls().filter((call) => call.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(new Set(prompts.map((call) => call.pid)).size).toBe(1);
    expect(new Set(prompts.map((call) => call.sessionId)).size).toBe(1);
    expect(promptsOf(dump).map((prompt) => prompt.text)).toEqual([
      expect.stringContaining("the whole room window"),
      TOOL_CALL_LOOP_CONTINUE,
    ]);
  }, 30_000);

  it("keeps assistant text streamed before the loop stop", async () => {
    const { folder, instance, recorder } = await createFixture(true, { FAKE_ACP_RPC_FAILURE_AFTER_OUTPUT: "1" });
    {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "room-4", text: "stream then stop", model: "fixture", cwd: folder });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(done).toMatchObject({ ok: true });
      const texts = recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text").map((event) => (event as { text: string }).text);
      expect(texts[0]).toBe("hello from fake acp");
      expect(texts).toContain("the room reply");
    }
  }, 30_000);

  it("does not ask a third time, and the session is still there for the next message", async () => {
    const { folder, instance, recorder, calls, failureFile } = await createFixture(false);
    const { turnId } = await instance.adapter.sendTurn({ threadId: "room-2", text: "again", model: "fixture", cwd: folder });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "rpc_error" });
    expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "runtime.error")).toHaveLength(1);
    const prompts = calls().filter((call) => call.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(calls().filter((call) => call.method === "session/new")).toHaveLength(1);

    writeFileSync(failureFile, "null");
    const next = await instance.adapter.sendTurn({ threadId: "room-2", text: "a later message", model: "fixture", cwd: folder });
    const later = await recorder.until((event) => event.type === "turn.completed" && event.turnId === next.turnId);
    expect(later).toMatchObject({ ok: true });
    expect(calls().filter((call) => call.method === "session/new")).toHaveLength(1);
    expect(calls().filter((call) => call.method === "session/prompt" && call.sessionId === prompts[0]!.sessionId).length).toBeGreaterThan(2);
  }, 30_000);

  it("leaves a different session/prompt failure as one prompt", async () => {
    const { folder, instance, recorder, calls, failureFile } = await createFixture(true);
    writeFileSync(failureFile, JSON.stringify({ code: -32603, message: "Internal error", data: { details: "HTTP 404: model not found" } }));
    const { turnId } = await instance.adapter.sendTurn({ threadId: "room-3", text: "ping", model: "fixture", cwd: folder });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: false });
    expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(1);
  }, 30_000);
});

describe("a tool-call loop stop on a turn with a steered follow-up", () => {
  async function steeredLoopStop(steerFails: boolean) {
    ensureDirs();
    const folder = mkdtempSync(join(tmpdir(), "acp-tool-call-loop-steer-"));
    folders.push(folder);
    const rpcFile = join(folder, "rpc.jsonl");
    const failureFile = join(folder, "failure.json");
    const gate = join(folder, "gate");
    const dump = join(folder, "prompts.json");
    const driver = createAcpDriver({ ...SUPPORT, steer: DEVIN_STEER });
    const instance = await driver.create({
      instanceId: randomUUID(),
      displayName: "Qwen",
      enabled: true,
      config: driver.defaultConfig(),
      environment: {
        FAKE_ACP_MODE: "devin-steer",
        FAKE_ACP_GATE_FILE: gate,
        FAKE_ACP_RPC_APPEND_FILE: rpcFile,
        FAKE_ACP_RPC_FAILURE_FILE: failureFile,
        FAKE_ACP_RPC_FAILURE_ONCE: "1",
        FAKE_ACP_PROMPT_LOG: dump,
        ...(steerFails ? { FAKE_ACP_STEER_FAIL: "rpc" } : {}),
      },
    });
    instances.push(instance);
    const calls = () => existsSync(rpcFile)
      ? readFileSync(rpcFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; method: string; sessionId?: string })
      : [];
    const recorder = recordEvents(instance.adapter);
    const threadId = "room-steer";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "the whole room window", model: "fixture", cwd: folder });
    await vi.waitFor(() => {
      expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(1);
    }, { interval: 10, timeout: 10_000 });
    expect(await instance.adapter.steer!(threadId, "also check the totals")).toBe("steered");
    await vi.waitFor(() => {
      expect(calls().some((call) => call.method === "session/prompt.steer")).toBe(true);
    }, { interval: 10, timeout: 10_000 });
    writeFileSync(failureFile, JSON.stringify(LOOP_ERROR));
    writeFileSync(gate, "finish");
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    return { done, recorder, turnId, calls, dump };
  }

  it("does not end as a success when the steered follow-up was rejected", async () => {
    const { done, recorder, turnId, calls } = await steeredLoopStop(true);
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "runtime.error")).toHaveLength(1);
    expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(2);
  }, 30_000);

  it("still continues once when the steered follow-up was taken", async () => {
    const { done, recorder, turnId, dump } = await steeredLoopStop(false);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "runtime.error")).toEqual([]);
    expect(promptsOf(dump).map((prompt) => prompt.text).at(-1)).toBe(TOOL_CALL_LOOP_CONTINUE);
  }, 30_000);
});

describe("toolCallLoopSteerFailure", () => {
  const loop = () => acpRpcError(LOOP_ERROR, "session/prompt");
  const other = () => acpRpcError({ code: -32603, message: "steer prompt failed" }, "session/prompt");

  it("hands back an unrelated steer failure even when a loop stop was recorded first", async () => {
    const unrelated = other();
    expect(await toolCallLoopSteerFailure({ promptAnswered: () => null, failure: loop(), failures: [loop(), unrelated] })).toBe(unrelated);
    expect(await toolCallLoopSteerFailure({ promptAnswered: () => null, failure: unrelated, failures: [unrelated, loop()] })).toBe(unrelated);
  });

  it("continues when every recorded steer failure is the loop stop", async () => {
    expect(await toolCallLoopSteerFailure({ promptAnswered: () => null, failure: loop(), failures: [loop(), loop()] })).toBeUndefined();
    expect(await toolCallLoopSteerFailure({ promptAnswered: () => null })).toBeUndefined();
  });
});

describe("toolCallLoopSteerFailure with an open approval", () => {
  it("does not wait for a steer that is stuck behind an approval that is already open", async () => {
    const stuck = { promptAnswered: () => new Promise<void>(() => {}) };
    const started = Date.now();
    expect(await toolCallLoopSteerFailure(stuck, () => true)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("stops waiting when an approval opens during the wait", async () => {
    let open = false;
    setTimeout(() => { open = true; }, 100);
    const stuck = { promptAnswered: () => new Promise<void>(() => {}) };
    const started = Date.now();
    expect(await toolCallLoopSteerFailure(stuck, () => open)).toBeUndefined();
    expect(open).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("still waits for the steer and hands back its failure when no approval opens", async () => {
    const unrelated = acpRpcError({ code: -32603, message: "steer prompt failed" }, "session/prompt");
    const steering = { failure: unrelated, promptAnswered: () => new Promise<void>((resolve) => setTimeout(resolve, 50)) };
    expect(await toolCallLoopSteerFailure(steering, () => false)).toBe(unrelated);
  });
});

