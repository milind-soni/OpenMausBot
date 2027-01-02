import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_QUESTION_TEXT } from "../../shared/ask-question.ts";
import { COMMAND_SUMMARY_MAX } from "../tool-summary.ts";
import { mask } from "../redact.ts";
import { DATA_DIR, ensureDirs, NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import type { ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { publishedMessages, replyProblems } from "../harness/text-items.testkit.ts";
import { caseTokens, LIVE_REPLY_CASES, liveReplyScripts } from "../testing/live-reply-cases.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { encodeInjectId, localHost } from "./local-inject.ts";
import { piSessionDir } from "./pi-session.ts";
import { buildMcpServers } from "./pi-mcp-servers.ts";
import { createPiCommandCache } from "./pi-commands.ts";
import { agentsStartupMs } from "./chat-mcp-tools.ts";
import { toolReceipt } from "../host/result-check.ts";
import {
  applyPiLocalCatalog,
  decodePiFrame,
  ensurePiInjectModel,
  fetchPiModels,
  parsePiCatalog,
  PiDriver,
  PiRpcChunks,
  piLineReader,
  piThinkingLevel,
  preferPiInjectRows,
  splitPiModel,
  updatePiModelCatalog,
} from "./pi.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-pi-cli.ts");
const MODELS_LINE =
  '{"type":"response","command":"get_available_models","success":true,"data":{"models":[{"provider":"ollama-cloud","id":"glm-5.2","name":"glm-5.2"},{"provider":"openai","id":"gpt-4o","name":"GPT-4o"}]}}';

describe("parsePiCatalog", () => {
  it("turns a get_available_models response into custom composite-id options", () => {
    const catalog = parsePiCatalog(MODELS_LINE + "\n");
    expect(catalog.default).toBe("ollama-cloud/glm-5.2");
    expect(catalog.options).toEqual([
      { id: "ollama-cloud/glm-5.2", label: "glm-5.2", custom: true, provider: "ollama-cloud" },
      { id: "openai/gpt-4o", label: "GPT-4o", custom: true, provider: "openai" },
    ]);
  });

  it("uses the fallback default when the response omits one and a settings file is absent", () => {
    const catalog = parsePiCatalog(MODELS_LINE + "\n", "openai/gpt-4o");
    expect(catalog.default).toBe("openai/gpt-4o");
  });

  it("reports the provider so BYOK duplicates of one model stay distinguishable", () => {
    const line =
      '{"type":"response","command":"get_available_models","success":true,"data":{"models":[' +
      '{"provider":"zai","id":"glm-5.3","name":"GLM-5.3"},' +
      '{"provider":"nous","id":"glm-5.3","name":"GLM-5.3"}]}}\n';
    const catalog = parsePiCatalog(line);
    expect(catalog.options.map((o) => [o.id, o.provider])).toEqual([
      ["zai/glm-5.3", "zai"],
      ["nous/glm-5.3", "nous"],
    ]);
  });

  it("keeps an empty catalog when the probe fails or reports no models", () => {
    expect(parsePiCatalog("not json\n")).toEqual({ default: "", options: [] });
    expect(parsePiCatalog('{"type":"response","command":"get_available_models","success":false}\n')).toEqual({
      default: "",
      options: [],
    });
    expect(
      parsePiCatalog('{"type":"response","command":"get_available_models","success":true,"data":{"models":[]}}\n'),
    ).toEqual({ default: "", options: [] });
  });

  it("keeps a listed model's context window and drops a non-positive one", () => {
    const line =
      '{"type":"response","command":"get_available_models","success":true,"data":{"models":[' +
      '{"provider":"ollama-cloud","id":"glm-5.2","name":"glm-5.2","contextWindow":131072},' +
      '{"provider":"openai","id":"gpt-4o","name":"GPT-4o","contextWindow":0}]}}\n';
    const catalog = parsePiCatalog(line);
    expect(catalog.options[0]).toMatchObject({ id: "ollama-cloud/glm-5.2", contextWindow: 131072 });
    expect(catalog.options[1]).not.toHaveProperty("contextWindow");
  });

  it("ignores non-response lines (pi emits TUI bookkeeping on stdout too)", () => {
    const stdout =
      '{"type":"extension_ui_request","id":"x","method":"setStatus","statusKey":"loops"}\n' + MODELS_LINE + "\n";
    const catalog = parsePiCatalog(stdout);
    expect(catalog.options).toHaveLength(2);
  });
});

describe("PiRpcChunks", () => {
  const split = (json: string, at: number, chunkId = "c1") => {
    const bytes = Buffer.from(json, "utf8");
    const data = (start: number, end: number) => bytes.subarray(start, end).toString("base64");
    return [
      { type: "rpc_chunk", chunkId, index: 0, count: 2, byteLength: bytes.length, data: data(0, at) },
      { type: "rpc_chunk", chunkId, index: 1, count: 2, byteLength: bytes.length, data: data(at, bytes.length) },
    ];
  };

  it("reassembles a split frame and passes plain frames through", () => {
    const chunks = new PiRpcChunks();
    const json = JSON.stringify({ type: "turn_end", usage: { input: 1, output: 2 } });
    const [head, tail] = split(json, 7);
    expect(decodePiFrame(JSON.stringify(head), chunks)).toBeNull();
    expect(decodePiFrame(JSON.stringify(tail), chunks)).toEqual({ type: "turn_end", usage: { input: 1, output: 2 } });
    expect(decodePiFrame(JSON.stringify({ type: "agent_end" }), chunks)).toEqual({ type: "agent_end" });
  });

  it.each([
    ["a mismatched count", { count: 3 }],
    ["a mismatched byteLength", { byteLength: 1 }],
    ["a skipped index", { index: 2 }],
  ])("drops the sequence on %s and recovers on the next one", (_label, overrides) => {
    const chunks = new PiRpcChunks();
    const json = JSON.stringify({ type: "turn_end" });
    const [head, tail] = split(json, 4);
    expect(decodePiFrame(JSON.stringify(head), chunks)).toBeNull();
    expect(decodePiFrame(JSON.stringify({ ...tail, ...overrides }), chunks)).toBeNull();
    const [head2, tail2] = split(json, 4, "c2");
    expect(decodePiFrame(JSON.stringify(head2), chunks)).toBeNull();
    expect(decodePiFrame(JSON.stringify(tail2), chunks)).toEqual({ type: "turn_end" });
  });

  it("ignores single-chunk, incomplete and non-JSON frames", () => {
    const chunks = new PiRpcChunks();
    expect(decodePiFrame(JSON.stringify({ type: "rpc_chunk", chunkId: "c", index: 0, count: 1, byteLength: 2, data: "e30=" }), chunks)).toBeNull();
    expect(decodePiFrame(JSON.stringify({ type: "rpc_chunk", chunkId: "c", index: 0, count: 2, byteLength: 2 }), chunks)).toBeNull();
    expect(decodePiFrame("not json", chunks)).toBeNull();
  });

  it("does not return a frame whose reassembled bytes are not JSON", () => {
    const chunks = new PiRpcChunks();
    const [head, tail] = split("not json at all", 4);
    expect(decodePiFrame(JSON.stringify(head), chunks)).toBeNull();
    expect(decodePiFrame(JSON.stringify(tail), chunks)).toBeNull();
  });

  it("rejects empty, oversized and too-many pieces without keeping the sequence", () => {
    const piece = (overrides: Record<string, unknown>) =>
      JSON.stringify({ type: "rpc_chunk", chunkId: "c", index: 0, count: 2, byteLength: 2, data: "e30=", ...overrides });
    const oversized = "A".repeat(Math.ceil(PiRpcChunks.MAX_PIECE_BYTES / 3) * 4 + 4);
    for (const overrides of [{ data: "" }, { data: "=" }, { data: oversized }, { count: PiRpcChunks.MAX_COUNT + 1 }]) {
      const chunks = new PiRpcChunks();
      expect(decodePiFrame(piece(overrides), chunks)).toBeNull();
      expect(decodePiFrame(piece({ ...overrides, index: 1, data: "e30=" }), chunks)).toBeNull();
    }
  });
});

describe("piLineReader", () => {
  it("drops a line longer than the frame cap and resumes at the next newline", () => {
    const lines: string[] = [];
    const read = piLineReader((line) => void lines.push(line));
    read('{"a":1}\n');
    read("x".repeat(PiRpcChunks.MAX_BYTES + 1));
    read('{"type":"forged"}\n\n{"b":2}\n');
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
  });
});

describe("buildMcpServers", () => {
  it("mounts a selected custom mail server without unrelated built-ins", () => {
    const servers = buildMcpServers({ threadId: "selected", text: "Read mail", toolScope: { allow: ["mcp:mail:*"] }, integrations: {
      agents: { command: "node", args: ["agents"], env: {} },
      localComputer: { command: "node", args: ["computer"], env: {} },
      custom: { mail: { command: "node", args: ["mail"], env: { SYNTHETIC: "1" } } },
    } });
    expect(Object.keys(servers ?? {})).toEqual(["mail"]);
    expect(servers?.mail).toMatchObject({ scope: "custom" });
  });

  it("rejects malformed policy and mounts nothing for native-only selection", () => {
    expect(() => buildMcpServers({ threadId: "bad", text: "Stop", toolScope: { allow: null } as never })).toThrow(/tool selection/i);
    expect(buildMcpServers({ threadId: "native", text: "Draft", toolScope: { allow: ["native:read", "native:write"] }, integrations: { agents: { command: "node", args: [], env: {} } } })).toBeNull();
  });
  it("gates a URL server that has its own result limit, and only that one", () => {
    const url = { type: "http" as const, url: "https://mcp.example.test/mcp", headers: {} };
    const servers = buildMcpServers({ threadId: "t", text: "hi", integrations: {
      custom: { motion: { ...url }, shop: { ...url } },
      customResultBudgets: { motion: 40_000 },
    } }) as Record<string, { args: string[]; env: Record<string, string> }>;
    expect(servers.motion.env.OMB_GATE_BUDGET).toBe("40000");
    expect(servers.motion.args[0]).toContain("mcp-gate");
    expect(servers.shop.env).not.toHaveProperty("OMB_GATE_BUDGET");
    expect(servers.shop.args[0]).toContain("mcp-remote-proxy");
  });

  it("returns null when there are no integrations", () => {
    expect(buildMcpServers({ threadId: "t", text: "hi" })).toBeNull();
  });

  it("passes composio/agents/phone through as stdio servers", () => {
    const servers = buildMcpServers({
      threadId: "t",
      text: "hi",
      integrations: {
        composio: { command: "node", args: ["c"], env: { A: "1" } },
        agents: { command: "node", args: ["a"], env: { B: "2" } },
        phone: { command: "node", args: ["p"], env: {} },
      },
    });
    expect(servers).toEqual({
      composio: { command: "node", args: ["c"], env: { A: "1" } },
      agents: { command: "node", args: ["a"], env: { B: "2" }, startupMs: agentsStartupMs() },
      phone: { command: "node", args: ["p"], env: {} },
    });
  });

  it("passes a local computer (Cua/VPS) through as a direct stdio server", () => {
    const servers = buildMcpServers({
      threadId: "t",
      text: "hi",
      integrations: {
        localComputer: { command: "node", args: ["mcp"], env: { X: "y" } },
      },
    });
    expect(servers?.computer).toEqual({ command: "node", args: ["mcp"], env: { X: "y" } });
  });

  it("searches a URL server's catalog through the remote proxy, behind the gate when selected", () => {
    const whop = { type: "http" as const, url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer disposable-pi-token" } };
    const servers = buildMcpServers({ threadId: "t", text: "hi", integrations: { custom: { whop, notes: { command: "node", args: ["notes"], env: {} } } } });
    const mounted = servers?.whop as { command: string; args: string[]; env: Record<string, string> };
    expect(mounted).toMatchObject({ command: process.execPath, scope: "custom", directory: true });
    expect(mounted.args[0]).toContain("mcp-remote-proxy");
    expect(JSON.parse(mounted.env.OMB_REMOTE_MCP_DIRECTORY)).toEqual({ name: "whop" });
    expect(JSON.stringify(mounted.args)).not.toContain("disposable-pi-token");
    expect(servers?.notes).not.toHaveProperty("directory");
    const toolScope = { allow: ["mcp:whop:*"], deny: ["mcp:whop:payments_create"] };
    const scoped = buildMcpServers({ threadId: "t", text: "hi", toolScope, integrations: { custom: { whop } } })?.whop as { args: string[]; env: Record<string, string> };
    expect(scoped).toMatchObject({ directory: true });
    expect(scoped.args[0]).toContain("mcp-gate");
    expect(scoped.env.OMB_GATE_DIRECTORY).toBe("1");
    expect(JSON.parse(JSON.parse(scoped.env.OMB_GATE_UPSTREAM).env.OMB_REMOTE_MCP_DIRECTORY)).toEqual({ name: "whop", toolScope });
  });

  it("marks a host computer with scope so the extension gates its tools", () => {
    const servers = buildMcpServers({
      threadId: "t",
      text: "hi",
      integrations: {
        localComputer: { command: "node", args: ["mcp"], env: {}, scope: "local-computer" },
      },
    });
    expect(servers?.computer).toMatchObject({ scope: "local-computer" });
  });
});

describe("PiDriver config + install", () => {
  it("defaults to the `pi` binary", () => {
    expect(PiDriver.decodeConfig({})).toEqual({ cli: "pi", fullAuto: false });
    expect(PiDriver.decodeConfig(undefined)).toEqual({ cli: "pi", fullAuto: false });
    expect(PiDriver.decodeConfig(null)).toEqual({ cli: "pi", fullAuto: false });
    expect(PiDriver.decodeConfig({ cli: "  " })).toEqual({ cli: "pi", fullAuto: false });
  });

  it("rejects invalid config (throws → shadow snapshot)", () => {
    expect(() => PiDriver.decodeConfig(5)).toThrow(/object/);
    expect(() => PiDriver.decodeConfig({ cli: 5 })).toThrow(/string/);
    expect(() => PiDriver.decodeConfig({ fullAuto: "yes" })).toThrow(/boolean/);
  });

  it("publishes the npm installer on every platform and points docs at pi.dev", () => {
    expect(PiDriver.install).toMatchObject({
      command: {
        darwin: "npm install -g @earendil-works/pi-coding-agent",
        linux: "npm install -g @earendil-works/pi-coding-agent",
        win32: "npm install -g @earendil-works/pi-coding-agent",
      },
      docsUrl: "https://pi.dev",
      needsNode: true,
    });
    expect(PiDriver.metadata).toMatchObject({ displayName: "pi", access: "custom" });
  });
});

describe("PiDriver catalog (fake CLI)", () => {
  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  it("probes the live catalog and flags every option custom", async () => {
    const catalog = await fetchPiModels(FAKE_CLI, { PATH: process.env.PATH ?? "", HOME: join(tmpdir(), "omb-pi-no-settings") });
    expect(catalog.options).toEqual([
      { id: "ollama-cloud/glm-5.2", label: "glm-5.2", custom: true, provider: "ollama-cloud" },
      { id: "openai/gpt-4o", label: "gpt-4o", custom: true, provider: "openai" },
    ]);
    // no ~/.pi/agent/settings.json in the throwaway home → first option wins
    expect(catalog.default).toBe("ollama-cloud/glm-5.2");
  });

  it("keeps an empty catalog when the probe reports no models", async () => {
    const catalog = await fetchPiModels(FAKE_CLI, {
      PATH: process.env.PATH ?? "",
      HOME: join(tmpdir(), "omb-pi-empty"),
      FAKE_PI_MODE: "no-models",
    });
    expect(catalog.options).toEqual([]);
  });

  it("reassembles the chunked catalog from a protocol-v2 runtime", async () => {
    const catalog = await fetchPiModels(FAKE_CLI, {
      PATH: process.env.PATH ?? "",
      HOME: join(tmpdir(), "omb-pi-omp-chunk"),
      FAKE_PI_MODE: "omp-chunk",
    });
    // The runtime stubs the catalog unless protocol 2 was negotiated first, so a catalog pins the order.
    expect(catalog.options).toEqual([
      { id: "ollama-cloud/glm-5.2", label: "glm-5.2", custom: true, provider: "ollama-cloud" },
      { id: "openai/gpt-4o", label: "gpt-4o", custom: true, provider: "openai" },
    ]);
    expect(catalog.default).toBe("ollama-cloud/glm-5.2");
  });

  it("updates pi's catalog only on explicit refresh, then probes it again", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-pi-update-"));
    const dump = join(home, "launches.jsonl");
    const instance = await PiDriver.create({
      instanceId: "pi-refresh",
      displayName: undefined,
      environment: { HOME: home, FAKE_PI_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      const startup = readFileSync(dump, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(startup.some((entry) => entry.argv?.[0] === "update")).toBe(false);

      writeFileSync(dump, "");
      await instance.refreshModels?.();
      const refresh = readFileSync(dump, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(refresh.map((entry) => entry.argv)).toEqual([
        ["update", "--models", "--no-approve"],
        ["--mode", "rpc", "--no-session"],
      ]);
    } finally {
      await instance.dispose();
    }
  });

  it("probes the model list with a Pi login the person makes after the instance started", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-pi-later-login-"));
    const dump = join(home, "launches.jsonl");
    const instance = await PiDriver.create({
      instanceId: "pi-later-login",
      displayName: undefined,
      environment: { HOME: home, FAKE_PI_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      mkdirSync(join(home, ".pi", "agent"), { recursive: true });
      writeFileSync(join(home, ".pi", "agent", "auth.json"), '{"openai":{"type":"api_key","key":"sk-later"}}');
      writeFileSync(dump, "");
      await instance.refreshModels?.();
      const rows = readFileSync(dump, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { agentDir?: string | null });
      const own = rows.at(-1)!.agentDir!;
      expect(own.startsWith(join(DATA_DIR, "providers", "pi-own"))).toBe(true);
      expect(statSync(join(own, "auth.json"), { bigint: true }).ino).toBe(statSync(join(home, ".pi", "agent", "auth.json"), { bigint: true }).ino);
    } finally {
      await instance.dispose();
    }
  });

  it("reports update failure without preventing a cached catalog probe", async () => {
    expect(await updatePiModelCatalog(FAKE_CLI, {
      PATH: process.env.PATH ?? "",
      FAKE_PI_MODE: "update-error",
    })).toBe(false);
    const catalog = await fetchPiModels(FAKE_CLI, {
      PATH: process.env.PATH ?? "",
      HOME: join(tmpdir(), "omb-pi-update-error"),
      FAKE_PI_MODE: "update-error",
    });
    expect(catalog.options).toHaveLength(2);
  });
});

describe("PiDriver turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async (
    mode?: string,
    environment: Record<string, string> = {},
    fullAuto = false,
  ) => {
    instance = await PiDriver.create({
      instanceId: "pi-test",
      displayName: "pi Test",
      environment: { ...environment, ...(mode ? { FAKE_PI_MODE: mode } : {}) },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  it("refuses a restricted turn when the loaded extension has not confirmed enforcement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-missing-scope-"));
    const dump = join(dir, "rpc.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    await expect(instance.adapter.sendTurn({ threadId: "missing-enforcement", text: "Must not reach a provider", toolScope: { allow: [] } })).rejects.toThrow(/tool selection.*enforcement/i);
    const rows = readFileSync(dump, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(rows.some((row) => row.argv?.includes("-e"))).toBe(true);
    expect(rows.find((row) => row.argv?.includes("-e"))?.mcpConfig?.toolScope).toEqual({ allow: [] });
    expect(rows.some((row) => row.prompt !== undefined)).toBe(false);
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
  });

  it("normalizes a full turn into the canonical event sequence", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-happy",
      text: "hi",
      model: "ollama-cloud/glm-5.2",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "content.delta",
      "content.delta",
      "item.completed",
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "piAgent")).toBe(true);

    const session = recorder.events.find((e) => e.type === "session.started")!;
    expect((session as { sessionId: string }).sessionId).toMatch(/pi-session-\d+-\d+\.json$/);

    const text = recorder.events.find(
      (e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text",
    )!;
    expect((text as { text: string }).text).toBe("Hello from pi");

    const done = recorder.events.at(-1)!;
    expect(done).toMatchObject({ type: "turn.completed", ok: true, stopReason: "end_turn", usage: { input: 12, output: 3 } });
    expect(instance.adapter.hasSession("t-happy")).toBe(false);
  });

  describe("pi's own slash commands", () => {
    const COMMANDS = JSON.stringify([
      { name: "deploy", description: "Ship   the\nbranch", source: "extension", sourceInfo: { path: "/ext/deploy.ts" } },
      { name: "review", description: "Review a diff", source: "prompt" },
      { name: "skill:triage", source: "skill" },
      { name: "Deploy", description: "duplicate", source: "extension" },
    ]);
    const listed = [
      { name: "deploy", description: "Ship the branch" },
      { name: "review", description: "Review a diff" },
      { name: "skill:triage", description: "" },
    ];

    const splitTurns = async (environment: Record<string, string>) => {
      const dir = mkdtempSync(join(tmpdir(), "omb-pi-commands-"));
      const dump = join(dir, "dump.jsonl");
      await create(undefined, { FAKE_PI_DUMP: dump, ...environment });
      const threadId = "t-pi-commands-" + randomUUID();
      const prompts = () => readFileSync(dump, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { prompt?: { message?: string } }).filter((row) => row.prompt).map((row) => row.prompt!.message!);
      let cursor: string | undefined;
      const send = async (text: string, systemRoster?: string) => {
        const { turnId } = await instance.adapter.sendTurn({
          threadId, text, system: "Standing rules.\n\nMemory: likes quiet hours.", systemStable: "Standing rules.",
          systemVolatile: "Memory: likes quiet hours.", ...(systemRoster ? { systemRoster } : {}), ...(cursor ? { resumeCursor: cursor } : {}),
        });
        const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        cursor = (recorder.events.find((e) => e.type === "session.started" && e.turnId === turnId) as { sessionId: string }).sessionId;
        return { message: prompts().at(-1)!, done };
      };
      const launches = () => readFileSync(dump, "utf8").split("\n").filter(Boolean).filter((line) => (JSON.parse(line) as { argv?: unknown }).argv).length;
      return { threadId, send, launches, prompts };
    };

    it("lists them for the chat once, cleaned and without duplicates", async () => {
      const { threadId, send } = await splitTurns({ FAKE_PI_COMMANDS: COMMANDS });
      await send("hello");
      await recorder.until((e) => e.type === "session.commands");
      await send("again");
      const shown = recorder.events.filter((e) => e.type === "session.commands");
      expect(shown).toHaveLength(1);
      expect(shown[0]).toMatchObject({ threadId, providerInstanceId: "pi-test", commands: listed });
    });

    it("lists nothing, and keeps the turn's events as they were, when pi has no commands or refuses get_commands", async () => {
      for (const FAKE_PI_COMMANDS of ["[]", "unsupported"]) {
        const { send } = await splitTurns({ FAKE_PI_COMMANDS });
        const { done } = await send("hello");
        expect(done).toMatchObject({ ok: true, stopReason: "end_turn" });
        expect(recorder.events.some((e) => e.type === "session.commands")).toBe(false);
        recorder.stop();
        await instance.dispose();
      }
    });

    it("sends a known /command as typed, and the context and roster notes with the next ordinary turn", async () => {
      const { send } = await splitTurns({ FAKE_PI_COMMANDS: COMMANDS });
      expect((await send("/review the login diff", "Team: Maus")).message).toBe("/review the login diff");
      const context = await send("thanks", "Team: Maus");
      expect(context.message).toContain("Memory: likes quiet hours.");
      expect(context.message.endsWith("thanks")).toBe(true);
      expect((await send("/REVIEW again", "Team: Maus, Scout")).message).toBe("/REVIEW again");
      const roster = await send("and now", "Team: Maus, Scout");
      expect(roster.message).toContain("Team: Maus, Scout");
      expect(roster.message.endsWith("and now")).toBe(true);
    });

    it("ends a turn pi answered as handled by an extension command, and keeps the process for the next turn", async () => {
      const { send, launches } = await splitTurns({ FAKE_PI_COMMANDS: COMMANDS });
      const { message, done } = await send("/deploy staging");
      expect(message).toBe("/deploy staging");
      expect(done).toMatchObject({ ok: true, stopReason: "end_turn" });
      const before = launches();
      const next = await send("hi");
      expect(next.done).toMatchObject({ ok: true, stopReason: "end_turn" });
      expect(launches()).toBe(before);
    });

    it("finds a /command behind recall or unread thread posts via userText and marks the start as slashCommand", async () => {
      const { threadId, send, prompts } = await splitTurns({ FAKE_PI_COMMANDS: COMMANDS });
      await send("hello");
      const cursor = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
      const recalled = "From earlier conversations:\n- the login diff was reviewed last week";
      const unreadPost = "[Thread post from Scout]\nBuild finished.\n\n";
      const started = await instance.adapter.sendTurn({
        threadId,
        text: `${recalled}\n\n${unreadPost}/review the login diff`,
        recalled,
        userText: "/review the login diff",
        system: "Standing rules.\n\nMemory: likes quiet hours.",
        systemStable: "Standing rules.", systemVolatile: "Memory: likes quiet hours.",
        resumeCursor: cursor,
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === started.turnId);
      expect(started.slashCommand).toBe(true);
      expect(prompts().at(-1)).toBe("/review the login diff");

      const ordinary = await instance.adapter.sendTurn({
        threadId,
        text: `${unreadPost}thanks`,
        userText: "thanks",
        system: "Standing rules.\n\nMemory: likes quiet hours.",
        systemStable: "Standing rules.", systemVolatile: "Memory: likes quiet hours.",
        resumeCursor: cursor,
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === ordinary.turnId);
      expect(ordinary.slashCommand).toBeUndefined();
      expect(prompts().at(-1)).toContain("Build finished.");
    });

    it("keeps an unsplit standing prompt in the message, so a /command there goes as before", async () => {
      const dir = mkdtempSync(join(tmpdir(), "omb-pi-commands-unsplit-"));
      const dump = join(dir, "dump.jsonl");
      await create(undefined, { FAKE_PI_DUMP: dump, FAKE_PI_COMMANDS: COMMANDS });
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-pi-unsplit-" + randomUUID(), text: "/review the login diff", system: "Standing rules." });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const sent = readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { prompt?: { message: string } }).filter((row) => row.prompt).map((row) => row.prompt!.message);
      expect(sent).toEqual(["Standing rules.\n\n/review the login diff"]);
    });

    it("keeps listening for commands a process answers after its first turn ended", async () => {
      const { threadId, send } = await splitTurns({ FAKE_PI_COMMANDS: COMMANDS, FAKE_PI_COMMANDS_DELAY_MS: "400" });
      await send("hello");
      await recorder.until((e) => e.type === "session.commands");
      expect(recorder.events.filter((e) => e.type === "session.commands")[0]).toMatchObject({ threadId, commands: listed });
      expect((await send("/review the login diff")).message).toBe("/review the login diff");
    });

    it("clears the listed commands when the conversation's context is reset", async () => {
      const { threadId, send } = await splitTurns({ FAKE_PI_COMMANDS: COMMANDS });
      await send("hello");
      await recorder.until((e) => e.type === "session.commands");
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "fresh", sessionReset: true });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const shown = recorder.events.filter((e) => e.type === "session.commands").map((e) => (e as { commands: unknown[] }).commands.length);
      expect(shown.slice(0, 2)).toEqual([3, 0]);
    });

    it("republishes unchanged commands when the shared store evicted them and clears stale host commands even after local eviction", async () => {
      const cache = createPiCommandCache(2);
      expect(cache.shouldEmit("t1", listed)).toBe(true);
      expect(cache.shouldEmit("t2", listed)).toBe(true);
      // A suppressed revisit of t1 must not reorder eviction ahead of downstream stores: t1 is still evicted on t3, not t2.
      expect(cache.shouldEmit("t1", listed)).toBe(false);
      expect(cache.shouldEmit("t3", listed)).toBe(true);
      expect(cache.shouldEmit("t2", [])).toBe(true);
      expect(cache.shouldEmit("t2", [])).toBe(false);
      // Revisiting evicted t1 emits again; a forced empty clear for a locally evicted thread still emits when host holds stale commands.
      expect(cache.shouldEmit("t1", listed)).toBe(true);
      expect(cache.shouldEmit("t-empty", [], { force: true })).toBe(false);
      expect(cache.shouldEmit("t-stale", [], { clearIfMissing: true })).toBe(true);

      const { threadId, send } = await splitTurns({ FAKE_PI_COMMANDS: COMMANDS });
      await send("hello");
      await recorder.until((e) => e.type === "session.commands");
      expect(recorder.events.filter((e) => e.type === "session.commands")).toHaveLength(1);
      const cursor = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
      const { turnId } = await instance.adapter.sendTurn({
        threadId, text: "after eviction", resumeCursor: cursor, sessionCommandsStored: false,
        system: "Standing rules.\n\nMemory: likes quiet hours.", systemStable: "Standing rules.", systemVolatile: "Memory: likes quiet hours.",
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      await recorder.until((e) => e.type === "session.commands" && e.turnId === turnId);
      expect(recorder.events.filter((e) => e.type === "session.commands")).toHaveLength(2);

      // A prestarted replacement reporting no commands still clears stale host entries when sessionCommandsStored is true.
      recorder.stop();
      await instance.dispose();
      await create(undefined, { FAKE_PI_COMMANDS: "[]" });
      const prestartedThread = "t-pi-prestart-clear-" + randomUUID();
      const baseTurn = {
        threadId: prestartedThread, text: "hi", system: "Standing rules.\n\nMemory: likes quiet hours.",
        systemStable: "Standing rules.", systemVolatile: "Memory: likes quiet hours.",
      };
      expect(await instance.adapter.prestart?.start(baseTurn)).toBe(true);
      const cleared = await instance.adapter.sendTurn({ ...baseTurn, sessionCommandsStored: true });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === cleared.turnId);
      await recorder.until((e) => e.type === "session.commands");
      expect(recorder.events.filter((e) => e.type === "session.commands")).toMatchObject([{ threadId: prestartedThread, commands: [] }]);
    });
  });
  it("reassembles chunked turn frames from a protocol-v2 runtime", async () => {
    await create("omp-chunk");
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-omp-chunk", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    const text = recorder.events.find(
      (e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text",
    )!;
    expect((text as { text: string }).text).toBe("Hello from pi");
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, stopReason: "end_turn" });
  });

  it("sends images as native base64 prompt content without copying bytes into diagnostics", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-image-"));
    const dump = join(dir, "dump.jsonl");
    const imagePath = join(dir, "tiny.png");
    const bytes = Buffer.from("private-image-bytes");
    const base64 = bytes.toString("base64");
    writeFileSync(imagePath, bytes);
    await create(undefined, { FAKE_PI_DUMP: dump });

    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-pi-native-image",
      text: "What is this?",
      images: [{ path: imagePath, mime: "image/png", bytes: bytes.length }],
    });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);

    const rows = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { prompt?: { message?: string; images?: unknown[] } });
    expect(rows.find((row) => row.prompt)?.prompt).toEqual({
      message: "What is this?",
      images: [{ type: "image", data: base64, mimeType: "image/png" }],
    });

    await flushNativeLog("t-pi-native-image");
    const nativeLog = readFileSync(join(NATIVE_DIR, "t-pi-native-image.ndjson"), "utf8");
    expect(nativeLog).not.toContain(base64);
    expect(nativeLog).toContain(`[image data: ${base64.length} base64 chars]`);
  });

  it("resumes a prior pi session using the sessionFile resume cursor", async () => {
    await create();
    const first = await instance.adapter.sendTurn({ threadId: "t-resume", text: "first" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const firstSession = recorder.events.find((e) => e.type === "session.started" && e.turnId === first.turnId) as
      | { sessionId: string }
      | undefined;
    expect(firstSession?.sessionId).toMatch(/pi-session-\d+-\d+\.json$/);

    const second = await instance.adapter.sendTurn({
      threadId: "t-resume",
      text: "second",
      resumeCursor: firstSession!.sessionId,
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const secondSession = recorder.events.find((e) => e.type === "session.started" && e.turnId === second.turnId) as
      | { sessionId: string }
      | undefined;
    expect(secondSession?.sessionId).toBe(firstSession?.sessionId);
  });

  it("starts conversation turns without --no-session and keeps catalog probes ephemeral", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-session-dir-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-pi-session-dir", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const rows = readFileSync(dump, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv?: string[] });
    const probes = rows.filter((row) => row.argv && !row.argv.includes("-e"));
    const turns = rows.filter((row) => row.argv?.includes("-e"));
    expect(probes.some((row) => row.argv!.join(" ") === "--mode rpc --no-session")).toBe(true);
    expect(turns.length).toBeGreaterThan(0);
    for (const row of turns) {
      expect(row.argv).toEqual(["--mode", "rpc", "--session-dir", piSessionDir({ threadId: "t-pi-session-dir" }, "pi-test"), "-e", expect.any(String)]);
      expect(row.argv).not.toContain("--no-session");
    }
    expect(piSessionDir({ threadId: "t-pi-session-dir" }, "pi-test")).toContain(join(DATA_DIR, "pi-sessions", "local"));
  });

  it("reads sessionFile from get_state at launch, then resumes it with --session once the kept process is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-session-state-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump, FAKE_PI_SESSION_FILE_IN_STATE_ONLY: "1" });
    const saved = process.env.OMB_PI_SESSION_KEEP;
    process.env.OMB_PI_SESSION_KEEP = "0";
    try {
      const first = await instance.adapter.sendTurn({ threadId: "t-pi-state-session", text: "first" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      const firstSession = recorder.events.find((e) => e.type === "session.started" && e.turnId === first.turnId) as
        | { sessionId: string }
        | undefined;
      expect(firstSession?.sessionId).toMatch(/pi-session-\d+-\d+\.json$/);

      const second = await instance.adapter.sendTurn({ threadId: "t-pi-state-session", text: "second", resumeCursor: firstSession!.sessionId });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
      const secondSession = recorder.events.find((e) => e.type === "session.started" && e.turnId === second.turnId) as
        | { sessionId: string }
        | undefined;
      expect(secondSession?.sessionId).toBe(firstSession?.sessionId);

      const rpc = readFileSync(dump, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { rpc?: string; sessionPath?: string })
        .filter((row) => row.rpc);
      expect(rpc).toEqual([{ rpc: "launch-session", sessionPath: firstSession?.sessionId }]);
    } finally {
      if (saved === undefined) delete process.env.OMB_PI_SESSION_KEEP;
      else process.env.OMB_PI_SESSION_KEEP = saved;
    }
  });

  it("puts the standing prompt in pi's system prompt and rides the volatile half as notes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-split-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    // Receipts are keyed by thread and session file, so a unique thread keeps the run hermetic.
    const threadId = "t-pi-prompt-split-" + randomUUID();
    const prompts = () =>
      readFileSync(dump, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { prompt?: { message?: string } })
        .filter((row) => row.prompt).map((row) => row.prompt!.message!);
    const send = async (text: string, volatile: string, cursor?: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId,
        text,
        system: "Standing rules.\n\n" + volatile,
        systemStable: "Standing rules.",
        systemVolatile: volatile,
        ...(cursor ? { resumeCursor: cursor } : {}),
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const session = recorder.events.find((e) => e.type === "session.started" && e.turnId === turnId) as { sessionId: string };
      return { message: prompts().at(-1)!, cursor: session.sessionId };
    };

    const first = await send("first", "Memory: likes quiet hours.");
    expect(first.message).toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours." + "\n\nfirst");
    const second = await send("second", "Memory: likes quiet hours.", first.cursor);
    expect(second.message).toBe("second");
    const third = await send("third", "Memory: moved to Toronto.", first.cursor);
    expect(third.message)
      .toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: moved to Toronto.\n\nthird");
  });

  it("re-sends the volatile half after pi compaction summarizes the session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-compaction-"));
    const dump = join(dir, "dump.jsonl");
    await create("compaction", { FAKE_PI_DUMP: dump });
    // Receipts are keyed by thread and session file, so a unique thread keeps the run hermetic.
    const threadId = "t-pi-compaction-" + randomUUID();
    const prompts = () =>
      readFileSync(dump, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { prompt?: { message?: string } })
        .filter((row) => row.prompt).map((row) => row.prompt!.message!);
    const send = async (text: string, cursor?: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId,
        text,
        system: "Standing rules.\n\nMemory: likes quiet hours.",
        systemStable: "Standing rules.",
        systemVolatile: "Memory: likes quiet hours.",
        ...(cursor ? { resumeCursor: cursor } : {}),
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const session = recorder.events.find((e) => e.type === "session.started" && e.turnId === turnId) as { sessionId: string };
      return { message: prompts().at(-1)!, cursor: session.sessionId };
    };

    const first = await send("first");
    expect(first.message).toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours." + "\n\nfirst");
    const second = await send("second", first.cursor);
    expect(second.message).toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours." + "\n\nsecond");
    // Each turn condensed the session once; the chat marks each one.
    const mine = recorder.events.filter((e) => e.threadId === threadId);
    expect(mine.filter((e) => e.type === "context.compacted")).toHaveLength(2);
    // Text streamed before the compaction is saved ahead of the marker, not joined to later text.
    const before = mine.findIndex((e) => e.type === "item.completed" && (e as { text?: string }).text === "before");
    expect(before).toBeGreaterThan(-1);
    expect(before).toBeLessThan(mine.findIndex((e) => e.type === "context.compacted"));
  });

  it("adds no condensed marker when pi's compaction fails or is skipped", async () => {
    await create("compaction", { FAKE_PI_COMPACTION_FAILS_ONLY: "1" });
    const threadId = "t-pi-compaction-fails-" + randomUUID();
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first", system: "Standing rules." });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(recorder.events.filter((e) => e.type === "context.compacted" && e.threadId === threadId)).toHaveLength(0);
  });

  it("keeps pi alive through post-run compaction recovery and re-sends the volatile half", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-compaction-recovery-"));
    const dump = join(dir, "dump.jsonl");
    await create("compaction-recovery", { FAKE_PI_DUMP: dump });
    const threadId = "t-pi-compaction-recovery-" + randomUUID();
    const prompts = () =>
      readFileSync(dump, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { prompt?: { message?: string } })
        .filter((row) => row.prompt).map((row) => row.prompt!.message!);
    const send = async (text: string, cursor?: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId,
        text,
        system: "Standing rules.\n\nMemory: likes quiet hours.",
        systemStable: "Standing rules.",
        systemVolatile: "Memory: likes quiet hours.",
        ...(cursor ? { resumeCursor: cursor } : {}),
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const session = recorder.events.find((e) => e.type === "session.started" && e.turnId === turnId) as { sessionId: string };
      return { message: prompts().at(-1)!, cursor: session.sessionId };
    };

    const first = await send("first");
    expect(first.message).toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours." + "\n\nfirst");
    const second = await send("second", first.cursor);
    expect(second.message).toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours." + "\n\nsecond");
  });

  it("honors upstream willRetry agent_end frames through post-run compaction recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-compaction-recovery-upstream-"));
    const dump = join(dir, "dump.jsonl");
    await create("compaction-recovery-upstream", { FAKE_PI_DUMP: dump });
    const threadId = "t-pi-compaction-recovery-upstream-" + randomUUID();
    const prompts = () =>
      readFileSync(dump, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { prompt?: { message?: string } })
        .filter((row) => row.prompt).map((row) => row.prompt!.message!);
    const send = async (text: string, cursor?: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId,
        text,
        system: "Standing rules.\n\nMemory: likes quiet hours.",
        systemStable: "Standing rules.",
        systemVolatile: "Memory: likes quiet hours.",
        ...(cursor ? { resumeCursor: cursor } : {}),
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const session = recorder.events.find((e) => e.type === "session.started" && e.turnId === turnId) as { sessionId: string };
      return { message: prompts().at(-1)!, cursor: session.sessionId };
    };

    const first = await send("first");
    expect(first.message).toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours." + "\n\nfirst");
    const second = await send("second", first.cursor);
    expect(second.message).toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours." + "\n\nsecond");
  });

  it("re-sends the volatile half after twenty-four bare turns on one kept process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-reanchor-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const threadId = "t-pi-reanchor-" + randomUUID();
    const messages: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 26; i++) {
      const { turnId } = await instance.adapter.sendTurn({
        threadId,
        text: "turn " + i,
        system: "Standing rules.\n\nMemory: likes quiet hours.",
        systemStable: "Standing rules.",
        systemVolatile: "Memory: likes quiet hours.",
        ...(cursor ? { resumeCursor: cursor } : {}),
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const session = recorder.events.find((e) => e.type === "session.started" && e.turnId === turnId) as { sessionId: string };
      cursor ??= session.sessionId;
      const row = readFileSync(dump, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { prompt?: { message?: string } })
        .filter((r) => r.prompt).at(-1);
      messages.push(row!.prompt!.message!);
    }
    const note = "Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours.";
    expect(messages[0]).toBe(note + "\n\nturn 0");
    for (let i = 1; i <= 24; i++) expect(messages[i]).toBe("turn " + i);
    expect(messages[25]).toBe(note + "\n\nturn 25");
    // One process served every turn, with the standing prompt in its system prompt.
    const launches = readFileSync(dump, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { argv?: string[]; systemPrompt?: string | null }).filter((row) => row.argv?.includes("-e"));
    expect(launches.map((row) => row.systemPrompt)).toEqual(["Standing rules."]);
  }, 120_000);

  it("fails the turn and writes no receipt when pi rejects the prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-prompt-reject-"));
    const dump = join(dir, "dump.jsonl");
    await create("prompt-reject", { FAKE_PI_DUMP: dump });
    const threadId = "t-pi-prompt-reject-" + randomUUID();
    const { turnId } = await instance.adapter.sendTurn({
      threadId,
      text: "first",
      system: "Standing rules.\n\nMemory: likes quiet hours.",
      systemStable: "Standing rules.",
      systemVolatile: "Memory: likes quiet hours.",
    });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "failed" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({
      message: "pi prompt failed",
    });
    const rejectedSession = recorder.events.find((event) => event.type === "session.started" && event.turnId === turnId);
    if (rejectedSession?.type !== "session.started") throw new Error("missing rejected session");
    recorder.stop();
    await instance.dispose();
    await create(undefined, { FAKE_PI_DUMP: dump });
    const second = await instance.adapter.sendTurn({
      threadId,
      text: "second",
      system: "Standing rules.\n\nMemory: likes quiet hours.",
      systemStable: "Standing rules.",
      systemVolatile: "Memory: likes quiet hours.",
      resumeCursor: rejectedSession.sessionId,
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const row = readFileSync(dump, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { prompt?: { message?: string } })
      .filter((r) => r.prompt).at(-1);
    expect(row?.prompt?.message).toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours." + "\n\nsecond");
  });

  it("sends the whole prompt in the message when the turn has no split, and nothing in pi's system prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-no-split-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-pi-no-split-" + randomUUID(), text: "bare", system: "Standing rules." });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const rows = readFileSync(dump, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { prompt?: { message?: string }; argv?: string[]; systemPrompt?: string | null });
    expect(rows.find((row) => row.prompt)?.prompt?.message).toBe("Standing rules.\n\nbare");
    expect(rows.find((row) => row.argv?.includes("-e"))?.systemPrompt).toBeNull();
  });

  it("waits for a slow first answer from a new process before it sends the prompt, and says so in the chat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-session-slow-"));
    const dump = join(dir, "dump.jsonl");
    await create("session-slow", { FAKE_PI_DUMP: dump });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const sent = instance.adapter.sendTurn({ threadId: "t-pi-session-slow-" + randomUUID(), text: "hi", model: "openai/gpt-4o" });
      await recorder.until((e) => e.type === "turn.started");
      await vi.advanceTimersByTimeAsync(20_001);
      const { turnId } = await sent;
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true });
      const order = readFileSync(dump, "utf8").split("\n").filter(Boolean)
        .map((line) => Object.keys(JSON.parse(line) as object)[0]).filter((key) => ["sessionReplied", "launchModel", "prompt"].includes(key));
      expect(order).toEqual(["launchModel", "sessionReplied", "prompt"]);
      expect(recorder.events.find((e) => e.type === "runtime.notice" && e.turnId === turnId)).toMatchObject({ message: expect.stringMatching(/Pi is taking longer than usual/) });
    } finally {
      vi.useRealTimers();
      removeTempDir(dir);
    }
  });

  it("stops waiting for the session reply when the turn is stopped, and sends nothing after", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-session-stop-"));
    const dump = join(dir, "dump.jsonl");
    await create("session-slow", { FAKE_PI_DUMP: dump, FAKE_PI_SESSION_DELAY_MS: "60000" });
    const threadId = "t-pi-session-stop-" + randomUUID();
    const sent = instance.adapter.sendTurn({ threadId, text: "hi", model: "openai/gpt-4o" });
    await recorder.until((e) => e.type === "turn.started");
    await instance.adapter.interruptTurn(threadId);
    const { turnId } = await sent;
    expect(recorder.events.find((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ stopReason: "cancelled" });
    const rows = readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as object);
    expect(rows.some((row) => "setModel" in row || "prompt" in row)).toBe(false);
    removeTempDir(dir);
  });

  it("fails promptly when the pi process exits before replying", async () => {
    await create("exit-early");
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-exit", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "failed" });
    expect(instance.adapter.hasSession("t-exit")).toBe(false);
  });

  it("redacts credential-shaped text from the stderr shown when pi exits before replying", async () => {
    const token = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    await create("exit-early", { FAKE_PI_EXIT_STDERR: `Error: request failed with api key ${token} and webhook signing secret whsec_${"A".repeat(32)}\n` });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-exit-redact", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "failed" });
    const error = recorder.events.find((e) => e.type === "runtime.error");
    expect(error?.message).toContain("pi exited before replying");
    expect(error?.message).not.toContain(token);
    expect(error?.message).not.toContain(`whsec_${"A".repeat(32)}`);
  });

  it("fails the turn when omp reports the prompt failed before the agent started", async () => {
    await create("omp-start-fail");
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-omp-start-fail", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "failed" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({
      message: "System prompt changed repeatedly during before_agent_start; original input was not delivered.",
    });
    expect(instance.adapter.hasSession("t-omp-start-fail")).toBe(false);
  });

  it("surfaces a pi turn error instead of reporting an empty success", async () => {
    await create("turn-error");
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-turn-error", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "failed", usage: { input: 0, output: 0 } });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({
      message: "Invalid schema for function 'computer_browser_prepare'",
    });
    expect(instance.adapter.hasSession("t-turn-error")).toBe(false);
  });

  it("advertises images and every harness effort level", async () => {
    await create();
    expect(instance.adapter.capabilities.images).toBe(true);
    expect(instance.adapter.capabilities.effortLevels).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(piThinkingLevel("ultra")).toBe("max");
  });

  it("pins reasoning effort via set_thinking_level after the model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-effort-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-effort",
      text: "hi",
      model: "ollama-cloud/glm-5.2",
      effort: "high",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const levels = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { thinkingLevel?: string })
      .filter((record) => record.thinkingLevel !== undefined)
      .map((record) => record.thinkingLevel!);
    expect(levels).toEqual(["high"]);
  });

  it("maps the none effort to pi's off and sends nothing without effort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-effort-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const none = await instance.adapter.sendTurn({ threadId: "t-none", text: "hi", effort: "none" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === none.turnId);
    const plain = await instance.adapter.sendTurn({ threadId: "t-plain", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === plain.turnId);
    const levels = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { thinkingLevel?: string })
      .filter((record) => record.thinkingLevel !== undefined)
      .map((record) => record.thinkingLevel!);
    expect(levels).toEqual(["off"]);
  });

  it("scrubs provider and workspace credentials from every pi child env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-dump-"));
    const dump = join(dir, "dump.jsonl");
    // The leak path is `...process.env`, not just input.environment.
    const savedBoat = process.env.BOX_TOKEN;
    const savedXai = process.env.XAI_API_KEY;
    process.env.BOX_TOKEN = "boat-secret-value";
    process.env.XAI_API_KEY = "xai-secret-value";
    try {
      await create(undefined, {
        FAKE_PI_DUMP: dump,
        ANTHROPIC_API_KEY: "anthropic-secret-value",
        OPENAI_API_KEY: "openai-secret-value",
      });
      await instance.dispose();
    } finally {
      if (savedBoat === undefined) delete process.env.BOX_TOKEN;
      else process.env.BOX_TOKEN = savedBoat;
      if (savedXai === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = savedXai;
    }

    const rows = readFileSync(dump, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { argv: string[]; envConfigured: string[] });
    expect(rows.some((row) => row.argv.join(" ") === "--mode rpc --no-session")).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.envConfigured).toContain("PATH");
      expect(row.envConfigured).not.toContain("ANTHROPIC_API_KEY");
      expect(row.envConfigured).not.toContain("OPENAI_API_KEY");
      expect(row.envConfigured).not.toContain("XAI_API_KEY");
      expect(row.envConfigured).not.toContain("BOX_TOKEN");
    }
    expect(JSON.stringify(rows)).not.toContain("anthropic-secret-value");
    expect(JSON.stringify(rows)).not.toContain("openai-secret-value");
  });

  it("loads the extension's ask_user on a plain turn unless the tool selection excludes it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-ask-user-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-ask-user", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    await expect(instance.adapter.sendTurn({ threadId: "t-ask-user-scoped", text: "hi", toolScope: { allow: ["native:read"] } })).rejects.toThrow(/enforcement/i);
    const rows = readFileSync(dump, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { argv?: string[]; mcpConfig?: { askUser?: boolean; mcpServers?: object } | null })
      .filter((row) => row.argv?.includes("-e"));
    expect(rows.map((row) => row.mcpConfig?.askUser)).toEqual([true, false]);
    expect(rows[0].mcpConfig?.mcpServers).toEqual({});
    await removeTempDir(dir);
  });

  it("mounts integrations as stdio MCP servers and loads the pi-mcp-extension", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-mcp-dump-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-mcp",
      text: "hi",
      integrations: {
        composio: { command: "node", args: ["connector-proxy.js"], env: { COMPOSIO_KEY: "ck" } },
      },
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    const rows = readFileSync(dump, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { argv: string[]; mcpConfig?: { mcpServers?: Record<string, any> } | null });
    const mcpRow = rows.find((r) => r.mcpConfig != null);
    expect(mcpRow).toBeTruthy();

    const extIndex = mcpRow!.argv.indexOf("-e");
    expect(extIndex).toBeGreaterThanOrEqual(0);
    expect(mcpRow!.argv[extIndex + 1]).toContain("pi-mcp-extension");

    const servers = mcpRow!.mcpConfig!.mcpServers!;
    expect(servers.composio).toMatchObject({ command: "node", args: ["connector-proxy.js"], env: { COMPOSIO_KEY: "ck" } });
  });

  it("reports each assistant call's prompt size, not the run's summed usage", async () => {
    await create("priced", { FAKE_PI_CONTEXT_WINDOW: "200000" });
    await instance.adapter.sendTurn({ threadId: "t-context", text: "run it", model: "ollama-cloud/glm-5.2" });
    await recorder.until((e) => e.type === "turn.completed");

    const updates = recorder.events.filter((event) => event.type === "thread.token-usage.updated");
    expect(updates).toEqual([
      expect.objectContaining({ input: 105, output: 1, cachedInput: 100, contextTokens: 125, contextWindow: 200_000 }),
      expect.objectContaining({ input: 132, output: 2, cachedInput: 120, contextTokens: 132, contextWindow: 200_000 }),
    ]);
    expect(recorder.events.at(-1)).toMatchObject({ usage: { input: 257, output: 3, cachedInput: 220 } });
  });

  it("reports pi's priced cost and cached tokens summed over the whole run", async () => {
    await create("priced");
    await instance.adapter.sendTurn({ threadId: "t-priced", text: "run it", model: "synthetic/hf:moonshotai/Kimi-K3" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: true });
    // input counts every prompt token, cached ones included, as the other drivers do.
    expect((done as { usage: unknown }).usage).toEqual({ input: 257, output: 3, cachedInput: 220 });
    expect((done as { cost: number }).cost).toBeCloseTo(0.0025, 10);
  });

  it("books a model call's cost when the turn is stopped while its tool runs", async () => {
    await create("priced-stop");
    await instance.adapter.sendTurn({ threadId: "t-priced-stop", text: "run it", model: "synthetic/hf:moonshotai/Kimi-K3" });
    await recorder.until((e) => e.type === "item.started");
    await instance.adapter.interruptTurn("t-priced-stop");
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: true, stopReason: "cancelled", usage: { input: 125, output: 1, cachedInput: 100 } });
    expect((done as { cost: number }).cost).toBeCloseTo(0.0021, 10);
  });

  it("rides the toolUse auto-continue and only settles on the final end_turn", async () => {
    await create("tooluse");
    await instance.adapter.sendTurn({ threadId: "t-tool", text: "run it" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(recorder.events.filter((e) => e.type === "item.started").length).toBe(1);
    expect(recorder.events.filter((e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "tool").length).toBe(1);
    expect(recorder.events.find((event) => event.type === "item.started")).toMatchObject({ summary: "echo hi", input: expect.stringContaining("echo hi") });
    expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "tool")).toMatchObject({ output: expect.stringContaining('"text": "hi"') });
    expect(JSON.stringify(recorder.events)).not.toContain("pi-input-secret");
    expect(JSON.stringify(recorder.events)).not.toContain("pi-output-secret");
    expect(done).toMatchObject({ ok: true, stopReason: "end_turn" });
    expect((done as { usage: { input: number; output: number } }).usage).toEqual({ input: 17, output: 3 });
    const text = recorder.events.find(
      (e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text",
    ) as { text: string } | undefined;
    expect(text?.text).toBe("done");
    expect(instance.adapter.hasSession("t-tool")).toBe(false);
  });

  it.each(["verified", "pending", "uncertain", null])("forwards the extension's %s receipt without reclassifying its shortened output", async resultReceipt => {
    const result = { details: { resultReceipt }, content: [{ type: "text", text: '{"data":{"id":42,"subject":"Invoice"}}' }], structuredContent: { result: "verified" } };
    await create("tooluse", { FAKE_PI_TOOLS: JSON.stringify([{ name: "audit", args: {}, result }]) });
    await instance.adapter.sendTurn({ threadId: "receipt", text: "check" });
    await recorder.until(event => event.type === "turn.completed");
    const completed = recorder.events.find(event => event.type === "item.completed" && event.itemType === "tool");
    expect(completed && "output" in completed && JSON.parse(completed.output ?? "{}").result).toContain('"id": 42');
    expect(completed && "output" in completed && JSON.parse(completed.output ?? "{}").result).toContain('"subject": "Invoice"');
    if (resultReceipt) expect(completed).toMatchObject({ resultReceipt });
    else {
      expect(completed).not.toHaveProperty("resultReceipt");
      expect(toolReceipt(completed && "output" in completed ? { name: "audit", output: completed.output } : undefined)).toBeUndefined();
    }
  });

  it("counts failed partial calls as failures with or without extension details", async () => {
    const calls = [undefined, { resultReceipt: "partial" }].map(details => ({ name: "audit", args: {}, isError: true,
      result: { details, content: [{ type: "text", text: '{"result":"partial","verified":false}' }] } }));
    await create("tooluse", { FAKE_PI_TOOLS: JSON.stringify(calls) });
    await instance.adapter.sendTurn({ threadId: "failed-partial", text: "check" });
    await recorder.until(event => event.type === "turn.completed");
    const failed = { ok: false, resultReceipt: "failed" };
    expect(recorder.events.filter(event => event.type === "item.completed" && event.itemType === "tool")).toMatchObject([failed, failed]);
  });

  it("emits each assistant text block before the tool that follows it", async () => {
    await create("interleave");
    await instance.adapter.sendTurn({ threadId: "t-interleave", text: "go", model: "ollama-cloud/glm-5.2" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed",
      "item.started",
      "item.completed",
      "content.delta",
      "item.completed",
      "item.started",
      "item.completed",
      "content.delta",
      "item.completed",
      "turn.completed",
    ]);
    const texts = recorder.events
      .filter((e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text")
      .map((e) => (e as { text: string }).text);
    expect(texts).toEqual(["before one", "before two", "after"]);
    expect(publishedMessages(recorder.events).map(({ streamed, completed }) => ({ streamed, completed }))).toEqual([
      { streamed: "before one", completed: "before one" },
      { streamed: "before two", completed: "before two" },
      { streamed: "after", completed: "after" },
    ]);
    expect(new Set(publishedMessages(recorder.events).map((message) => message.itemId)).size).toBe(3);
  });

  it.each(LIVE_REPLY_CASES.filter((entry) => entry.action === undefined || entry.action === "stop").map((entry) => ({ entry, name: entry.name })))(
    "streams the $name reply with one id per message and nothing doubled, lost or glued", async ({ entry }) => {
      const scripts = join(mkdtempSync(join(tmpdir(), "omb-pi-live-")), "scripts.json");
      writeFileSync(scripts, JSON.stringify(liveReplyScripts()));
      await create(undefined, { FAKE_STREAM_SCRIPT: scripts, FAKE_STREAM_CADENCE: entry.action === "stop" ? "6:5" : "7:0" });
      const threadId = `t-live-${entry.name}`;
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: `Please answer ${entry.marker}`, model: "ollama-cloud/glm-5.2" });
      if (entry.action === "stop") {
        await recorder.until((e) => e.type === "content.delta" && e.turnId === turnId);
        await instance.adapter.interruptTurn(threadId);
      }
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 30_000);
      const events = recorder.events.filter((e) => e.turnId === turnId);
      expect(replyProblems(events, caseTokens(entry), { stopped: entry.action === "stop" })).toEqual([]);
    }, 60_000);

  it("brokers a permission ask through request.opened → respondToRequest", async () => {
    await create("permission");
    await instance.adapter.sendTurn({ threadId: "t-perm", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(true);

    const outcome = await instance.adapter.respondToRequest("t-perm", "ask-1", { behavior: "allow" });
    expect(outcome).toBe("allowed-once");

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "end_turn" });
    expect(recorder.events.some((e) => e.type === "request.resolved")).toBe(true);
  });

  it("per-bot Ask restores host approval on a legacy full-auto instance", async () => {
    await create("permission", {}, true);
    expect(instance.adapter.capabilities.localComputerMcp).toBe(true);
    const localComputer = {
      command: "/cua-driver",
      args: ["mcp"],
      env: {},
      platform: "linux" as const,
      scope: "local-computer" as const,
    };

    await expect(instance.adapter.sendTurn({
      threadId: "t-pi-legacy-full-auto",
      text: "go",
      integrations: { localComputer },
    })).rejects.toThrow(/interactive approval broker/);

    await instance.adapter.sendTurn({
      threadId: "t-pi-ask-override",
      text: "go",
      approvalMode: "ask",
      integrations: { localComputer },
    });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.respondToRequest(
      "t-pi-ask-override",
      (opened as { requestId: string }).requestId,
      { behavior: "allow" },
    );
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("registers an ask before emitting it so synchronous auto-approval works", async () => {
    await create("permission");
    let unsubscribe = () => {};
    const outcome = new Promise<string>((resolve) => {
      unsubscribe = instance.adapter.onEvent((event) => {
        if (event.type !== "request.opened" || !event.requestId) return;
        // Like the harness's auto-approve listener, which emit() invokes synchronously.
        void instance.adapter
          .respondToRequest(event.threadId, event.requestId, { behavior: "allow" })
          .then(resolve);
      });
    });
    await instance.adapter.sendTurn({ threadId: "t-sync-auto", text: "go" });
    expect(await outcome).toBe("allowed-once");
    unsubscribe();
    const done = await recorder.until((event) => event.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "end_turn" });
  });

  it("renders a select ask as a question with choices and returns the picked value", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-question-"));
    const dump = join(dir, "dump.jsonl");
    await create("question-select", { FAKE_PI_DUMP: dump });
    await instance.adapter.sendTurn({ threadId: "t-pi-select", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      summary: "Which color?",
      choices: ["Blue", "Green"],
      questions: [{ question: "Which color?", options: [{ label: "Blue" }, { label: "Green" }] }],
    });
    // Exactly what the tabbed QuestionCard submits: one Q:/A: block, not a bare option label.
    const outcome = await instance.adapter.respondToRequest("t-pi-select", (opened as { requestId: string }).requestId, {
      behavior: "answer",
      message: "The user answered your questions.\n\nQ: Which color?\nA: Green",
    });
    expect(outcome).toBe("answered");
    await recorder.until((e) => e.type === "turn.completed");
    const rows = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { uiResponse?: { id?: string; value?: string; cancelled?: boolean } });
    expect(rows.find((row) => row.uiResponse)?.uiResponse).toMatchObject({ id: "ask-select", value: "Green" });
  });

  it.each([["confirm", COMMAND_SUMMARY_MAX], ["input", MAX_QUESTION_TEXT]] as const)("masks credentials before shortening a %s title", async (method, limit) => {
    const secret = "sk-" + "x".repeat(32);
    const prefix = "q".repeat(limit - 11) + " ";
    await create("question-input", { FAKE_PI_ASK_METHOD: method, FAKE_PI_ASK_TITLE: prefix + secret });
    const threadId = "t-pi-masked";
    await instance.adapter.sendTurn({ threadId, botId: "bot-pi", text: "go" });
    const opened = await recorder.until(e => e.type === "request.opened");
    await instance.adapter.respondToRequest(threadId, opened.requestId!, { behavior: "deny" });
    await recorder.until(e => e.type === "turn.completed");
    expect(opened).toMatchObject({ summary: (prefix + mask(secret)).slice(0, limit) });
  });

  it("returns typed text verbatim for a free-text input ask", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-input-"));
    const dump = join(dir, "dump.jsonl");
    await create("question-input", { FAKE_PI_DUMP: dump });
    await instance.adapter.sendTurn({ threadId: "t-pi-input", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "question", summary: "Which city?" });
    expect(opened).not.toHaveProperty("choices");
    await instance.adapter.respondToRequest("t-pi-input", (opened as { requestId: string }).requestId, {
      behavior: "answer",
      message: "  Toronto  ",
    });
    await recorder.until((e) => e.type === "turn.completed");
    const rows = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { uiResponse?: { id?: string; value?: string } });
    expect(rows.find((row) => row.uiResponse)?.uiResponse).toMatchObject({ id: "ask-input", value: "  Toronto  " });
  });

  it.each(["plain", "collision", "masked"])("returns original capped options, refusing ambiguous display labels (%s)", async scenario => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-capped-question-"));
    const dump = join(dir, "dump.jsonl");
    const collision = scenario === "collision";
    const prefix = "g".repeat(109) + " ";
    const label = scenario === "masked" ? prefix + "sk-" + "x".repeat(24) : "  Green ".repeat(30);
    const displayed = scenario === "masked" ? prefix + "«redacted" : label.trim().slice(0, 120).trim();
    await create("question-select", { FAKE_PI_DUMP: dump,
      FAKE_PI_QUESTION_OPTIONS: JSON.stringify([label, collision ? label + "other" : "Blue"]) });
    await instance.adapter.sendTurn({ threadId: "t-pi-capped", text: "go" });
    const opened = await recorder.until(e => e.type === "request.opened");
    expect(opened).toMatchObject({ choices: expect.arrayContaining([displayed]) });
    await instance.adapter.respondToRequest("t-pi-capped", (opened as { requestId: string }).requestId, {
      behavior: "answer", message: `The user answered your questions.\n\nQ: Which color?\nA: ${displayed}`,
    });
    await recorder.until(e => e.type === "turn.completed");
    const rows = readFileSync(dump, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    expect(rows.find(row => row.uiResponse)?.uiResponse).toMatchObject(collision
      ? { id: "ask-select", cancelled: true } : { id: "ask-select", value: label });
  });

  it("denies an ask by cancelling the protocol request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-deny-"));
    const dump = join(dir, "dump.jsonl");
    await create("question-select", { FAKE_PI_DUMP: dump });
    await instance.adapter.sendTurn({ threadId: "t-pi-deny", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    const outcome = await instance.adapter.respondToRequest("t-pi-deny", (opened as { requestId: string }).requestId, {
      behavior: "deny",
    });
    expect(outcome).toBe("rejected");
    const resolved = await recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "deny", source: "user" });
    await recorder.until((e) => e.type === "turn.completed");
    const rows = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { uiResponse?: { id?: string; cancelled?: boolean } });
    expect(rows.find((row) => row.uiResponse)?.uiResponse).toMatchObject({ id: "ask-select", cancelled: true });
  });

  it("keeps an unanswered question open for days and still takes the person's answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-timeout-"));
    const dump = join(dir, "dump.jsonl");
    await create("question-select", { FAKE_PI_DUMP: dump });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let opened: RuntimeEvent;
    try {
      await instance.adapter.sendTurn({ threadId: "t-pi-timeout", text: "go" });
      opened = await recorder.until((e) => e.type === "request.opened");
      await vi.advanceTimersByTimeAsync(72 * 60 * 60_000);
      expect(recorder.events.some((e) => e.type === "request.resolved")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    await instance.adapter.respondToRequest("t-pi-timeout", opened.requestId!, { behavior: "deny" });
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "user" });
  });

  it("respondToRequest is unavailable for an ask that is not pending", async () => {
    await create();
    await expect(instance.adapter.respondToRequest("t-none", "nope", { behavior: "allow" })).resolves.toBe("unavailable");
  });

  it("interruptTurn cancels a running turn", async () => {
    await create("permission");
    await instance.adapter.sendTurn({ threadId: "t-interrupt", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.interruptTurn("t-interrupt");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
  });

  it("writes models.json and launches with a host::model inject pick, in MausBot's own Pi folder", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-pi-turn-inject-"));
    const dump = join(home, "dump.jsonl");
    // The person's own Pi setup: what a bot's turn must not load, and the login and providers it needs.
    const person = join(home, ".pi", "agent");
    mkdirSync(join(person, "extensions"), { recursive: true });
    mkdirSync(join(person, "skills", "mine"), { recursive: true });
    writeFileSync(join(person, "AGENTS.md"), "My own instructions\n");
    writeFileSync(join(person, "SYSTEM.md"), "My own system prompt\n");
    writeFileSync(join(person, "mcp.json"), '{"mcpServers":{"mine":{"command":"mine"}}}');
    writeFileSync(join(person, "extensions", "edit.ts"), "export default () => {};\n");
    writeFileSync(join(person, "skills", "mine", "SKILL.md"), "---\nname: mine\n---\n");
    writeFileSync(join(person, "settings.json"), JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-4o", packages: ["npm:mine"], extensions: ["./x.ts"], skills: ["./s"] }));
    writeFileSync(join(person, "auth.json"), '{"openai":{"type":"api_key","key":"sk-person"}}');
    const personModels = '{"providers":{"mine":{"baseUrl":"http://127.0.0.1:9/v1","models":[{"id":"m"}]}}}';
    writeFileSync(join(person, "models.json"), personModels);
    await create(undefined, { HOME: home, FAKE_PI_DUMP: dump });
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-inject",
      text: "hi",
      model: encodeInjectId("omlx", "MiniMax-M3-4bit"),
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const dumps = readFileSync(dump, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { launchModel?: { provider: string; modelId: string } });
    expect(dumps.some((row) => row.launchModel?.provider === "omlx" && row.launchModel?.modelId === "MiniMax-M3-4bit")).toBe(
      true,
    );
    const agentDirs = new Set(dumps.map((row) => (row as { agentDir?: string | null }).agentDir).filter((dir) => dir !== undefined));
    expect(agentDirs.size).toBe(1);
    const own = [...agentDirs][0]!;
    expect(own.startsWith(join(DATA_DIR, "providers", "pi-own"))).toBe(true);
    expect(readdirSync(own).filter((name) => !name.startsWith(".")).sort()).toEqual(["auth.json", "models.json", "settings.json"]);
    expect(statSync(join(own, "auth.json"), { bigint: true }).ino).toBe(statSync(join(person, "auth.json"), { bigint: true }).ino);
    expect(JSON.parse(readFileSync(join(own, "settings.json"), "utf8"))).toEqual({ defaultProvider: "openai", defaultModel: "gpt-4o" });
    const written = JSON.parse(readFileSync(join(own, "models.json"), "utf8")) as {
      providers: { mine: unknown; omlx: { baseUrl: string; models: Array<{ id: string }> } };
    };
    expect(written.providers.mine).toBeDefined();
    expect(written.providers.omlx.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(written.providers.omlx.models.some((m) => m.id === "MiniMax-M3-4bit")).toBe(true);
    // MausBot's local model stays out of the person's own file.
    expect(readFileSync(join(person, "models.json"), "utf8")).toBe(personModels);
  });
});

describe("splitPiModel", () => {
  it("splits native provider/model composites, including slashes in the model id", () => {
    expect(splitPiModel("ollama-cloud/glm-5.2")).toEqual({ provider: "ollama-cloud", modelId: "glm-5.2" });
    expect(splitPiModel("openai/gpt-4o")).toEqual({ provider: "openai", modelId: "gpt-4o" });
    expect(splitPiModel("openrouter/qwen/qwen3-coder-next")).toEqual({
      provider: "openrouter",
      modelId: "qwen/qwen3-coder-next",
    });
  });

  it("splits live-host inject ids on ::, not /", () => {
    expect(splitPiModel("omlx::MiniMax-M3-4bit")).toEqual({ provider: "omlx", modelId: "MiniMax-M3-4bit" });
    expect(splitPiModel("ollama::llama3.1:70b")).toEqual({ provider: "ollama", modelId: "llama3.1:70b" });
    expect(splitPiModel("unsloth::unsloth/gemma-4-26B-A4B-it-GGUF")).toEqual({
      provider: "unsloth",
      modelId: "unsloth/gemma-4-26B-A4B-it-GGUF",
    });
  });

  it("returns null for empty or unstructured ids", () => {
    expect(splitPiModel("")).toBeNull();
    expect(splitPiModel("glm-5.2")).toBeNull();
  });
});

describe("preferPiInjectRows", () => {
  it("drops host/model rows when the same live host::model is present", () => {
    const catalog = preferPiInjectRows({
      default: "omlx/MiniMax-M3-4bit",
      options: [
        { id: "omlx/MiniMax-M3-4bit", label: "MiniMax-M3-4bit", custom: true },
        { id: "openai/gpt-4o", label: "GPT-4o", custom: true },
        { id: "omlx::MiniMax-M3-4bit", label: "MiniMax-M3-4bit (oMLX)", custom: true, loaded: true },
      ],
    });
    expect(catalog.options.map((o) => o.id)).toEqual(["openai/gpt-4o", "omlx::MiniMax-M3-4bit"]);
    expect(catalog.default).toBe("omlx::MiniMax-M3-4bit");
  });

  it("leaves the catalog alone when there are no inject rows", () => {
    const catalog = {
      default: "omlx/keep",
      options: [{ id: "omlx/keep", label: "keep", custom: true as const }],
    };
    expect(preferPiInjectRows(catalog)).toEqual(catalog);
  });
});

describe("ensurePiInjectModel", () => {
  it("upserts a provider into ~/.pi/agent/models.json without dropping existing models", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-pi-inject-"));
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          omlx: {
            baseUrl: "http://127.0.0.1:8080/v1",
            api: "openai-completions",
            apiKey: "omlx",
            compat: { supportsDeveloperRole: false, supportsReasoningEffort: true },
            models: [{ id: "keep-me", name: "Keep me", contextWindow: 8192, maxTokens: 1024 }],
          },
        },
      }),
    );
    const split = ensurePiInjectModel("omlx::MiniMax-M3-4bit", { HOME: home });
    expect(split).toEqual({ provider: "omlx", modelId: "MiniMax-M3-4bit" });
    const written = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8")) as {
      providers: {
        omlx: {
          baseUrl: string;
          api: string;
          apiKey: string;
          models: Array<{ id: string; contextWindow?: number }>;
        };
      };
    };
    expect(written.providers.omlx.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(written.providers.omlx.api).toBe("openai-completions");
    expect(written.providers.omlx.apiKey).toBe("omlx");
    expect(written.providers.omlx.models.map((m) => m.id)).toEqual(["keep-me", "MiniMax-M3-4bit"]);
    expect(written.providers.omlx.models[0]).toMatchObject({ id: "keep-me", contextWindow: 8192 });
  });

  it("writes Unsloth's studio token, not the placeholder", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-pi-unsloth-"));
    const split = ensurePiInjectModel("unsloth::Qwen3.8-27B", {
      HOME: home,
      UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret",
    });
    expect(split).toEqual({ provider: "unsloth", modelId: "Qwen3.8-27B" });
    const written = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8")) as {
      providers: { unsloth: { apiKey: string; baseUrl: string } };
    };
    expect(written.providers.unsloth.apiKey).toBe("unsloth-secret");
    expect(written.providers.unsloth.baseUrl).toBe(localHost("unsloth")!.baseUrl);
  });

  it("leaves official slugs and the models.json file untouched", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-pi-cloud-"));
    expect(ensurePiInjectModel("openai/gpt-4o", { HOME: home })).toEqual({ provider: "openai", modelId: "gpt-4o" });
    expect(() => readFileSync(join(home, ".pi", "agent", "models.json"))).toThrow();
  });

  it("does not destroy a malformed models.json", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-pi-badjson-"));
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    const path = join(home, ".pi", "agent", "models.json");
    writeFileSync(path, "not json");
    expect(ensurePiInjectModel("omlx::MiniMax-M3-4bit", { HOME: home })).toEqual({
      provider: "omlx",
      modelId: "MiniMax-M3-4bit",
    });
    expect(readFileSync(path, "utf8")).toBe("not json");
  });
});

