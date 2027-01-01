// Grok CLI native compaction: Compact now asks the kept session, and an auto-compact notice becomes context.compacted.
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { GrokAgentDriver } from "./grok.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const FAKE_ENV = ["FAKE_ACP_COMPACT", "FAKE_ACP_AUTO_COMPACT", "FAKE_ACP_AUTO_COMPACT_FILE", "FAKE_ACP_RPC_APPEND_FILE", "FAKE_ACP_PROMPT_LOG", "FAKE_ACP_DUMP", "FAKE_ACP_DUMP_PROMPT", "FAKE_ACP_COMPACT_GATE", "FAKE_ACP_COMPACT_STOP", "FAKE_ACP_IGNORE_CANCEL", "OMB_ACP_COMPACT_TIMEOUT_MS", "OMB_ACP_COMPACT_CANCEL_MS"];

describe("Grok CLI native compaction", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-grok-compact-"));
  });

  afterEach(async () => {
    for (const name of FAKE_ENV) delete process.env[name];
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  const create = async () => {
    instance = await GrokAgentDriver.create({
      instanceId: "grok-compact",
      displayName: "Grok",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };

  const startedSession = (turnId: string) => {
    const started = recorder.events.find((event) => event.turnId === turnId && event.type === "session.started");
    return started && "sessionId" in started && typeof started.sessionId === "string" ? started.sessionId : "";
  };

  const rpcLines = (rpc: string) => readFileSync(rpc, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid?: number; method: string; sessionId?: string; id?: unknown });

  it("declares native compaction and asks the kept session to compact", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    const rpc = join(scratch, "rpc.jsonl");
    process.env.FAKE_ACP_RPC_APPEND_FILE = rpc;
    await create();
    expect(instance.adapter.capabilities.nativeCompaction).toBe(true);
    expect(instance.adapter.compactSession).toEqual(expect.any(Function));

    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-compact", text: "keep this", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    const session = startedSession(turnId);
    expect(session).toBeTruthy();

    const before = rpcLines(rpc).length;
    await expect(instance.adapter.compactSession!("t-compact", { session })).resolves.toMatchObject({ ok: true });
    const compactRpcs = rpcLines(rpc).slice(before);
    expect(compactRpcs).toContainEqual(expect.objectContaining({ method: "_x.ai/compact_conversation", sessionId: session }));
  });

  it("sends Stop as a session/cancel notification and does not treat a cancelled compact as success", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    const rpc = join(scratch, "rpc.jsonl");
    const gate = join(scratch, "compact.gate");
    process.env.FAKE_ACP_RPC_APPEND_FILE = rpc;
    process.env.FAKE_ACP_COMPACT_GATE = gate;
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-cancel", text: "keep this", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    const session = startedSession(turnId);
    const before = rpcLines(rpc).length;
    const abort = new AbortController();
    const pending = instance.adapter.compactSession!("t-cancel", { session, signal: abort.signal });
    await expect.poll(() => rpcLines(rpc).slice(before).some((line) => line.method === "_x.ai/compact_conversation")).toBe(true);
    abort.abort();
    await expect(pending).resolves.toMatchObject({ ok: false });
    const cancel = rpcLines(rpc).slice(before).find((line) => line.method === "session/cancel");
    expect(cancel).toEqual(expect.objectContaining({ method: "session/cancel", sessionId: session }));
    expect(cancel?.id).toBeUndefined();
  });

  it("does not record a cancelled compact reply as success", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    process.env.FAKE_ACP_COMPACT_STOP = "cancelled";
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-cancelled", text: "keep this", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    await expect(instance.adapter.compactSession!("t-cancelled", { session: startedSession(turnId) })).resolves.toMatchObject({ ok: false });
  });

  it("maps Grok's auto-compact notice to context.compacted", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    process.env.FAKE_ACP_AUTO_COMPACT = "1";
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-auto", text: "grow", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "context.compacted")).toHaveLength(1);
  });

  it("resents the full prompt after manual and automatic compaction", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    const dump = join(scratch, "prompt");
    const autoFile = join(scratch, "auto-compact");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_DUMP_PROMPT = "1";
    process.env.FAKE_ACP_AUTO_COMPACT_FILE = autoFile;
    await create();
    const promptOf = () => (JSON.parse(readFileSync(dump + ".prompt.json", "utf8")) as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n");
    const send = async (threadId: string, text: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId, text, cwd: scratch,
        system: "Standing rules.\n\nMemory: likes quiet hours.",
        systemStable: "Standing rules.",
        systemVolatile: "Memory: likes quiet hours.",
      });
      await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
      return { turnId, prompt: promptOf() };
    };

    const first = await send("t-receipt", "first");
    expect(first.prompt).toContain("Standing rules.");
    expect((await send("t-receipt", "second")).prompt).toBe("second");
    await expect(instance.adapter.compactSession!("t-receipt", { session: startedSession(first.turnId) })).resolves.toMatchObject({ ok: true });
    expect((await send("t-receipt", "third")).prompt).toContain("Standing rules.");

    const primed = await send("t-auto-receipt", "grow");
    expect(primed.prompt).toContain("Standing rules.");
    expect((await send("t-auto-receipt", "again")).prompt).toBe("again");
    writeFileSync(autoFile, "1");
    const auto = await send("t-auto-receipt", "compact");
    expect(recorder.events.filter((event) => event.turnId === auto.turnId && event.type === "context.compacted")).toHaveLength(1);
    expect(startedSession(auto.turnId)).toBe(startedSession(primed.turnId));
    const after = await send("t-auto-receipt", "after");
    expect(after.prompt).toContain("Standing rules.");
    expect(startedSession(after.turnId)).toBe(startedSession(auto.turnId));
  });

  it("cancels a compact that exceeds the timeout and keeps the session after the engine confirms", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    process.env.OMB_ACP_COMPACT_TIMEOUT_MS = "200";
    process.env.OMB_ACP_COMPACT_CANCEL_MS = "1000";
    const rpc = join(scratch, "rpc.jsonl");
    const gate = join(scratch, "compact.gate");
    process.env.FAKE_ACP_RPC_APPEND_FILE = rpc;
    process.env.FAKE_ACP_COMPACT_GATE = gate;
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-timeout", text: "keep this", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    const session = startedSession(turnId);
    const pid = rpcLines(rpc)[0]?.pid;
    const before = rpcLines(rpc).length;
    await expect(instance.adapter.compactSession!("t-timeout", { session })).resolves.toMatchObject({ ok: false });
    expect(rpcLines(rpc).slice(before).some((line) => line.method === "session/cancel" && line.sessionId === session && line.id === undefined)).toBe(true);
    const next = await instance.adapter.sendTurn({ threadId: "t-timeout", text: "after", cwd: scratch });
    await recorder.until((event) => event.turnId === next.turnId && event.type === "turn.completed");
    expect(startedSession(next.turnId)).toBe(session);
    expect(rpcLines(rpc).at(-1)?.pid).toBe(pid);
  });

  it("retires a timed-out compact that ignores cancel so the next turn cannot reuse it", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    process.env.FAKE_ACP_IGNORE_CANCEL = "1";
    process.env.OMB_ACP_COMPACT_TIMEOUT_MS = "200";
    process.env.OMB_ACP_COMPACT_CANCEL_MS = "150";
    const rpc = join(scratch, "rpc.jsonl");
    const gate = join(scratch, "compact.gate");
    process.env.FAKE_ACP_RPC_APPEND_FILE = rpc;
    process.env.FAKE_ACP_COMPACT_GATE = gate;
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-retire", text: "keep this", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    const session = startedSession(turnId);
    const pid = rpcLines(rpc)[0]?.pid;
    await expect(instance.adapter.compactSession!("t-retire", { session })).resolves.toMatchObject({ ok: false });
    await expect(instance.adapter.compactSession!("t-retire", { session })).resolves.toEqual({ ok: false, reason: "no kept ACP process holds this session" });
    const next = await instance.adapter.sendTurn({ threadId: "t-retire", text: "after", cwd: scratch });
    await recorder.until((event) => event.turnId === next.turnId && event.type === "turn.completed");
    expect(rpcLines(rpc).at(-1)?.pid).not.toBe(pid);
  });
});
