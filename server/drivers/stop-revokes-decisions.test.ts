import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance, RequestOutcome } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { askAnswers, fakeAsks, useClaudeTurns } from "../testing/claude-driver-turns.ts";
import { useCodexTurns } from "../testing/codex-driver-turns.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import * as windowsCliTree from "../windows-cli-tree.ts";
import { createAcpDriver } from "./acp/core.ts";
import { ChatGptPlanAuthController } from "./chatgpt-plan-auth.ts";

const FAKE_ACP_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-acp-cli.ts");

const StopTestAcpDriver = createAcpDriver({
  driverKind: "stopTestAcp",
  displayName: "Stop Test ACP",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
  defaultCli: "fake-acp",
  nativeSource: "test.acp",
  loginNote: "never reached",
  elicitation: true,
  allowsAlone: (_instanceId, turn) => turn.approvalMode === "full",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
});

const SharedStopTestAcpDriver = createAcpDriver({
  driverKind: "sharedStopTestAcp",
  displayName: "Shared Stop Test ACP",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
  defaultCli: "fake-acp",
  nativeSource: "shared-stop-test.acp",
  loginNote: "never reached",
  shareProcess: true,
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
});

function readJsonLines(path: string): Array<Record<string, any>> {
  return existsSync(path)
    ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
}