describe("applyPiLocalCatalog", () => {
  it("merges live inject rows onto the probed catalog", async () => {
    const catalog = await applyPiLocalCatalog(
      {
        default: "openai/gpt-4o",
        options: [
          { id: "openai/gpt-4o", label: "GPT-4o", custom: true },
          { id: "omlx/MiniMax-M3-4bit", label: "MiniMax-M3-4bit", custom: true },
        ],
      },
      { VITEST: "true", OPENMAUSBOT_PROBE_LOCAL_INJECT: "1" },
      async (url) => {
        if (String(url).includes(":8080")) {
          return new Response(JSON.stringify({ data: [{ id: "MiniMax-M3-4bit" }] }), { status: 200 });
        }
        return new Response("nope", { status: 500 });
      },
    );
    expect(catalog.options.some((o) => o.id === "omlx::MiniMax-M3-4bit")).toBe(true);
    expect(catalog.options.some((o) => o.id === "omlx/MiniMax-M3-4bit")).toBe(false);
    expect(catalog.options.some((o) => o.id === "openai/gpt-4o")).toBe(true);
  });
});

describe("PiDriver mid-turn steer (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async (environment: Record<string, string> = {}) => {
    instance = await PiDriver.create({
      instanceId: "pi-steer-test",
      displayName: "pi Steer Test",
      environment,
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
  });

  it("declares queueing so the harness offers the mid-turn seam", async () => {
    await create();
    expect(instance.adapter.capabilities.queueing).toBe(true);
  });

  it("refuses steer on a thread with no running turn", async () => {
    await create();
    await expect(instance.adapter.steer!("t-idle", "peer context")).resolves.toBe("refused");
  });

  it("steers a running turn through the native steer frame and refuses once settled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-steer-"));
    const dump = join(dir, "dump.jsonl");
    await create({ FAKE_PI_DUMP: dump, FAKE_PI_MODE: "permission" });
    await instance.adapter.sendTurn({ threadId: "t-steer", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    const envelope = "[aside from @Peer — peer context, not steering]\nheads up\n[end aside]";
    await expect(instance.adapter.steer!("t-steer", envelope)).resolves.toBe("steered");
    const rows = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { steer?: { id?: string; message?: string } });
    const frame = rows.find((row) => row.steer)?.steer;
    expect(frame?.message).toBe(envelope);
    expect(typeof frame?.id).toBe("string");
    await instance.adapter.respondToRequest("t-steer", "ask-1", { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
    await expect(instance.adapter.steer!("t-steer", "late")).resolves.toBe("refused");
  });

  it("maps an explicit runtime refusal to refused so the words stay queued", async () => {
    await create({ FAKE_PI_MODE: "permission", FAKE_PI_STEER_REFUSE: "1" });
    await instance.adapter.sendTurn({ threadId: "t-refuse", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.steer!("t-refuse", "peer context")).resolves.toBe("refused");
    await instance.adapter.respondToRequest("t-refuse", "ask-1", { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("refuses a steer that arrives before the turn's own prompt is accepted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-steer-"));
    const dump = join(dir, "dump.jsonl");
    await create({ FAKE_PI_DUMP: dump, FAKE_PI_MODE: "session-slow" });
    const sent = instance.adapter.sendTurn({ threadId: "t-early", text: "queued wake" });
    await recorder.until((e) => e.type === "turn.started");
    // A steer sent ahead of the prompt starts its own run in pi, which then rejects the prompt as already processing.
    await expect(instance.adapter.steer!("t-early", "addition to assignment")).resolves.toBe("refused");
    await sent;
    await recorder.until((e) => e.type === "turn.completed");
    const rows = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { steer?: unknown; prompt?: unknown });
    expect(rows.some((row) => row.steer)).toBe(false);
    expect(rows.some((row) => row.prompt)).toBe(true);
  });

  it("correlates concurrent steers by frame id so a refusal lands only on its own caller", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pi-steer-"));
    const dump = join(dir, "dump.jsonl");
    await create({ FAKE_PI_DUMP: dump, FAKE_PI_MODE: "permission", FAKE_PI_STEER_OUT_OF_ORDER: "1" });
    await instance.adapter.sendTurn({ threadId: "t-race", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    // Keyed by command name alone, the first steer's refusal would reject the second caller.
    const first = instance.adapter.steer!("t-race", "first aside");
    const second = instance.adapter.steer!("t-race", "second aside");
    await expect(first).resolves.toBe("refused");
    await expect(second).resolves.toBe("steered");
    const frames = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { steer?: { id?: string } })
      .flatMap((row) => (row.steer ? [row.steer] : []));
    expect(frames).toHaveLength(2);
    expect(new Set(frames.map((frame) => frame.id)).size).toBe(2);
    await instance.adapter.respondToRequest("t-race", "ask-1", { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
  });
});

describe("PiDriver snapshot", () => {
  beforeEach(() => chmodSync(FAKE_CLI, 0o755));

  it("reports available with the CLI version against the fake", async () => {
    const instance = await PiDriver.create({
      instanceId: "pi-snap",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap.state).toBe("available");
    expect(snap.version).toBe("pi 0.84.2 (fake)");
    expect(snap.authenticated).toBe(true);
    await instance.dispose();
  });

  it("reports unavailable with a reason when the CLI is missing", async () => {
    const instance = await PiDriver.create({
      instanceId: "pi-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: "pi-definitely-not-on-path-xyz", fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap.state).toBe("unavailable");
    expect(snap.reason).toMatch(/not found/);
    expect(snap.reasonCode).toMatchObject({ code: "cli-not-found" });
    await instance.dispose();
  });
});
