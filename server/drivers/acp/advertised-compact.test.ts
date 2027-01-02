// An ACP agent that only advertises `/compact` can still be asked to compact, without turning off automatic folding.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const FAKE_ENV = ["FAKE_ACP_COMPACT", "FAKE_ACP_COMPACT_GATE", "FAKE_ACP_IGNORE_CANCEL", "FAKE_ACP_RPC_APPEND_FILE", "OMB_ACP_COMPACT_TIMEOUT_MS", "OMB_ACP_COMPACT_CANCEL_MS"];

const SUPPORT: AcpSupport = {
  driverKind: "advertisedCompactTest",
  displayName: "Advertised Compact Test",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
  defaultCli: FAKE_CLI,
  nativeSource: "advertised-compact.acp",
  loginNote: "never reached",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};

describe("ACP advertised compact", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-advertised-compact-"));
  });

  afterEach(async () => {
    for (const name of FAKE_ENV) delete process.env[name];
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  const create = async (support: Partial<AcpSupport> = {}) => {
    const driver = createAcpDriver({ ...SUPPORT, ...support });
    instance = await driver.create({
      instanceId: "advertised-compact",
      displayName: "Advertised Compact Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
  };

  const startedSession = (turnId: string) => {
    const started = recorder.events.find((event) => event.turnId === turnId && event.type === "session.started");
    return started && "sessionId" in started && typeof started.sessionId === "string" ? started.sessionId : "";
  };

  const rpcLines = (rpc: string) => readFileSync(rpc, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid?: number; method: string; sessionId?: string; id?: unknown });

  it("keeps nativeCompaction off when the agent only advertises compact, and Compact now can still ask", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    const rpc = join(scratch, "rpc.jsonl");
    process.env.FAKE_ACP_RPC_APPEND_FILE = rpc;
    await create();
    expect(instance.adapter.capabilities.nativeCompaction).toBeUndefined();
    expect(instance.adapter.capabilities.manualCompaction).toBe(false);

    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-manual", text: "keep this", cwd: scratch, approvalMode: "full" });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    const session = startedSession(turnId);
    expect(session).toBeTruthy();
    expect(instance.adapter.capabilities.nativeCompaction).toBeUndefined();
    expect(instance.adapter.capabilities.manualCompaction).toBe(true);

    const before = rpcLines(rpc).length;
    await expect(instance.adapter.compactSession!("t-manual", { session })).resolves.toMatchObject({ ok: true });
    expect(rpcLines(rpc).slice(before)).toContainEqual(expect.objectContaining({ method: "session/prompt", sessionId: session }));
  });

  it("retires a compact that ignores Stop without waiting for the compact timeout", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    process.env.FAKE_ACP_IGNORE_CANCEL = "1";
    process.env.OMB_ACP_COMPACT_TIMEOUT_MS = "2000";
    process.env.OMB_ACP_COMPACT_CANCEL_MS = "80";
    const gate = join(scratch, "compact.gate");
    process.env.FAKE_ACP_COMPACT_GATE = gate;
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-stop", text: "keep this", cwd: scratch, approvalMode: "full" });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    const session = startedSession(turnId);
    const abort = new AbortController();
    const pending = instance.adapter.compactSession!("t-stop", { session, signal: abort.signal });
    const started = Date.now();
    abort.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, reason: "stopped" });
    expect(Date.now() - started).toBeLessThan(800);
    await expect(instance.adapter.compactSession!("t-stop", { session })).resolves.toEqual({ ok: false, reason: "no kept ACP process holds this session" });
  });

  it("cancels only the named session's gated compact on a shared process", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    process.env.OMB_ACP_COMPACT_TIMEOUT_MS = "2000";
    process.env.OMB_ACP_COMPACT_CANCEL_MS = "400";
    const rpc = join(scratch, "rpc.jsonl");
    const gate = join(scratch, "compact.gate");
    process.env.FAKE_ACP_RPC_APPEND_FILE = rpc;
    process.env.FAKE_ACP_COMPACT_GATE = gate;
    await create({ shareProcess: true });

    const cwdOne = join(scratch, "t-one");
    const cwdTwo = join(scratch, "t-two");
    mkdirSync(cwdOne);
    mkdirSync(cwdTwo);
    const first = await instance.adapter.sendTurn({ threadId: "t-one", text: "one", cwd: cwdOne, approvalMode: "full" });
    await recorder.until((event) => event.turnId === first.turnId && event.type === "turn.completed");
    const second = await instance.adapter.sendTurn({ threadId: "t-two", text: "two", cwd: cwdTwo, approvalMode: "full" });
    await recorder.until((event) => event.turnId === second.turnId && event.type === "turn.completed");
    const sessionOne = startedSession(first.turnId);
    const sessionTwo = startedSession(second.turnId);
    expect(sessionOne).toBeTruthy();
    expect(sessionTwo).toBeTruthy();
    expect(sessionOne).not.toBe(sessionTwo);
    expect(new Set(rpcLines(rpc).map((line) => line.pid)).size).toBe(1);

    const before = rpcLines(rpc).length;
    const abort = new AbortController();
    const pendingOne = instance.adapter.compactSession!("t-one", { session: sessionOne, signal: abort.signal });
    const pendingTwo = instance.adapter.compactSession!("t-two", { session: sessionTwo });
    await expect.poll(() => rpcLines(rpc).slice(before).filter((line) => line.method === "session/prompt").map((line) => line.sessionId).sort()).toEqual([sessionOne, sessionTwo].sort());
    abort.abort();
    await expect(pendingOne).resolves.toMatchObject({ ok: false });
    expect(rpcLines(rpc).slice(before)).toContainEqual(expect.objectContaining({ method: "session/cancel", sessionId: sessionOne }));
    expect(rpcLines(rpc).slice(before).some((line) => line.method === "session/cancel" && line.sessionId === sessionTwo)).toBe(false);
    let twoSettled = false;
    void pendingTwo.then(() => { twoSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(twoSettled).toBe(false);
    writeFileSync(gate, "1");
    await expect(pendingTwo).resolves.toMatchObject({ ok: true });
  });
});
