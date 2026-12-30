import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "../../contracts.ts";
import type { SessionSlashCommand } from "../../../shared/runtime-events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import { createAcpSessionCommandsTracker, parseAvailableCommandsUpdate, receiveAvailableCommands, sameSessionCommands, type AcpCommandSessionState } from "./session-commands.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

const TEST_SUPPORT: AcpSupport = {
  driverKind: "sessionCommandsTest",
  displayName: "Session Commands Test",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
  defaultCli: "fake-session-commands",
  nativeSource: "test.acp",
  loginNote: "never reached",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};

const TestDriver = createAcpDriver(TEST_SUPPORT);
const ResumeTestDriver = createAcpDriver({
  ...TEST_SUPPORT,
  driverKind: "sessionCommandsResumeTest",
  resumeMethod: "resume",
});

describe("parseAvailableCommandsUpdate", () => {
  it("returns null for unrelated or malformed updates", () => {
    expect(parseAvailableCommandsUpdate(null)).toBeNull();
    expect(parseAvailableCommandsUpdate({ sessionUpdate: "agent_message_chunk" })).toBeNull();
    expect(parseAvailableCommandsUpdate({ sessionUpdate: "available_commands_update", availableCommands: "bad" })).toBeNull();
  });

  it("parses ACP v1 and v2 input hints, null inputs, and strips a single accidental leading slash", () => {
    const parsed = parseAvailableCommandsUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "/plan", description: "  Plan a task \n step by step ", input: { hint: "goal" } },
        { name: "run-workflow", description: "Run workflow", input: { type: "text", hint: " <script> " } },
        { name: "boost", description: "Deep mode", input: null },
        { name: "grill-me", description: "Interview", input: { type: "unknown", hint: "ignored" } },
        { name: "usage" },
      ],
    });
    expect(parsed).toEqual([
      { name: "plan", description: "Plan a task step by step", input: { hint: "goal" } },
      { name: "run-workflow", description: "Run workflow", input: { hint: "<script>" } },
      { name: "boost", description: "Deep mode" },
      { name: "grill-me", description: "Interview" },
      { name: "usage", description: "" },
    ]);
  });

  it("rejects empty, double-slash, whitespace, control-char, $-prefixed, and >128-char names", () => {
    const parsed = parseAvailableCommandsUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "", description: "empty" },
        { name: "/", description: "slash only" },
        { name: "//double", description: "double slash" },
        { name: "has space", description: "space" },
        { name: "tab\there", description: "tab" },
        { name: "ctrl\x07char", description: "ctrl" },
        { name: "$variable", description: "dollar" },
        { name: "a".repeat(129), description: "too long" },
        { name: "a".repeat(128), description: "exact max" },
        { name: "ok_cmd:1", description: "valid" },
      ],
    });
    expect(parsed).toEqual([
      { name: "a".repeat(128), description: "exact max" },
      { name: "ok_cmd:1", description: "valid" },
    ]);
  });

  it("bounds description (<=512), hint (<=256), list length (<=256), and dedupes case-insensitively first-wins", () => {
    const raw = [
      { name: "Plan", description: "D".repeat(600), input: { hint: "H".repeat(300) } },
      { name: "plan", description: "duplicate lower" },
      { name: "PLAN", description: "duplicate upper" },
      ...Array.from({ length: 300 }, (_, i) => ({ name: `cmd-${i}`, description: `desc ${i}` })),
    ];
    const parsed = parseAvailableCommandsUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: raw,
    })!;
    expect(parsed).toHaveLength(256);
    expect(parsed[0]).toEqual({
      name: "Plan",
      description: "D".repeat(512),
      input: { hint: "H".repeat(256) },
    });
    expect(parsed.some((c) => c.name === "plan" || c.name === "PLAN")).toBe(false);
  });
});

