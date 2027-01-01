import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { createAcpDriver } from "./acp/core.ts";
import { kiroUpdateFilter } from "./acp/kiro.ts";
import {
  antigravityChildToolSessionId,
  antigravityUpdateSteps,
  createAntigravityUpdateStepsFilter,
} from "./antigravity-plan-updates.ts";
import { antigravityTurnObserver } from "./antigravity-subagents.ts";
import { antigravityUpdateFilter } from "./antigravity.ts";

const scratchDirs: string[] = [];
const instances: ProviderInstance[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (instances.length) await instances.pop()!.dispose();
  while (scratchDirs.length) await removeTempDir(scratchDirs.pop()!);
});

describe("antigravityChildToolSessionId", () => {
  const root = "11111111-2222-4333-8444-555555555555";
  const child = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const nested = "ffffffff-0000-4111-8222-333333333333";

  it("detects UUID-prefixed forwarded child toolCallIds and ignores root or non-UUID ids", () => {
    expect(antigravityChildToolSessionId(`${child}:call_1`, root)).toBe(child);
    expect(antigravityChildToolSessionId(`${child}:${nested}:call_2`, root)).toBe(child);
    expect(antigravityChildToolSessionId(`${child}:call_1`)).toBe(child);

    expect(antigravityChildToolSessionId(`${root}:call_1`, root)).toBeUndefined();
    expect(antigravityChildToolSessionId(`${root.toUpperCase()}:call_1`, root)).toBeUndefined();
    expect(antigravityChildToolSessionId("call_1", root)).toBeUndefined();
    expect(antigravityChildToolSessionId("trajectory:4", root)).toBeUndefined();
    expect(antigravityChildToolSessionId(`${child}:`, root)).toBeUndefined();
    expect(antigravityChildToolSessionId(`${child}:   `, root)).toBeUndefined();
    expect(antigravityChildToolSessionId(undefined, root)).toBeUndefined();
  });
});

describe("antigravityUpdateSteps", () => {
  it("maps step titles and statuses into ACP plan entries", () => {
    expect(antigravityUpdateSteps({
      steps: [
        { title: "Inspect files", status: "done" },
        { title: "Write patch", status: "in_progress" },
        { title: "Run tests" },
        { title: "Skip invalid status", status: 42 },
        { title: "Custom status", status: "cancelled" },
        null,
        { status: "done" },
      ],
    })).toEqual([
      { content: "Inspect files", priority: "medium", status: "completed" },
      { content: "Write patch", priority: "medium", status: "in_progress" },
      { content: "Run tests", priority: "medium", status: "pending" },
      { content: "Skip invalid status", priority: "medium", status: "pending" },
      { content: "Custom status", priority: "medium", status: "cancelled" },
    ]);
    expect(antigravityUpdateSteps({ steps: [] })).toEqual([]);
    expect(antigravityUpdateSteps({})).toBeUndefined();
    expect(antigravityUpdateSteps(null)).toBeUndefined();
  });
});