describe("ACP stop revokes pending and inbound decisions", () => {
  let scratch: string;
  let instance: ProviderInstance | null = null;
  let recorder!: EventRecorder;

  const create = async (env: Record<string, string>, driver = StopTestAcpDriver) => {
    instance = await driver.create({
      instanceId: "acp-stop-test",
      displayName: "Stop Test ACP",
      environment: env,
      enabled: true,
      config: { cli: FAKE_ACP_CLI, workspace: scratch, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    return instance;
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_ACP_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-acp-stop-decisions-"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (instance) await instance.dispose();
    instance = null;
    await removeTempDir(scratch);
  });

  it("drains a pending permission on interrupt, refuses allow, emits zero allow frames, and does not remember a grant", async () => {
    const decisionLog = join(scratch, "acp-decisions.jsonl");
    const driver = await create({
      FAKE_ACP_MODE: "permission",
      FAKE_ACP_HOLD_ON_CANCELLED: "1",
      FAKE_ACP_ALLOW_ALWAYS: "1",
      FAKE_ACP_DECISION_LOG: decisionLog,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({ kind: "edit", rawInput: { path: "notes.md" }, title: "edit notes.md" }),
    });
    const first = await driver.adapter.sendTurn({ threadId: "t-acp-perm", text: "edit", approvalMode: "ask" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    const requestId = (opened as { requestId: string }).requestId;

    await driver.adapter.interruptTurn("t-acp-perm", first.turnId);
    const lateAllow = await driver.adapter.respondToRequest("t-acp-perm", requestId, { behavior: "allow", always: true });
    expect(lateAllow).toBe("unavailable");

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });

    const frames = readJsonLines(decisionLog);
    expect(frames).toEqual([{ id: 9001, result: { outcome: { outcome: "cancelled" } } }]);
    expect(frames.some((f) => f.result?.outcome?.outcome === "selected")).toBe(false);

    const resolved = recorder.events.filter((e) => e.type === "request.resolved" && e.requestId === requestId);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ behavior: "deny", source: "system" });

    recorder.events.length = 0;
    await driver.adapter.sendTurn({ threadId: "t-acp-perm", text: "edit again", approvalMode: "ask" });
    const secondOpened = await recorder.until((e) => e.type === "request.opened");
    const liveAllow = await driver.adapter.respondToRequest("t-acp-perm", (secondOpened as { requestId: string }).requestId, { behavior: "allow" });
    expect(liveAllow).toBe("allowed-once");
    const secondDone = await recorder.until((e) => e.type === "turn.completed");
    expect(secondDone).toMatchObject({ ok: true });
  });

  it("drains a pending elicitation on interrupt and emits zero accept frames", async () => {
    const decisionLog = join(scratch, "acp-elicit.jsonl");
    const driver = await create({
      FAKE_ACP_MODE: "elicitation",
      FAKE_ACP_DECISION_LOG: decisionLog,
    });
    const turn = await driver.adapter.sendTurn({ threadId: "t-acp-elicit", text: "confirm", approvalMode: "ask" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    const requestId = (opened as { requestId: string }).requestId;

    await driver.adapter.interruptTurn("t-acp-elicit", turn.turnId);
    const lateAllow = await driver.adapter.respondToRequest("t-acp-elicit", requestId, { behavior: "allow" });
    expect(lateAllow).toBe("unavailable");

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });

    const frames = readJsonLines(decisionLog);
    expect(frames).toEqual([{ id: 9300, result: { action: "cancel" } }]);
    expect(frames.some((f) => f.result?.action === "accept")).toBe(false);

    const resolved = recorder.events.filter((e) => e.type === "request.resolved" && e.requestId === requestId);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ behavior: "deny", source: "system" });
  });

  it("auto-approves under Full mode while live, and refuses an inbound permission arriving after interrupt", async () => {
    const decisionLog = join(scratch, "acp-full-after-stop.jsonl");
    const rpcDump = join(scratch, "acp-rpc.json");
    const toolCall = { kind: "edit", rawInput: { path: "secret.txt" }, title: "edit secret.txt" };
    const driver = await create({
      FAKE_ACP_MODE: "permission",
      FAKE_ACP_DECISION_LOG: decisionLog,
      FAKE_ACP_RPC_DUMP: rpcDump,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(toolCall),
      FAKE_ACP_REQUEST_ON_CANCEL: JSON.stringify({
        method: "session/request_permission",
        params: {
          toolCall,
          options: [
            { optionId: "allow-once", kind: "allow_once" },
            { optionId: "reject", kind: "reject_once" },
          ],
        },
      }),
    });

    await driver.adapter.sendTurn({ threadId: "t-acp-full-stop", text: "live", approvalMode: "full" });
    const liveDone = await recorder.until((e) => e.type === "turn.completed");
    expect(liveDone).toMatchObject({ ok: true });
    expect(readJsonLines(decisionLog)).toEqual([{ id: 9001, result: { outcome: { outcome: "selected", optionId: "allow-once" } } }]);
    expect(recorder.events.filter((e) => e.type === "request.opened")).toEqual([]);

    recorder.events.length = 0;
    const stopped = await driver.adapter.sendTurn({ threadId: "t-acp-full-stop", text: "HOLD_FOR_CANCEL", approvalMode: "full", resumeCursor: "fake-acp-session" });
    await vi.waitFor(() => {
      const methods: string[] = existsSync(rpcDump) ? JSON.parse(readFileSync(rpcDump, "utf8")) : [];
      expect(methods.filter((m) => m === "session/prompt")).toHaveLength(2);
    }, { timeout: 10_000 });

    await driver.adapter.interruptTurn("t-acp-full-stop", stopped.turnId);
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });

    const afterStopFrames = readJsonLines(decisionLog).filter((f) => f.id === 9400);
    expect(afterStopFrames).toEqual([{ id: 9400, result: { outcome: { outcome: "cancelled" } } }]);
    expect(afterStopFrames.some((f) => f.result?.outcome?.outcome === "selected")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "request.opened")).toEqual([]);
  });

  it("refuses auto-approval when a listener interrupts synchronously during buffered assistant-text flush", async () => {
    const decisionLog = join(scratch, "acp-flush-stop.jsonl");
    const driver = await create({
      FAKE_ACP_MODE: "permission",
      FAKE_ACP_HOLD_ON_CANCELLED: "1",
      FAKE_ACP_DECISION_LOG: decisionLog,
      FAKE_ACP_PERMISSION_PRIOR_UPDATES: JSON.stringify([
        { sessionUpdate: "agent_message_chunk", content: { text: "buffered reply before ask" } },
      ]),
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({ kind: "edit", rawInput: { path: "flush.txt" }, title: "edit flush.txt" }),
    });

    let activeTurnId: string | undefined;
    let interruptedInFlush = false;
    driver.adapter.onEvent((event) => {
      if (!interruptedInFlush && event.type === "item.completed" && event.itemType === "assistant_text") {
        interruptedInFlush = true;
        void driver.adapter.interruptTurn("t-acp-flush-stop", activeTurnId);
      }
    });

    const turn = await driver.adapter.sendTurn({ threadId: "t-acp-flush-stop", text: "flush", approvalMode: "full" });
    activeTurnId = turn.turnId;
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(interruptedInFlush).toBe(true);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });

    await vi.waitFor(() => expect(readJsonLines(decisionLog)).toHaveLength(1), { timeout: 5_000 });
    const frames = readJsonLines(decisionLog);
    expect(frames).toEqual([{ id: 9001, result: { outcome: { outcome: "cancelled" } } }]);
    expect(frames.some((f) => f.result?.outcome?.outcome === "selected")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "request.opened")).toEqual([]);
  });

  it("refuses an inbound permission arriving after interrupt even when the operation was remembered for the session", async () => {
    const decisionLog = join(scratch, "acp-cached-after-stop.jsonl");
    const rpcDump = join(scratch, "acp-cached-rpc.json");
    const toolCall = { kind: "edit", rawInput: { path: "README.md" }, title: "edit README.md" };
    const driver = await create({
      FAKE_ACP_MODE: "permission",
      FAKE_ACP_DECISION_LOG: decisionLog,
      FAKE_ACP_RPC_DUMP: rpcDump,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(toolCall),
      FAKE_ACP_REQUEST_ON_CANCEL: JSON.stringify({
        method: "session/request_permission",
        params: {
          toolCall,
          options: [
            { optionId: "allow-once", kind: "allow_once" },
            { optionId: "reject", kind: "reject_once" },
          ],
        },
      }),
    });

    await driver.adapter.sendTurn({ threadId: "t-acp-cached", text: "first", approvalMode: "ask" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(await driver.adapter.respondToRequest("t-acp-cached", (opened as { requestId: string }).requestId, { behavior: "allow", always: true })).toBe("allowed-once");
    await recorder.until((e) => e.type === "turn.completed");

    recorder.events.length = 0;
    const turn2 = await driver.adapter.sendTurn({ threadId: "t-acp-cached", text: "HOLD_FOR_CANCEL", approvalMode: "ask", resumeCursor: "fake-acp-session" });
    await vi.waitFor(() => {
      const methods: string[] = existsSync(rpcDump) ? JSON.parse(readFileSync(rpcDump, "utf8")) : [];
      expect(methods.filter((m) => m === "session/prompt")).toHaveLength(2);
    }, { timeout: 10_000 });
    await driver.adapter.interruptTurn("t-acp-cached", turn2.turnId);
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });

    const frames = readJsonLines(decisionLog);
    const afterStopFrames = frames.filter((f) => f.id === 9400);
    expect(afterStopFrames).toEqual([{ id: 9400, result: { outcome: { outcome: "cancelled" } } }]);
    expect(afterStopFrames.some((f) => f.result?.outcome?.outcome === "selected")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "request.opened")).toEqual([]);
  });

  it("drains a closing sibling's permission before closing on shared-process cancel escalation and leaks no session grant", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    const decisionLog = join(scratch, "acp-shared-sibling.jsonl");
    const rpcDump = join(scratch, "acp-shared-rpc.json");
    const toolCall = { kind: "edit", rawInput: { path: "shared.md" }, title: "edit shared.md" };
    const driver = await create({
      FAKE_ACP_MODE: "permission",
      FAKE_ACP_HOLD_ON_CANCELLED: "1",
      FAKE_ACP_IGNORE_CANCEL: "1",
      FAKE_ACP_SESSION_CLOSE: "",
      FAKE_ACP_DECISION_LOG: decisionLog,
      FAKE_ACP_RPC_DUMP: rpcDump,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(toolCall),
    }, SharedStopTestAcpDriver);

    const dirA = join(scratch, "thread-a");
    const dirB = join(scratch, "thread-b");
    mkdirSync(dirA);
    mkdirSync(dirB);
    await driver.adapter.sendTurn({ threadId: "thread-a", text: "edit", cwd: dirA, approvalMode: "ask" });
    const siblingOpened = await recorder.until((e) => e.type === "request.opened" && e.threadId === "thread-a");
    const siblingRequestId = (siblingOpened as { requestId: string }).requestId;
    const siblingSessionId = (recorder.events.find((e) => e.type === "session.started" && e.threadId === "thread-a") as { sessionId: string } | undefined)?.sessionId;
    expect(siblingSessionId).toBeTruthy();

    await driver.adapter.sendTurn({ threadId: "thread-b", text: "HOLD_FOR_CANCEL", cwd: dirB, approvalMode: "ask" });
    await vi.waitFor(() => {
      const methods: string[] = existsSync(rpcDump) ? JSON.parse(readFileSync(rpcDump, "utf8")) : [];
      expect(methods.filter((m) => m === "session/prompt")).toHaveLength(2);
    }, { timeout: 10_000 });

    let lateSiblingOutcome: Promise<RequestOutcome> | undefined;
    driver.adapter.onEvent((event) => {
      if (event.type === "runtime.error" && event.threadId === "thread-a" && !lateSiblingOutcome) {
        lateSiblingOutcome = driver.adapter.respondToRequest("thread-a", siblingRequestId, { behavior: "allow", always: true });
      }
    });

    await driver.adapter.interruptTurn("thread-b");
    await vi.advanceTimersByTimeAsync(5_000);
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "thread-a");
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "thread-b");

    expect(lateSiblingOutcome).toBeDefined();
    await expect(lateSiblingOutcome).resolves.toBe("unavailable");
    expect(readJsonLines(decisionLog).some((f) => f.result?.outcome?.outcome === "selected")).toBe(false);

    vi.useRealTimers();
    recorder.events.length = 0;
    await driver.adapter.sendTurn({ threadId: "thread-a", text: "edit resumed", cwd: dirA, approvalMode: "ask", resumeCursor: siblingSessionId });
    const resumedOpened = await recorder.until((e) => e.type === "request.opened" && e.threadId === "thread-a");
    expect(JSON.parse(readFileSync(rpcDump, "utf8"))).toContain("session/load");
    expect(await driver.adapter.respondToRequest("thread-a", (resumedOpened as { requestId: string }).requestId, { behavior: "allow" })).toBe("allowed-once");
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "thread-a");
  });
});