describe("receiveAvailableCommands", () => {
  it("guards mismatched sessionId when session.sessionId is set, allows before sessionId is known", () => {
    const emitted: SessionSlashCommand[][] = [];
    const session: { sessionId: string | null; commands?: ReadonlySet<string>; availableCommands?: readonly SessionSlashCommand[] } = {
      sessionId: null,
    };
    const update = {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "boost", description: "Deep thinking" }],
    };
    expect(receiveAvailableCommands(session, "s-1", update, (cmds) => emitted.push(cmds))).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(session.commands?.has("boost")).toBe(true);

    session.sessionId = "s-1";
    const otherUpdate = {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "other", description: "Wrong session" }],
    };
    expect(receiveAvailableCommands(session, "s-2", otherUpdate, (cmds) => emitted.push(cmds))).toBe(false);
    expect(emitted).toHaveLength(1);
    expect(session.commands?.has("boost")).toBe(true);
    expect(session.commands?.has("other")).toBe(false);
  });

  it("emits only when normalized list changes and supports empty clear", () => {
    const emitted: SessionSlashCommand[][] = [];
    const session: { sessionId: string | null; commands?: ReadonlySet<string>; availableCommands?: readonly SessionSlashCommand[] } = {
      sessionId: "s-1",
    };
    const update = {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "steer", description: "Steer turn" }],
    };
    receiveAvailableCommands(session, "s-1", update, (cmds) => emitted.push(cmds));
    receiveAvailableCommands(session, "s-1", update, (cmds) => emitted.push(cmds));
    expect(emitted).toHaveLength(1);
    expect(sameSessionCommands(session.availableCommands, [{ name: "steer", description: "Steer turn" }])).toBe(true);

    const clear = { sessionUpdate: "available_commands_update", availableCommands: [] };
    receiveAvailableCommands(session, "s-1", clear, (cmds) => emitted.push(cmds));
    receiveAvailableCommands(session, "s-1", clear, (cmds) => emitted.push(cmds));
    expect(emitted).toEqual([[{ name: "steer", description: "Steer turn" }], []]);
    expect(session.commands?.size).toBe(0);
  });

  it("preserves all advertised steering command names beyond the 256-entry menu cap", () => {
    const emitted: SessionSlashCommand[][] = [];
    const session: { sessionId: string | null; commands?: ReadonlySet<string>; availableCommands?: readonly SessionSlashCommand[] } = {
      sessionId: "s-1",
    };
    const availableCommands = [
      ...Array.from({ length: 259 }, (_, i) => ({ name: `cmd-${i}`, description: `Command ${i}` })),
      { name: "steer", description: "Steer running turn" },
    ];
    expect(receiveAvailableCommands(
      session,
      "s-1",
      { sessionUpdate: "available_commands_update", availableCommands },
      (cmds) => emitted.push(cmds),
    )).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toHaveLength(256);
    expect(session.commands?.size).toBe(260);
    expect(session.commands?.has("steer")).toBe(true);
  });
});