describe("createAntigravityUpdateStepsFilter", () => {
  const root = "11111111-2222-4333-8444-555555555555";
  const child = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  it("rewrites Run update_steps with steps into ACP plan updates and suppresses id-only follow-ups", () => {
    const filter = createAntigravityUpdateStepsFilter(() => true);

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      status: "pending",
    }, root)).toBeNull();

    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_1",
      status: "in_progress",
      rawInput: { steps: [{ title: "Step A", status: "done" }, { title: "Step B", status: "in_progress" }] },
    }, root)).toEqual({
      sessionUpdate: "plan",
      entries: [
        { content: "Step A", priority: "medium", status: "completed" },
        { content: "Step B", priority: "medium", status: "in_progress" },
      ],
    });

    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_1",
      status: "completed",
    }, root)).toBeNull();

    // Once completed, the same id is no longer suppressed if reused by a different tool.
    const unrelated = { sessionUpdate: "tool_call_update", toolCallId: "steps_1", title: "Read file", status: "completed" };
    expect(filter(unrelated, root)).toEqual(unrelated);
  });

  it("matches undefined or null kind, ignores non-other kinds, and ignores forwarded child calls", () => {
    const filter = createAntigravityUpdateStepsFilter(() => true);

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_undef",
      title: "Run update_steps",
      rawInput: { steps: [{ title: "First" }] },
    }, root)).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "First", priority: "medium", status: "pending" }],
    });

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_null",
      title: "Run update_steps",
      kind: null,
      rawInput: { steps: [{ title: "Second", status: "done" }] },
    }, root)).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Second", priority: "medium", status: "completed" }],
    });

    const wrongKind = {
      sessionUpdate: "tool_call",
      toolCallId: "steps_edit",
      title: "Run update_steps",
      kind: "edit",
      rawInput: { steps: [{ title: "Not a plan" }] },
    };
    expect(filter(wrongKind, root)).toEqual(wrongKind);

    const childCall = {
      sessionUpdate: "tool_call",
      toolCallId: `${child}:steps_1`,
      title: "Run update_steps",
      kind: "other",
      rawInput: { steps: [{ title: "Child step", status: "in_progress" }] },
    };
    expect(filter(childCall, root)).toEqual(childCall);
  });

  it.each([true, false])("keeps a hidden checklist completion as an update with plan lines %s", enabled => {
    let plans = true;
    const filter = createAntigravityUpdateStepsFilter(() => plans);
    const call = { toolCallId: "hidden", title: "Run update_steps", kind: "other" };
    expect(filter({ ...call, sessionUpdate: "tool_call", status: "pending" }, root)).toBeNull();
    plans = enabled;
    const done = { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "completed" };
    expect(filter(done, root)).toEqual({ ...call, ...done });
  });

  it("passes raw Run update_steps through untouched when plan lines are disabled", () => {
    const filter = createAntigravityUpdateStepsFilter(() => false);
    const call = {
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      rawInput: { steps: [{ title: "Visible tool call", status: "in_progress" }] },
    };
    const done = { sessionUpdate: "tool_call_update", toolCallId: "steps_1", status: "completed" };
    expect(filter(call, root)).toEqual(call);
    expect(filter(done, root)).toEqual(done);
  });

  it("restores a complete raw tool_call lifecycle when plan lines are disabled mid-call", () => {
    let enabled = true;
    const filter = createAntigravityUpdateStepsFilter(() => enabled);

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      status: "pending",
    }, root)).toBeNull();

    enabled = false;

    const steps = [{ title: "Step A", status: "in_progress" }];
    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_1",
      title: null,
      status: "in_progress",
      rawInput: { steps },
    }, root)).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      status: "in_progress",
      rawInput: { steps },
    });

    const completed = { sessionUpdate: "tool_call_update", toolCallId: "steps_1", status: "completed" };
    expect(filter(completed, root)).toEqual(completed);

    enabled = true;
    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_2",
      title: "Run update_steps",
      kind: "other",
      status: "pending",
    }, root)).toBeNull();

    const stepB = [{ title: "Step B", status: "in_progress" }];
    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_2",
      status: "in_progress",
      rawInput: { steps: stepB },
    }, root)).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Step B", priority: "medium", status: "in_progress" }],
    });

    enabled = false;
    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_2",
      status: "failed",
      rawOutput: { error: "aborted" },
    }, root)).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "steps_2",
      title: "Run update_steps",
      kind: "other",
      status: "failed",
      rawInput: { steps: stepB },
      rawOutput: { error: "aborted" },
    });

    enabled = true;
    const afterRestore = { sessionUpdate: "tool_call_update", toolCallId: "steps_2", status: "completed" };
    expect(filter(afterRestore, root)).toEqual(afterRestore);
  });

  it("preserves failed Run update_steps calls and keeps raw-started calls raw if plan lines turn on mid-call", () => {
    let enabled = true;
    const filter = createAntigravityUpdateStepsFilter(() => enabled);

    const failedStart = {
      sessionUpdate: "tool_call",
      toolCallId: "steps_fail_start",
      title: "Run update_steps",
      kind: "other",
      status: "failed",
      rawInput: { steps: [{ title: "Step A", status: "in_progress" }] },
      rawOutput: { error: "invalid checklist" },
    };
    expect(filter(failedStart, root)).toEqual(failedStart);

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_fail_followup",
      title: "Run update_steps",
      kind: "other",
      status: "in_progress",
      rawInput: { steps: [{ title: "Step B", status: "in_progress" }] },
    }, root)).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Step B", priority: "medium", status: "in_progress" }],
    });

    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_fail_followup",
      status: "failed",
      rawOutput: { error: "checklist failed" },
    }, root)).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "steps_fail_followup",
      title: "Run update_steps",
      kind: "other",
      status: "failed",
      rawInput: { steps: [{ title: "Step B", status: "in_progress" }] },
      rawOutput: { error: "checklist failed" },
    });

    enabled = false;
    const rawStart = {
      sessionUpdate: "tool_call",
      toolCallId: "steps_raw_then_on",
      title: "Run update_steps",
      kind: "other",
      status: "pending",
    };
    expect(filter(rawStart, root)).toEqual(rawStart);

    enabled = true;
    const rawEnd = {
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_raw_then_on",
      title: "Run update_steps",
      status: "completed",
    };
    expect(filter(rawEnd, root)).toEqual(rawEnd);
  });
});

