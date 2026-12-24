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
import { createAcpDriver, type AcpSupport } from "./core.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const instances: ProviderInstance[] = [];
const folders: string[] = [];

const SUPPORT: AcpSupport = {
  driverKind: "transient404RetryTest",
  displayName: "Transient 404 fixture",
  models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] },
  defaultCli: FAKE_CLI,
  nativeSource: "fixture.acp",
  loginNote: "Sign in to fixture",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};

async function createFixture(options: {
  details: string;
  once?: boolean;
  afterOutput?: boolean;
  steer?: AcpSupport["steer"];
  writeFailureOnStart?: boolean;
  env?: Record<string, string> | ((folder: string) => Record<string, string>);
}) {
  ensureDirs();
  const folder = mkdtempSync(join(tmpdir(), "acp-transient-404-"));
  folders.push(folder);
  const rpcFile = join(folder, "rpc.jsonl");
  const failureFile = join(folder, "failure.json");
  const writeFailure = () => writeFileSync(failureFile, JSON.stringify({ code: -32603, message: "Internal error", data: { details: options.details } }));
  if (options.writeFailureOnStart !== false) writeFailure();
  const extraEnv = typeof options.env === "function" ? options.env(folder) : options.env;
  let starts = 0;
  const driver = createAcpDriver({
    ...SUPPORT,
    ...(options.steer ? { steer: options.steer } : {}),
    processStarted: () => { starts++; },
  });
  const instance = await driver.create({
    instanceId: randomUUID(),
    displayName: "Transient 404 fixture",
    enabled: true,
    config: driver.defaultConfig(),
    environment: {
      FAKE_ACP_TEXT_REPLY: "recovered reply",
      FAKE_ACP_RPC_APPEND_FILE: rpcFile,
      FAKE_ACP_RPC_FAILURE_FILE: failureFile,
      ...(options.once ? { FAKE_ACP_RPC_FAILURE_ONCE: "1" } : {}),
      ...(options.afterOutput ? { FAKE_ACP_RPC_FAILURE_AFTER_OUTPUT: "1" } : {}),
      ...extraEnv,
    },
  });
  instances.push(instance);
  const recorder = recordEvents(instance.adapter);
  const calls = () => existsSync(rpcFile)
    ? readFileSync(rpcFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; method: string })
    : [];
  return { folder, instance, recorder, calls, starts: () => starts, writeFailure };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of instances.splice(0)) await instance.dispose();
  for (const folder of folders.splice(0)) await removeTempDir(folder);
});