describe("ACP driver session.commands over fake-acp-cli", () => {
  let scratch: string;
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const savedEnv = new Map<string, string | undefined>();
  const setEnv = (key: string, value: string | undefined) => {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "omb-acp-cmds-"));
  });

  afterEach(async () => {
    await instance?.dispose();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    savedEnv.clear();
    removeTempDir(scratch);
  });

  async function create(driver = TestDriver) {
    instance = await driver.create({
      instanceId: "acp-cmds-test",
      displayName: "Session Commands Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  }

  it("emits session.commands on session/new (preserving across session.started) and clears on sessionReset", async () => {
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify([
      { name: "boost", description: "Deep reasoning", input: { type: "text", hint: "task" } },
      { name: "/run-workflow", description: "Run workflow", input: { hint: "script" } },
    ]));
    await create();

    const first = await instance.adapter.sendTurn({ threadId: "t-cmds", text: "hello" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);

    const cmdEvents = recorder.events.filter((e) => e.type === "session.commands");
    expect(cmdEvents).toHaveLength(1);
    expect(cmdEvents[0]).toMatchObject({
      type: "session.commands",
      threadId: "t-cmds",
      commands: [
        { name: "boost", description: "Deep reasoning", input: { hint: "task" } },
        { name: "run-workflow", description: "Run workflow", input: { hint: "script" } },
      ],
    });
    const startedIdx = recorder.events.findIndex((e) => e.type === "session.started");
    expect(startedIdx).toBeGreaterThan(-1);

    // Reset with empty commands clears previous commands.
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify([]));
    const second = await instance.adapter.sendTurn({ threadId: "t-cmds", text: "fresh", sessionReset: true });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    const allCmdEvents = recorder.events.filter((e) => e.type === "session.commands");
    expect(allCmdEvents.at(-1)).toMatchObject({ type: "session.commands", threadId: "t-cmds", commands: [] });
  });

  it("emits session.commands on session/load and skips _meta.isReplay updates", async () => {
    const rpcFile = join(scratch, "rpc-load.json");
    const updatesFile = join(scratch, "updates.json");
    writeFileSync(updatesFile, JSON.stringify([
      {
        _meta: { isReplay: true },
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "replayed-stale", description: "Should be ignored" }],
        },
      },
    ]));
    setEnv("FAKE_ACP_AGENT_NAME", "test-agent");
    setEnv("FAKE_ACP_RPC_DUMP", rpcFile);
    setEnv("FAKE_ACP_UPDATES_FILE", updatesFile);
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify([
      { name: "teamwork", description: "Multi-agent run" },
    ]));
    await create();

    const loaded = await instance.adapter.sendTurn({
      threadId: "t-load",
      text: "continue",
      resumeCursor: "existing-session",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === loaded.turnId);

    const rpcs = JSON.parse(readFileSync(rpcFile, "utf8")) as string[];
    expect(rpcs).toContain("session/load");
    const cmdEvents = recorder.events.filter((e) => e.type === "session.commands");
    expect(cmdEvents).toContainEqual(
      expect.objectContaining({
        type: "session.commands",
        threadId: "t-load",
        commands: [{ name: "teamwork", description: "Multi-agent run" }],
      }),
    );
    expect(cmdEvents.some((e) => e.type === "session.commands" && e.commands.some((c) => c.name === "replayed-stale"))).toBe(false);
  });

  it("emits session.commands on session/resume", async () => {
    const rpcFile = join(scratch, "rpc-resume.json");
    setEnv("FAKE_ACP_AGENT_NAME", "test-agent");
    setEnv("FAKE_ACP_RPC_DUMP", rpcFile);
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify([
      { name: "grill-me", description: "Interactive design interview", input: { type: "text", hint: "topic" } },
    ]));
    await create(ResumeTestDriver);

    const resumed = await instance.adapter.sendTurn({
      threadId: "t-resume",
      text: "continue",
      resumeCursor: "existing-session",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === resumed.turnId);

    const rpcs = JSON.parse(readFileSync(rpcFile, "utf8")) as string[];
    expect(rpcs).toContain("session/resume");
    expect(recorder.events.filter((e) => e.type === "session.commands")).toContainEqual(
      expect.objectContaining({
        type: "session.commands",
        threadId: "t-resume",
        commands: [{ name: "grill-me", description: "Interactive design interview", input: { hint: "topic" } }],
      }),
    );
  });

  it("preserves hermes-steer command advertisement when FAKE_ACP_AVAILABLE_COMMANDS is unset", async () => {
    setEnv("FAKE_ACP_MODE", "hermes-steer");
    setEnv("FAKE_ACP_HERMES_COMMANDS", "help,steer,queue");
    await create();

    const turn = await instance.adapter.sendTurn({ threadId: "t-hermes", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turn.turnId);

    expect(recorder.events.filter((e) => e.type === "session.commands")).toContainEqual(
      expect.objectContaining({
        type: "session.commands",
        threadId: "t-hermes",
        commands: [
          { name: "help", description: "help" },
          { name: "steer", description: "steer" },
          { name: "queue", description: "queue" },
        ],
      }),
    );
  });

  it("clears stale commands on contract replacement when the replacement session advertises none", async () => {
    const dirA = join(scratch, "dir-a");
    const dirB = join(scratch, "dir-b");
    mkdirSync(dirA);
    mkdirSync(dirB);
    const countFile = join(scratch, "launches-contract");
    setEnv("FAKE_ACP_LAUNCH_COUNT_FILE", countFile);
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify([
      { name: "boost", description: "Deep reasoning" },
    ]));
    await create();

    const first = await instance.adapter.sendTurn({ threadId: "t-contract", text: "one", cwd: dirA });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    expect(recorder.events.filter((e) => e.type === "session.commands")).toHaveLength(1);

    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", undefined);
    const second = await instance.adapter.sendTurn({ threadId: "t-contract", text: "two", cwd: dirB });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(2);
    const cmdEvents = recorder.events.filter((e) => e.type === "session.commands");
    expect(cmdEvents).toHaveLength(2);
    expect(cmdEvents[1]).toMatchObject({ type: "session.commands", threadId: "t-contract", commands: [] });
  });

  it("preserves commands across an ordinary idle close when the resumed session advertises none", async () => {
    const countFile = join(scratch, "launches-idle");
    setEnv("OMB_ACP_SESSION_IDLE_MIN_MS", "10000");
    setEnv("OMB_ACP_SESSION_IDLE_MS", "10000");
    setEnv("FAKE_ACP_LAUNCH_COUNT_FILE", countFile);
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify([
      { name: "boost", description: "Deep reasoning" },
    ]));

    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    try {
      await create();
      const first = await instance.adapter.sendTurn({ threadId: "t-idle-cmds", text: "one" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }

    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(1);
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", undefined);
    const second = await instance.adapter.sendTurn({
      threadId: "t-idle-cmds",
      text: "two",
      resumeCursor: "fake-acp-session",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(2);
    const cmdEvents = recorder.events.filter((e) => e.type === "session.commands");
    expect(cmdEvents).toHaveLength(1);
    expect(cmdEvents[0]).toMatchObject({
      type: "session.commands",
      threadId: "t-idle-cmds",
      commands: [{ name: "boost", description: "Deep reasoning" }],
    });
  }, 30_000);

  it("clears stale commands when the child exits unexpectedly between turns and the replacement advertises none", async () => {
    const countFile = join(scratch, "launches-exit");
    const rpcAppendFile = join(scratch, "rpc-exit.jsonl");
    setEnv("FAKE_ACP_LAUNCH_COUNT_FILE", countFile);
    setEnv("FAKE_ACP_RPC_APPEND_FILE", rpcAppendFile);
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify([
      { name: "boost", description: "Deep reasoning" },
    ]));
    await create();

    const first = await instance.adapter.sendTurn({ threadId: "t-exit-cmds", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    expect(recorder.events.filter((e) => e.type === "session.commands")).toHaveLength(1);

    const firstPid = (JSON.parse(readFileSync(rpcAppendFile, "utf8").trim().split("\n")[0]!) as { pid: number }).pid;
    process.kill(firstPid, "SIGKILL");
    await recorder.until((e) => e.type === "session.commands" && e.threadId === "t-exit-cmds" && e.commands.length === 0);

    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", undefined);
    const second = await instance.adapter.sendTurn({ threadId: "t-exit-cmds", text: "two" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(2);
    const cmdEvents = recorder.events.filter((e) => e.type === "session.commands");
    expect(cmdEvents).toHaveLength(2);
    expect(cmdEvents[1]).toMatchObject({ type: "session.commands", threadId: "t-exit-cmds", commands: [] });
  }, 30_000);

  it("clears stale commands after idle close when session/resume is refused and falls back to a silent session/new", async () => {
    const countFile = join(scratch, "launches-refused-resume");
    const rpcFile = join(scratch, "rpc-refused-resume.json");
    setEnv("OMB_ACP_SESSION_IDLE_MIN_MS", "10000");
    setEnv("OMB_ACP_SESSION_IDLE_MS", "10000");
    setEnv("FAKE_ACP_LAUNCH_COUNT_FILE", countFile);
    setEnv("FAKE_ACP_RPC_DUMP", rpcFile);
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify([
      { name: "boost", description: "Deep reasoning" },
    ]));

    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    try {
      await create(ResumeTestDriver);
      const first = await instance.adapter.sendTurn({ threadId: "t-refused-resume", text: "one" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }

    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(1);
    expect(recorder.events.filter((e) => e.type === "session.commands")).toHaveLength(1);

    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", undefined);
    setEnv("FAKE_ACP_LOAD_ERROR", JSON.stringify({
      code: -32602,
      message: 'Invalid params: Session "fake-acp-session" not found',
    }));
    const second = await instance.adapter.sendTurn({
      threadId: "t-refused-resume",
      text: "two",
      resumeCursor: "fake-acp-session",
      recoveryText: "User: one\nAssistant: ok",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(2);
    const rpcs = JSON.parse(readFileSync(rpcFile, "utf8")) as string[];
    expect(rpcs).toContain("session/resume");
    expect(rpcs).toContain("session/new");
    const cmdEvents = recorder.events.filter((e) => e.type === "session.commands");
    expect(cmdEvents).toHaveLength(2);
    expect(cmdEvents[1]).toMatchObject({ type: "session.commands", threadId: "t-refused-resume", commands: [] });
  }, 30_000);

  it("re-emits an identical command list when refused session/resume falls back to session/new on a reused session", async () => {
    const countFile = join(scratch, "launches-reused-same");
    const rpcFile = join(scratch, "rpc-reused-same.json");
    const commands = [{ name: "boost", description: "Deep reasoning" }];
    setEnv("FAKE_ACP_LAUNCH_COUNT_FILE", countFile);
    setEnv("FAKE_ACP_RPC_DUMP", rpcFile);
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify(commands));
    setEnv("FAKE_ACP_LOAD_ERROR", JSON.stringify({
      code: -32602,
      message: 'Invalid params: Session "missing-cursor" not found',
    }));
    await create(ResumeTestDriver);

    const first = await instance.adapter.sendTurn({ threadId: "t-reused-same", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(1);

    const second = await instance.adapter.sendTurn({
      threadId: "t-reused-same",
      text: "two",
      resumeCursor: "missing-cursor",
      recoveryText: "User: one\nAssistant: ok",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(1);
    const rpcs = JSON.parse(readFileSync(rpcFile, "utf8")) as string[];
    expect(rpcs).toContain("session/resume");
    expect(rpcs.filter((method) => method === "session/new")).toHaveLength(2);
    const cmdEvents = recorder.events.filter((e) => e.type === "session.commands" && e.threadId === "t-reused-same");
    expect(cmdEvents.map((e) => (e.type === "session.commands" ? e.commands : null))).toEqual([
      commands,
      [],
      commands,
    ]);
  }, 30_000);

  it("emits a changed command list after idle close when refused session/resume falls back to session/new", async () => {
    const countFile = join(scratch, "launches-refused-changed");
    const rpcFile = join(scratch, "rpc-refused-changed.json");
    setEnv("OMB_ACP_SESSION_IDLE_MIN_MS", "10000");
    setEnv("OMB_ACP_SESSION_IDLE_MS", "10000");
    setEnv("FAKE_ACP_LAUNCH_COUNT_FILE", countFile);
    setEnv("FAKE_ACP_RPC_DUMP", rpcFile);
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify([
      { name: "boost", description: "Deep reasoning" },
    ]));

    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    try {
      await create(ResumeTestDriver);
      const first = await instance.adapter.sendTurn({ threadId: "t-refused-changed", text: "one" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }

    const updated = [{ name: "plan", description: "Plan steps" }];
    setEnv("FAKE_ACP_AVAILABLE_COMMANDS", JSON.stringify(updated));
    setEnv("FAKE_ACP_LOAD_ERROR", JSON.stringify({
      code: -32602,
      message: 'Invalid params: Session "fake-acp-session" not found',
    }));
    const second = await instance.adapter.sendTurn({
      threadId: "t-refused-changed",
      text: "two",
      resumeCursor: "fake-acp-session",
      recoveryText: "User: one\nAssistant: ok",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(2);
    const rpcs = JSON.parse(readFileSync(rpcFile, "utf8")) as string[];
    expect(rpcs).toContain("session/resume");
    expect(rpcs).toContain("session/new");
    const cmdEvents = recorder.events.filter((e) => e.type === "session.commands" && e.threadId === "t-refused-changed");
    expect(cmdEvents.map((e) => (e.type === "session.commands" ? e.commands : null))).toEqual([
      [{ name: "boost", description: "Deep reasoning" }],
      [],
      updated,
    ]);
  }, 30_000);
});

describe("createAcpSessionCommandsTracker", () => {
  it("resets cached commands on a reused session so identical and changed re-advertisements both emit", () => {
    const emitted: Array<{ threadId: string; commands: SessionSlashCommand[]; turnId?: string }> = [];
    const tracker = createAcpSessionCommandsTracker((threadId, commands, turnId) => {
      emitted.push({ threadId, commands, turnId });
    });
    const session: AcpCommandSessionState = { sessionId: "s-1" };
    const boostUpdate = {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "boost", description: "Deep reasoning" }],
    };

    expect(tracker.receive("t-1", session, "s-1", boostUpdate, "turn-1")).toBe(true);
    expect(session.commands?.has("boost")).toBe(true);

    tracker.clear("t-1", "turn-2", { session });
    expect(session.availableCommands).toBeUndefined();
    expect(session.commands).toBeUndefined();

    session.sessionId = "s-2";
    expect(tracker.receive("t-1", session, "s-2", boostUpdate, "turn-2")).toBe(true);
    expect(session.commands?.has("boost")).toBe(true);

    tracker.clear("t-1", "turn-3", { session });
    session.sessionId = "s-3";
    const planUpdate = {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "plan", description: "Plan steps" }],
    };
    expect(tracker.receive("t-1", session, "s-3", planUpdate, "turn-3")).toBe(true);
    expect(session.commands?.has("boost")).toBe(false);
    expect(session.commands?.has("plan")).toBe(true);

    expect(emitted).toEqual([
      { threadId: "t-1", commands: [{ name: "boost", description: "Deep reasoning" }], turnId: "turn-1" },
      { threadId: "t-1", commands: [], turnId: "turn-2" },
      { threadId: "t-1", commands: [{ name: "boost", description: "Deep reasoning" }], turnId: "turn-2" },
      { threadId: "t-1", commands: [], turnId: "turn-3" },
      { threadId: "t-1", commands: [{ name: "plan", description: "Plan steps" }], turnId: "turn-3" },
    ]);
  });
});