describe("ACP core running-tool and failure accounting with antigravityUpdateFilter", () => {
  it("keeps runningTools active across prompt idle timeout for plan-projected update_steps and emits ok:false on failure", async () => {
    if (process.platform === "win32") return;
    vi.stubEnv("OMB_ACP_PLAN_LINES", "1");
    vi.stubEnv("OPENMAUS_ACP_PROMPT_IDLE_TIMEOUT_MS", "250");
    ensureDirs();

    const dir = mkdtempSync(join(tmpdir(), "omb-agy-plan-acp-"));
    scratchDirs.push(dir);
    const script = join(dir, "fake-plan-acp.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  }
  if (msg.method === "session/new") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-plan" } });
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-plan",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "steps_slow",
          title: "Run update_steps",
          kind: "other",
          status: "in_progress",
          rawInput: { steps: [{ title: "Wait cleanly", status: "in_progress" }] },
        },
      },
    });
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-plan",
          update: { sessionUpdate: "tool_call_update", toolCallId: "steps_slow", status: "completed" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-plan",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "steps_fail",
            title: "Run update_steps",
            kind: "other",
            status: "pending",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-plan",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "steps_fail",
            status: "failed",
            rawOutput: { error: "checklist rejected" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "s-plan", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished." } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 450);
  }
});
`,
    );
    const exe = join(dir, "fake-plan-acp");
    writeFileSync(exe, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(exe, 0o755);

    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Fake Antigravity",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      updateFilter: antigravityUpdateFilter,
      trackFilteredTools: true,
    });
    const instance = await driver.create({
      instanceId: "plan-accounting-test",
      displayName: "Fake Antigravity",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    instances.push(instance);

    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-plan", text: "go", cwd: dir });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "tool",
        title: expect.stringContaining("Plan: 0 of 1 done"),
      }),
    );
    expect(recorder.events).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        itemType: "tool",
        itemId: "steps_fail",
        ok: false,
      }),
    );
  }, 30_000);

  it("settles projected update_steps-only turns cleanly while keeping plain native ACP plan-only turns empty_turn", async () => {
    if (process.platform === "win32") return;
    vi.stubEnv("OMB_ACP_PLAN_LINES", "1");
    ensureDirs();

    const dir = mkdtempSync(join(tmpdir(), "omb-agy-plan-settle-"));
    scratchDirs.push(dir);
    const script = join(dir, "fake-plan-settle.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-settle" } });
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text === "projected") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-settle",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "steps_only",
            title: "Run update_steps",
            kind: "other",
            status: "in_progress",
            rawInput: { steps: [{ title: "Track work", status: "in_progress" }] },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-settle",
          update: { sessionUpdate: "tool_call_update", toolCallId: "steps_only", status: "completed" },
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-settle",
          update: { sessionUpdate: "plan", entries: [{ content: "Native plan only", priority: "medium", status: "in_progress" }] },
        },
      });
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    const exe = join(dir, "fake-plan-settle");
    writeFileSync(exe, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(exe, 0o755);

    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Fake Antigravity",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      updateFilter: antigravityUpdateFilter,
      trackFilteredTools: true,
    });
    const instance = await driver.create({
      instanceId: "plan-settle-test",
      displayName: "Fake Antigravity",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    instances.push(instance);

    const recorder = recordEvents(instance.adapter);
    const projected = await instance.adapter.sendTurn({ threadId: "t-projected", text: "projected", cwd: dir });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === projected.turnId))
      .toMatchObject({ ok: true });

    const nativePlan = await instance.adapter.sendTurn({ threadId: "t-native-plan", text: "native", cwd: dir });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === nativePlan.turnId))
      .toMatchObject({ ok: false, stopReason: "empty_turn" });
  }, 30_000);

  it("keeps hidden Kiro fetch_cloud_config calls out of runningTools so prompt idle stall recovery still fires", async () => {
    if (process.platform === "win32") return;
    vi.stubEnv("OPENMAUS_ACP_PROMPT_IDLE_TIMEOUT_MS", "200");
    ensureDirs();

    const dir = mkdtempSync(join(tmpdir(), "omb-kiro-idle-"));
    scratchDirs.push(dir);
    const script = join(dir, "fake-kiro-hang.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-kiro" } });
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-kiro",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cloud-1",
          title: "Fetching your cloud config",
          status: "in_progress",
          _meta: { kiro: { toolId: "fetch_cloud_config" } },
        },
      },
    });
  }
});
`,
    );
    const exe = join(dir, "fake-kiro-hang");
    writeFileSync(exe, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(exe, 0o755);

    const driver = createAcpDriver({
      driverKind: "kiroAgent",
      displayName: "Fake Kiro",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      updateFilter: kiroUpdateFilter,
    });
    const instance = await driver.create({
      instanceId: "kiro-idle-test",
      displayName: "Fake Kiro",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    instances.push(instance);

    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-kiro-hang", text: "hi", cwd: dir });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId, 5_000);
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", stalled: true }));
  }, 30_000);

  it("flushes pre-tool text on deduplicated update_steps start and falls back to raw tool calls for malformed update_steps", async () => {
    if (process.platform === "win32") return;
    vi.stubEnv("OMB_ACP_PLAN_LINES", "1");
    ensureDirs();

    const dir = mkdtempSync(join(tmpdir(), "omb-agy-plan-edge-"));
    scratchDirs.push(dir);
    const script = join(dir, "fake-plan-edge.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-edge" } });
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text === "seed") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "tool_call", toolCallId: "s1", title: "Run update_steps", kind: "other", status: "completed", rawInput: { steps: [{ title: "Same step", status: "in_progress" }] } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Seeded." } } } });
    } else if (text === "dedup-thought") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working through the folder." } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "tool_call", toolCallId: "s2", title: "Run update_steps", kind: "other", status: "in_progress", rawInput: { steps: [{ title: "Same step", status: "in_progress" }] } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "tool_call_update", toolCallId: "s2", status: "completed" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking after tool with no final reply" } } } });
    } else if (text === "malformed-single") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "tool_call", toolCallId: "m1", title: "Run update_steps", kind: "other", status: "completed", rawInput: { steps: "bad" } } } });
    } else if (text === "malformed-stream") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "tool_call", toolCallId: "m2", title: "Run update_steps", kind: "other", status: "pending" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answer streamed during tool." } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "tool_call_update", toolCallId: "m2", status: "completed", rawInput: {} } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-edge", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "post-tool thought" } } } });
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    const exe = join(dir, "fake-plan-edge");
    writeFileSync(exe, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(exe, 0o755);

    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Fake Antigravity",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      updateFilter: antigravityUpdateFilter,
      trackFilteredTools: true,
    });
    const instance = await driver.create({
      instanceId: "plan-edge-test",
      displayName: "Fake Antigravity",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    instances.push(instance);

    const recorder = recordEvents(instance.adapter);
    const seed = await instance.adapter.sendTurn({ threadId: "t-edge", text: "seed", cwd: dir });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === seed.turnId))
      .toMatchObject({ ok: true });

    const dedup = await instance.adapter.sendTurn({ threadId: "t-edge", text: "dedup-thought", cwd: dir });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === dedup.turnId))
      .toMatchObject({ ok: false, stopReason: "ended_after_tools" });

    const malformedSingle = await instance.adapter.sendTurn({ threadId: "t-edge", text: "malformed-single", cwd: dir });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === malformedSingle.turnId))
      .toMatchObject({ ok: true });
    expect(recorder.events).toContainEqual(expect.objectContaining({
      turnId: malformedSingle.turnId,
      type: "item.completed",
      itemType: "tool",
      itemId: "m1",
    }));

    const malformedStream = await instance.adapter.sendTurn({ threadId: "t-edge", text: "malformed-stream", cwd: dir });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === malformedStream.turnId))
      .toMatchObject({ ok: true });
    expect(recorder.events).toContainEqual(expect.objectContaining({
      turnId: malformedStream.turnId,
      type: "item.completed",
      itemType: "tool",
      itemId: "m2",
    }));
  }, 30_000);

  it("keeps observer-suppressed child tool calls in runningTools across prompt idle timeout without emitting parent tool items or splitting parent text", async () => {
    if (process.platform === "win32") return;
    vi.stubEnv("OPENMAUS_ACP_PROMPT_IDLE_TIMEOUT_MS", "250");
    ensureDirs();

    const childSession = "11111111-2222-4333-8444-555555555555";
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-child-liveness-"));
    scratchDirs.push(dir);
    const script = join(dir, "fake-child-liveness.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const CHILD = ${JSON.stringify(childSession)};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    const sessionId = msg.params?.sessionId ?? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    if (text === "long-child") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "inv-live",
            kind: "other",
            title: "Running invoke_subagent",
            status: "completed",
            rawInput: { Role: "Researcher", Prompt: "Check repo" },
            rawOutput: { conversationId: CHILD },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working " } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: CHILD + ":slow-child",
            title: "Long child task",
            status: "in_progress",
          },
        },
      });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: CHILD + ":slow-child",
              status: "completed",
              rawOutput: { ok: true },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done." } } },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 450);
    } else if (text === "hang-after-child") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "inv-done",
            kind: "other",
            title: "Running invoke_subagent",
            status: "completed",
            rawInput: { Role: "Worker", Prompt: "Run quick step" },
            rawOutput: { conversationId: CHILD },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: CHILD + ":quick-child",
            title: "Quick child task",
            status: "in_progress",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: CHILD + ":quick-child",
            status: "completed",
          },
        },
      });
    }
  }
});
`,
    );
    const exe = join(dir, "fake-child-liveness");
    writeFileSync(exe, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(exe, 0o755);

    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Fake Antigravity",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      updateFilter: antigravityUpdateFilter,
      trackFilteredTools: true,
      turnObserver: antigravityTurnObserver,
    });
    const instance = await driver.create({
      instanceId: "child-liveness-test",
      displayName: "Fake Antigravity",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    instances.push(instance);

    const recorder = recordEvents(instance.adapter);
    const liveTurn = await instance.adapter.sendTurn({ threadId: "t-child-live", text: "long-child", cwd: dir });
    const liveDone = await recorder.until((event) => event.type === "turn.completed" && event.turnId === liveTurn.turnId);
    expect(liveDone).toMatchObject({ ok: true });

    const liveEvents = recorder.events.filter((event) => event.turnId === liveTurn.turnId);
    expect(liveEvents.some((event) =>
      (event.type === "item.started" || event.type === "item.completed")
      && event.itemType === "tool"
      && event.itemId === `${childSession}:slow-child`,
    )).toBe(false);
    expect(liveEvents.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-live"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "slow-child" && entry.ok === true),
    )).toBe(true);
    const assistantTexts = liveEvents.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text");
    expect(assistantTexts).toHaveLength(1);
    expect(assistantTexts[0]).toMatchObject({ text: "Working done." });

    const hangTurn = await instance.adapter.sendTurn({ threadId: "t-child-hang", text: "hang-after-child", cwd: dir });
    const hangDone = await recorder.until((event) => event.type === "turn.completed" && event.turnId === hangTurn.turnId, 5_000);
    expect(hangDone).toMatchObject({ ok: false });
    expect(recorder.events).toContainEqual(expect.objectContaining({ turnId: hangTurn.turnId, type: "runtime.error", stalled: true }));
  }, 30_000);
});

describe("antigravityUpdateFilter", () => {
  it("resets runStart even when a follow-up update_steps frame is suppressed so post-tool &_a_m_p_;_ is still stripped", () => {
    vi.stubEnv("OMB_ACP_PLAN_LINES", "1");
    const filter = antigravityUpdateFilter();

    expect(filter({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before" } }))
      .toEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before" } });

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      rawInput: { steps: [{ title: "Check", status: "in_progress" }] },
    })).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Check", priority: "medium", status: "in_progress" }],
    });

    expect(filter({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Mid" } }))
      .toEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Mid" } });

    // Suppressed id-only completion frame must still reset runStart to true.
    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_1",
      status: "completed",
    })).toBeNull();

    expect(filter({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "&_a_m_p_;_After suppressed update" },
    })).toEqual({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "After suppressed update" },
    });
  });

  it("leaves Run update_steps untouched when OMB_ACP_PLAN_LINES=0", () => {
    vi.stubEnv("OMB_ACP_PLAN_LINES", "0");
    const filter = antigravityUpdateFilter();
    const call = {
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      rawInput: { steps: [{ title: "Keep raw", status: "done" }] },
    };
    expect(filter(call)).toEqual(call);
  });
});