describe("ACP transient 404 NOT_FOUND retry", () => {
  it("retries once on a fresh ACP process when transient 404 occurs before any output", async () => {
    const { folder, instance, recorder, calls } = await createFixture({
      details: "NOT_FOUND (code 404): Requested entity was not found.",
      once: true,
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-404-ok", text: "ping", model: "fixture", cwd: folder });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "runtime.error")).toEqual([]);
    const prompts = calls().filter((call) => call.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.pid).not.toBe(prompts[0]!.pid);
  }, 30_000);

  it("never replays after assistant output or tool calls already emitted", async () => {
    const { folder, instance, recorder, calls } = await createFixture({
      details: "NOT_FOUND (code 404): Requested entity was not found.",
      once: true,
      afterOutput: true,
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-404-after-output", text: "ping", model: "fixture", cwd: folder });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events.some((event) => event.turnId === turnId && event.type === "runtime.error")).toBe(true);
    expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(1);
  }, 30_000);

  it("never retries a permanent 404 error", async () => {
    const { folder, instance, recorder, calls } = await createFixture({
      details: "HTTP 404: model not found",
      once: true,
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-404-permanent", text: "ping", model: "fixture", cwd: folder });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events.some((event) => event.turnId === turnId && event.type === "runtime.error")).toBe(true);
    expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(1);
  }, 30_000);

  it("caps transient 404 retries at one attempt when the failure persists", async () => {
    const { folder, instance, recorder, calls } = await createFixture({
      details: "NOT_FOUND (code 404): Requested entity was not found.",
      once: false,
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-404-capped", text: "ping", model: "fixture", cwd: folder });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events.some((event) => event.turnId === turnId && event.type === "runtime.error")).toBe(true);
    const prompts = calls().filter((call) => call.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.pid).not.toBe(prompts[0]!.pid);
  }, 30_000);

  it("cancels the backoff timer on interruptTurn and never sends a second prompt", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const backoffTimers = () =>
      setTimeoutSpy.mock.calls.flatMap((args, idx) => {
        const delay = args[1];
        const result = setTimeoutSpy.mock.results[idx];
        return typeof delay === "number" && delay >= 750 && delay <= 1250 && result?.type === "return"
          ? [{ delay, handle: result.value }]
          : [];
      });
    try {
      const { folder, instance, recorder, calls, starts } = await createFixture({
        details: "NOT_FOUND (code 404): Requested entity was not found.",
        once: true,
      });
      const threadId = "t-404-cancel-backoff";
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "ping", model: "fixture", cwd: folder });
      await vi.waitFor(() => {
        expect(backoffTimers()).toHaveLength(1);
        expect(instance.adapter.hasSession?.(threadId)).toBe(true);
        expect(instance.adapter.enginePid?.(threadId)).toBeUndefined();
      }, { interval: 10, timeout: 10_000 });

      const [{ delay, handle }] = backoffTimers();
      expect(clearTimeoutSpy).not.toHaveBeenCalledWith(handle);
      expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(1);

      await instance.adapter.interruptTurn(threadId, turnId);

      expect(clearTimeoutSpy).toHaveBeenCalledWith(handle);
      expect(instance.adapter.hasSession?.(threadId)).toBe(false);
      expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "turn.completed"))
        .toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
      expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "runtime.error")).toEqual([]);

      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      await new Promise((resolve) => setTimeout(resolve, delay + 150));

      expect(starts()).toBe(1);
      expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(1);
      expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "turn.completed")).toHaveLength(1);
      expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "runtime.error")).toEqual([]);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  }, 30_000);

  it("never replays the original prompt when a mid-turn steer fails with transient 404 after an empty original prompt", async () => {
    const { folder, instance, recorder, calls, starts, writeFailure } = await createFixture({
      details: "NOT_FOUND (code 404): Requested entity was not found.",
      once: true,
      writeFailureOnStart: false,
      steer: { kind: "prompt", supported: () => true },
      env: (dir) => ({
        FAKE_ACP_MODE: "agy-steer",
        FAKE_ACP_GATE_FILE: join(dir, "steer-gate"),
        FAKE_ACP_STEER_QUIET: "1",
      }),
    });
    const gateFile = join(folder, "steer-gate");
    const threadId = "t-404-steer-failure";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "original", model: "fixture", cwd: folder });
    await vi.waitFor(() => {
      expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(1);
    }, { interval: 10, timeout: 10_000 });

    writeFailure();
    expect(await instance.adapter.steer!(threadId, "newer instruction")).toBe("steered");
    await vi.waitFor(() => {
      expect(calls().some((call) => call.method === "session/prompt.error")).toBe(true);
    }, { interval: 10, timeout: 10_000 });

    writeFileSync(gateFile, "1");
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events.some((event) => event.turnId === turnId && event.type === "runtime.error")).toBe(true);
    expect(starts()).toBe(1);
    expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(2);
  }, 30_000);

  it("clears a discarded resumeCursor when retrying a sessionReset turn", async () => {
    const { folder, instance, recorder, calls } = await createFixture({
      details: "NOT_FOUND (code 404): Requested entity was not found.",
      once: true,
    });
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-404-session-reset",
      text: "fresh start",
      model: "fixture",
      cwd: folder,
      sessionReset: true,
      resumeCursor: "discarded-session",
    });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true });
    expect(calls().filter((call) => call.method === "session/load")).toEqual([]);
    const newSessions = calls().filter((call) => call.method === "session/new");
    expect(newSessions).toHaveLength(2);
    expect(newSessions[1]!.pid).not.toBe(newSessions[0]!.pid);
    expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(2);
  }, 30_000);

  it("preserves resumeCursor on retry for an ordinary resumed turn", async () => {
    const { folder, instance, recorder, calls } = await createFixture({
      details: "NOT_FOUND (code 404): Requested entity was not found.",
      once: true,
    });
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-404-resumed",
      text: "continue",
      model: "fixture",
      cwd: folder,
      resumeCursor: "live-session",
    });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true });
    const loads = calls().filter((call) => call.method === "session/load");
    expect(loads).toHaveLength(2);
    expect(loads[1]!.pid).not.toBe(loads[0]!.pid);
    expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(2);
  }, 30_000);
});