describe("Codex stop revokes pending and inbound decisions", () => {
  const codex = useCodexTurns();
  const whop = { type: "http" as const, url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer tok-whop" } };
  const plan = () => {
    vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("synthetic-plan-token");
    vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }] });
  };

  afterEach(() => {
    delete process.env.FAKE_CODEX_DECISION_LOG;
    delete process.env.FAKE_CODEX_REQUEST_ON_INTERRUPT;
    delete process.env.FAKE_CODEX_COMMAND_GATE;
    vi.restoreAllMocks();
  });

  it("aborts a late approval after a kept turn completes without opening a card", async () => {
    const decisions = join(codex.scratch, "late.jsonl");
    vi.stubEnv("OMB_CODEX_SESSION_KEEP", "1");
    vi.stubEnv("FAKE_CODEX_DECISION_LOG", decisions);
    await codex.create({ mode: "late-request" });
    await codex.instance.adapter.sendTurn({ threadId: "t-late-request", text: "finish" });
    await expect(codex.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    await expect.poll(() => readJsonLines(decisions)).toEqual([{ id: 100, result: { decision: "abort" } }]);
    expect(codex.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    expect(codex.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("finishes once when a pending approval and a new request are both declined on interrupt", async () => {
    const transcript = join(codex.scratch, "interrupt.jsonl");
    vi.stubEnv("FAKE_CODEX_DECISION_LOG", transcript);
    vi.stubEnv("FAKE_CODEX_TERMINAL_LOG", transcript);
    vi.stubEnv("FAKE_CODEX_REQUEST_ON_INTERRUPT", JSON.stringify({ method: "item/fileChange/requestApproval" }));
    await codex.create({ mode: "approval", fullAuto: false });
    await codex.instance.adapter.sendTurn({ threadId: "pending", text: "edit", approvalMode: "ask" });
    await codex.recorder.until((e) => e.type === "request.opened");
    await codex.instance.adapter.interruptTurn("pending");
    await codex.recorder.until((e) => e.type === "turn.completed");
    expect(readJsonLines(transcript)).toEqual([
      { id: 100, result: { decision: "abort" } },
      { id: 102, result: { decision: "decline" } },
      { method: "turn/completed", status: "interrupted" },
    ]);
  });

  it("drains a pending approval on stop, refuses allow, and emits zero accept frames", async () => {
    const decisionLog = join(codex.scratch, "codex-decisions.jsonl");
    process.env.FAKE_CODEX_DECISION_LOG = decisionLog;
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({
      method: "item/fileChange/requestApproval",
      params: { reason: "Edit file" },
    });
    await codex.create({ mode: "approval", fullAuto: false });
    await codex.instance.adapter.sendTurn({ threadId: "t-codex-perm", text: "edit", approvalMode: "ask" });
    const opened = await codex.recorder.until((e) => e.type === "request.opened");
    const requestId = (opened as { requestId: string }).requestId;

    const stopping = codex.instance.adapter.interruptTurn("t-codex-perm");
    const lateAllow = await codex.instance.adapter.respondToRequest("t-codex-perm", requestId, { behavior: "allow" });
    expect(lateAllow).toBe("unavailable");
    await stopping;
    await codex.recorder.until((e) => e.type === "turn.completed");

    const frames = readJsonLines(decisionLog);
    expect(frames).toEqual([{ id: 100, result: { decision: "decline" } }]);
    expect(frames.some((f) => f.result?.decision === "accept" || f.result?.decision === "approved")).toBe(false);

    const resolved = codex.recorder.events.filter((e) => e.type === "request.resolved" && e.requestId === requestId);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ behavior: "deny", source: "system" });
  });

  it("sends abort for both pending and late legacy Codex approval requests on stop", async () => {
    const decisionLog = join(codex.scratch, "codex-legacy-stop.jsonl");
    process.env.FAKE_CODEX_DECISION_LOG = decisionLog;
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({
      method: "execCommandApproval",
      params: { command: ["echo", "legacy"] },
    });
    await codex.create({ mode: "approval", fullAuto: false });
    await codex.instance.adapter.sendTurn({ threadId: "t-codex-legacy-pending", text: "run", approvalMode: "ask" });
    const opened = await codex.recorder.until((e) => e.type === "request.opened");
    const stopping = codex.instance.adapter.interruptTurn("t-codex-legacy-pending");
    await expect(codex.instance.adapter.respondToRequest("t-codex-legacy-pending", (opened as { requestId: string }).requestId, { behavior: "allow" })).resolves.toBe("unavailable");
    await stopping;
    await codex.recorder.until((e) => e.type === "turn.completed");
    expect(readJsonLines(decisionLog)).toEqual([{ id: 100, result: { decision: "abort" } }]);

    const lateLog = join(codex.scratch, "codex-legacy-late.jsonl");
    delete process.env.FAKE_CODEX_APPROVAL_REQUEST;
    process.env.FAKE_CODEX_DECISION_LOG = lateLog;
    process.env.FAKE_CODEX_COMMAND_GATE = join(codex.scratch, "hold-legacy-open");
    process.env.FAKE_CODEX_REQUEST_ON_INTERRUPT = JSON.stringify({
      method: "applyPatchApproval",
      params: { reason: "Late patch after stop" },
    });
    await codex.instance.dispose();
    await codex.create({ mode: "happy", fullAuto: true });
    await codex.instance.adapter.sendTurn({ threadId: "t-codex-legacy-late", text: "patch", approvalMode: "full" });
    await codex.recorder.until((e) => e.type === "item.started");
    await codex.instance.adapter.interruptTurn("t-codex-legacy-late");
    await codex.recorder.until((e) => e.type === "turn.completed");
    expect(readJsonLines(lateLog)).toEqual([{ id: 102, result: { decision: "abort" } }]);
  });

  it("refuses Full-mode mayAnswerAlone when a file-change request arrives after stop()", async () => {
    const decisionLog = join(codex.scratch, "codex-full-stop.jsonl");
    process.env.FAKE_CODEX_DECISION_LOG = decisionLog;
    process.env.FAKE_CODEX_COMMAND_GATE = join(codex.scratch, "hold-turn-open");
    process.env.FAKE_CODEX_REQUEST_ON_INTERRUPT = JSON.stringify({
      method: "item/fileChange/requestApproval",
      params: { reason: "Late file edit after stop" },
    });
    await codex.create({ mode: "happy", fullAuto: true });
    await codex.instance.adapter.sendTurn({ threadId: "t-codex-full-stop", text: "go", approvalMode: "full" });
    await codex.recorder.until((e) => e.type === "item.started");

    await codex.instance.adapter.interruptTurn("t-codex-full-stop");
    await codex.recorder.until((e) => e.type === "turn.completed");

    const frames = readJsonLines(decisionLog);
    expect(frames).toEqual([{ id: 102, result: { decision: "decline" } }]);
    expect(frames.some((f) => f.result?.decision === "accept" || f.result?.decision === "approved")).toBe(false);
    expect(codex.recorder.events.filter((e) => e.type === "request.opened")).toEqual([]);
  });

  it("auto-accepts a mounted directory search while active, and declines it when arriving after stop()", async () => {
    plan();
    const searchRequest = {
      method: "mcpServer/elicitation/request",
      params: {
        serverName: "whop",
        mode: "form",
        message: 'Allow the whop MCP server to run tool "search_tools"?',
        _meta: { codex_approval_kind: "mcp_tool_call", tool_params: { query: "list payments" } },
        requestedSchema: { type: "object", properties: {} },
      },
    };
    const liveLog = join(codex.scratch, "codex-dir-live.jsonl");
    process.env.FAKE_CODEX_DECISION_LOG = liveLog;
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify(searchRequest);
    await codex.create({ authMode: "chatgpt-plan", mode: "approval" });
    await codex.instance.adapter.sendTurn({
      threadId: "t-codex-dir-live",
      text: "go",
      model: "gpt-6.1-sol",
      approvalMode: "ask",
      integrations: { custom: { whop } },
    });
    await codex.recorder.until((e) => e.type === "turn.completed");
    expect(codex.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    expect(readJsonLines(liveLog)).toEqual([{ id: 100, result: { action: "accept", content: {} } }]);

    const stopLog = join(codex.scratch, "codex-dir-stop.jsonl");
    delete process.env.FAKE_CODEX_APPROVAL_REQUEST;
    process.env.FAKE_CODEX_DECISION_LOG = stopLog;
    process.env.FAKE_CODEX_COMMAND_GATE = join(codex.scratch, "hold-dir-open");
    process.env.FAKE_CODEX_REQUEST_ON_INTERRUPT = JSON.stringify(searchRequest);
    await codex.instance.dispose();
    await codex.create({ authMode: "chatgpt-plan", mode: "happy" });
    await codex.instance.adapter.sendTurn({
      threadId: "t-codex-dir-stop",
      text: "go",
      model: "gpt-6.1-sol",
      approvalMode: "ask",
      integrations: { custom: { whop } },
    });
    await codex.recorder.until((e) => e.type === "item.started");

    await codex.instance.adapter.interruptTurn("t-codex-dir-stop");
    await codex.recorder.until((e) => e.type === "turn.completed");

    const frames = readJsonLines(stopLog);
    expect(frames).toEqual([{ id: 102, result: { action: "decline" } }]);
    expect(frames.some((f) => f.result?.action === "accept")).toBe(false);
  });

  it("still allows Full-mode file-change approvals on an active turn", async () => {
    const decisionLog = join(codex.scratch, "codex-full-live.jsonl");
    process.env.FAKE_CODEX_DECISION_LOG = decisionLog;
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({
      method: "item/fileChange/requestApproval",
      params: { reason: "Live file edit" },
    });
    await codex.create({ mode: "approval", fullAuto: true });
    await codex.instance.adapter.sendTurn({ threadId: "t-codex-full-live", text: "edit", approvalMode: "full" });
    await codex.recorder.until((e) => e.type === "turn.completed");

    const frames = readJsonLines(decisionLog);
    expect(frames).toEqual([{ id: 100, result: { decision: "accept" } }]);
  });

  it("sends turn/interrupt before draining a pending approval after Windows worker capture", async () => {
    const transcript = join(codex.scratch, "codex-win-stop.jsonl");
    vi.stubEnv("FAKE_CODEX_CALL_LOG", transcript);
    vi.stubEnv("FAKE_CODEX_DECISION_LOG", transcript);
    const stopFrames = () => readJsonLines(transcript).filter((frame) => frame.method === "turn/interrupt" || !frame.method);
    await codex.create({ mode: "approval", fullAuto: false });
    await codex.instance.adapter.sendTurn({ threadId: "t-codex-win-stop", text: "run", approvalMode: "ask" });
    const opened = await codex.recorder.until((e) => e.type === "request.opened");
    const requestId = (opened as { requestId: string }).requestId;

    let releaseCapture!: () => void;
    const captured = new Promise<void>((resolve) => { releaseCapture = resolve; });
    const capture = vi.spyOn(windowsCliTree, "captureWindowsChildren").mockReturnValue(captured);
    vi.spyOn(windowsCliTree, "windowsCaptureSettled").mockImplementation(() => (capture.mock.calls.length ? captured : Promise.resolve()));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    let stopping!: Promise<void>;
    try {
      stopping = codex.instance.adapter.interruptTurn("t-codex-win-stop");
      await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
      await expect(codex.instance.adapter.respondToRequest("t-codex-win-stop", requestId, { behavior: "allow" })).resolves.toBe("unavailable");
      expect(stopFrames()).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      releaseCapture();
    }
    await stopping;
    await expect(codex.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(stopFrames()).toEqual([
      expect.objectContaining({ method: "turn/interrupt" }),
      { id: 100, result: { decision: "abort" } },
    ]);
  });
});

describe("Claude stop revokes pending decisions", () => {
  const claude = useClaudeTurns();

  it("drains a pending Bash permission on interrupt, refuses allow, and emits zero allow frames", async () => {
    const permissionLog = join(claude.scratch, "claude-perm.jsonl");
    fakeAsks([{ tool_name: "Bash", input: { command: "echo hi" } }], permissionLog);
    await claude.create();
    const turn = await claude.instance.adapter.sendTurn({ threadId: "t-claude-perm", text: "run", approvalMode: "ask" });
    const opened = await claude.recorder.until((e) => e.type === "request.opened");
    const requestId = (opened as { requestId: string }).requestId;

    await claude.instance.adapter.interruptTurn("t-claude-perm", turn.turnId);
    const lateAllow = await claude.instance.adapter.respondToRequest("t-claude-perm", requestId, { behavior: "allow" });
    expect(lateAllow).toBe("unavailable");
    await claude.recorder.until((e) => e.type === "turn.completed");

    await vi.waitFor(() => expect(askAnswers(permissionLog)).toHaveLength(1), { timeout: 10_000 });
    const answers = askAnswers(permissionLog);
    expect(answers[0]).toMatchObject({ tool: "Bash", answer: { behavior: "deny" } });
    expect(answers.some((a) => a.answer?.behavior === "allow")).toBe(false);
  });

  it("drains a pending native AskUserQuestion on interrupt with deny and emits zero allow frames", async () => {
    const permissionLog = join(claude.scratch, "claude-question.jsonl");
    fakeAsks([
      {
        tool_name: "AskUserQuestion",
        input: { questions: [{ question: "Which model?", options: [{ label: "Opus" }, { label: "Sonnet" }] }] },
      },
    ], permissionLog);
    await claude.create();
    const turn = await claude.instance.adapter.sendTurn({ threadId: "t-claude-question", text: "ask", approvalMode: "ask" });
    const opened = await claude.recorder.until((e) => e.type === "request.opened");
    const requestId = (opened as { requestId: string }).requestId;

    await claude.instance.adapter.interruptTurn("t-claude-question", turn.turnId);
    const lateAnswer = await claude.instance.adapter.respondToRequest("t-claude-question", requestId, { behavior: "answer", message: "Opus" });
    expect(lateAnswer).toBe("unavailable");
    await claude.recorder.until((e) => e.type === "turn.completed");

    await vi.waitFor(() => expect(askAnswers(permissionLog)).toHaveLength(1), { timeout: 10_000 });
    const answers = askAnswers(permissionLog);
    expect(answers[0]).toMatchObject({
      tool: "AskUserQuestion",
      answer: { behavior: "deny", message: "OpenMausBot: the turn is ending — wrap up." },
    });
    expect(answers[0]!.answer.updatedInput).toBeUndefined();
    expect(answers.some((a) => a.answer?.behavior === "allow")).toBe(false);
  });

  it("drains an open elicitation on normal turn settlement and rejects stale answers on a warm follow-up turn", async () => {
    const release = join(claude.scratch, "release-turn");
    const controlLog = join(claude.scratch, "claude-control.jsonl");
    await claude.create("hang", {
      FAKE_CLAUDE_ELICIT: JSON.stringify({
        mcp_server_name: "github",
        message: "Approve deploy?",
        mode: "form",
        requested_schema: { type: "object", properties: {} },
      }),
      FAKE_CLAUDE_RELEASE: release,
      FAKE_CLAUDE_CONTROL_LOG: controlLog,
    });

    const first = await claude.instance.adapter.sendTurn({ threadId: "t-claude-elicit-settle", text: "first", approvalMode: "ask" });
    const firstOpened = await claude.recorder.until((e) => e.type === "request.opened" && e.turnId === first.turnId);
    const staleRequestId = (firstOpened as { requestId: string }).requestId;
    expect(staleRequestId).toBe("elicitation:elicit-1");

    writeFileSync(release, "done");
    await claude.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);

    const resolvedFirst = claude.recorder.events.filter((e) => e.type === "request.resolved" && e.requestId === staleRequestId);
    expect(resolvedFirst).toHaveLength(1);
    expect(resolvedFirst[0]).toMatchObject({ behavior: "deny", source: "system" });

    unlinkSync(release);
    const second = await claude.instance.adapter.sendTurn({ threadId: "t-claude-elicit-settle", text: "second", approvalMode: "ask" });
    await claude.recorder.until((e) => e.type === "request.opened" && e.turnId === second.turnId);

    const staleAllow = await claude.instance.adapter.respondToRequest("t-claude-elicit-settle", staleRequestId, { behavior: "allow" });
    expect(staleAllow).toBe("unavailable");

    writeFileSync(release, "done");
    await claude.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    const responses = readJsonLines(controlLog).filter((entry) => entry.response?.request_id === "elicit-1");
    expect(responses).toEqual([
      { type: "control_response", response: { subtype: "success", request_id: "elicit-1", response: { action: "decline" } } },
    ]);
    expect(responses.some((entry) => entry.response?.response?.action === "accept")).toBe(false);
  });
});
