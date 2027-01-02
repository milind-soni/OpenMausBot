import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { formatQuestionAnswers } from "../../../shared/ask-question.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { DroidAgentDriver } from "./droid.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");

const DROID_ASK = {
  sessionId: "fake-acp-session",
  mode: "form",
  message: "Pick a colour.",
  requestedSchema: {
    type: "object",
    required: ["question_1"],
    properties: {
      question_1: {
        type: "string",
        title: "Toolbar-color",
        description: "How should the toolbar blend with the web content?",
        oneOf: [
          { const: "option_0", title: "Match the page" },
          { const: "option_1", title: "Keep the current colour" },
          { const: "other", title: "Other answer" },
        ],
      },
      question_1_other: {
        type: "string",
        title: "Toolbar-color: Other answer",
        description: "Enter your answer here if you select Other answer.",
      },
    },
  },
};

describe("Droid ACP v1 parity", () => {
  let scratch: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  beforeEach(() => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "omb-droid-parity-"));
  });

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    recorder = undefined;
    await removeTempDir(scratch);
  });

  async function create(environment: Record<string, string> = {}, config: { fullAuto?: boolean } = {}) {
    instance = await DroidAgentDriver.create({
      instanceId: `droid-parity-${Math.random().toString(36).slice(2)}`,
      displayName: "Droid",
      enabled: true,
      environment: {
        HOME: scratch,
        USERPROFILE: scratch,
        FACTORY_HOME_OVERRIDE: scratch,
        OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
        FAKE_ACP_DUMP: join(scratch, "dump.json"),
        FAKE_ACP_RPC_DUMP: join(scratch, "rpc.json"),
        FACTORY_API_KEY: "",
        ...environment,
      },
      config: { cli: FAKE_CLI, fullAuto: config.fullAuto ?? false },
    });
    recorder = recordEvents(instance.adapter);
    return { instance, recorder };
  }

  const rpc = () => JSON.parse(readFileSync(join(scratch, "rpc.json"), "utf8")) as string[];

  it("advertises native image input and elicitation.form", async () => {
    const { instance } = await create({ FAKE_ACP_IMAGE_CAPABILITY: "1" });
    expect(instance.adapter.capabilities.nativeImageInput).toBe(true);
    await instance.adapter.sendTurn({ threadId: "t-caps", text: "go", cwd: scratch });
    await recorder!.until((event) => event.type === "turn.completed");
    const initialize = JSON.parse(readFileSync(join(scratch, "dump.json.initialize.json"), "utf8"));
    expect(initialize.clientCapabilities.elicitation).toEqual({ form: {} });
  });

  it("sends image bytes as ACP image blocks when the CLI advertises image prompts", async () => {
    const imagePath = join(scratch, "tiny.webp");
    const bytes = Buffer.from("droid-image-bytes");
    writeFileSync(imagePath, bytes);
    const { instance, recorder } = await create({
      FAKE_ACP_IMAGE_CAPABILITY: "1",
      FAKE_ACP_DUMP_PROMPT: "1",
    });
    await instance.adapter.sendTurn({
      threadId: "t-image",
      text: "What is this?",
      cwd: scratch,
      images: [{ path: imagePath, mime: "image/webp", bytes: bytes.length }],
    });
    await recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(join(scratch, "dump.json.prompt.json"), "utf8"))).toEqual([
      { type: "text", text: "What is this?" },
      { type: "image", data: bytes.toString("base64"), mimeType: "image/webp" },
    ]);
  });

  it("opens a question card for AskUser and answers with Droid option ids", async () => {
    const answerFile = join(scratch, "ask.json");
    const { instance, recorder } = await create({
      FAKE_ACP_MODE: "elicitation",
      FAKE_ACP_ASK_PARAMS: JSON.stringify(DROID_ASK),
      FAKE_ACP_ASK_ANSWER: answerFile,
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-ask", text: "ask me", cwd: scratch });
    const opened = await recorder.until((event) => event.type === "request.opened" && event.turnId === turnId);
    const questions = [{
      header: "Toolbar-color",
      question: "How should the toolbar blend with the web content?",
      options: [{ label: "Match the page" }, { label: "Keep the current colour" }],
    }];
    expect(opened).toMatchObject({ requestType: "question", tool: "ask_user", questions });
    await instance.adapter.respondToRequest("t-ask", opened.requestId!, {
      behavior: "answer",
      message: formatQuestionAnswers(questions, [["Match the page"]]),
    });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(JSON.parse(readFileSync(answerFile, "utf8"))).toEqual({
      result: { action: "accept", content: { question_1: "option_0" } },
    });
  });

  it("steers a running turn when initialize advertises promptWhileRunning", async () => {
    const gate = join(scratch, "finish.gate");
    const { instance, recorder } = await create({
      FAKE_ACP_MODE: "prompt-steer",
      FAKE_ACP_GATE_FILE: gate,
      FAKE_ACP_CAPABILITIES_META: JSON.stringify({ factory: { promptWhileRunning: true } }),
      FAKE_ACP_RPC_APPEND_FILE: join(scratch, "rpc.jsonl"),
    });
    expect(instance.adapter.steer).toBeTypeOf("function");
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-steer", text: "Build the report.", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "content.delta" && event.delta.includes("working"));
    const methods = () => readFileSync(join(scratch, "rpc.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).method);
    expect(await instance.adapter.steer!("t-steer", "Use pytest.")).toBe("steered");
    await vi.waitFor(() => expect(methods()).toContain("session/prompt.steer"), { timeout: 10_000 });
    writeFileSync(gate, "finish");
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(methods().filter((method) => method.startsWith("session/prompt"))).toEqual([
      "session/prompt",
      "session/prompt",
      "session/prompt.steer",
    ]);
  });

  it("refuses a steer when the CLI does not advertise promptWhileRunning", async () => {
    const gate = join(scratch, "finish.gate");
    const { instance, recorder } = await create({
      FAKE_ACP_MODE: "prompt-steer",
      FAKE_ACP_GATE_FILE: gate,
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-no-steer", text: "Build the report.", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "content.delta" && event.delta.includes("working"));
    expect(await instance.adapter.steer!("t-no-steer", "Use pytest.")).toBe("refused");
    writeFileSync(gate, "finish");
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
  });

  it("hands OpenMausBot MCP servers over HTTP when initialize advertises it", async () => {
    const { instance, recorder } = await create({ FAKE_ACP_MCP_TRANSPORTS: "http,sse" });
    const harness = "http://127.0.0.1:8799";
    await instance.adapter.sendTurn({
      threadId: "t-http-mcp",
      text: "go",
      cwd: scratch,
      integrations: {
        browser: {
          command: process.execPath,
          args: ["/app/dist-server/harness-mcp-proxy.js", "browser"],
          env: { OMB_HARNESS_URL: harness, OMB_MCP_TOKEN_BROWSER: "synthetic-browser-capability" },
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(join(scratch, "dump.json.mcp.json"), "utf8"))).toEqual([
      {
        type: "http",
        name: "browser",
        url: `${harness}/api/internal/mcp-http/browser`,
        headers: [{ name: "authorization", value: "Bearer synthetic-browser-capability" }],
      },
    ]);
  });

  it("resumes with session/resume when advertised, and session/load on an older CLI", async () => {
    const first = await create({
      FAKE_ACP_AGENT_NAME: "droid",
      FAKE_ACP_SESSION_CLOSE: "1",
    });
    await first.instance.adapter.sendTurn({ threadId: "t-resume", text: "one", cwd: scratch });
    await first.recorder.until((event) => event.type === "turn.completed");
    await first.instance.dispose();
    instance = undefined;
    const resumedLive = await create({
      FAKE_ACP_AGENT_NAME: "droid",
      FAKE_ACP_SESSION_CLOSE: "1",
    });
    await resumedLive.instance.adapter.sendTurn({
      threadId: "t-resume",
      text: "two",
      cwd: scratch,
      resumeCursor: "fake-acp-session",
    });
    await resumedLive.recorder.until((event) => event.type === "turn.completed");
    expect(rpc()).toContain("session/resume");
    expect(rpc()).not.toContain("session/load");

    await resumedLive.instance.dispose();
    instance = undefined;
    recorder?.stop();

    const older = await create();
    await older.instance.adapter.sendTurn({ threadId: "t-load", text: "one", cwd: scratch });
    await older.recorder.until((event) => event.type === "turn.completed");
    await older.instance.dispose();
    instance = undefined;
    const resumed = await create();
    await resumed.instance.adapter.sendTurn({
      threadId: "t-load",
      text: "two",
      cwd: scratch,
      resumeCursor: "fake-acp-session",
    });
    await resumed.recorder.until((event) => event.type === "turn.completed");
    expect(rpc()).toContain("session/load");
    expect(rpc()).not.toContain("session/resume");
  });

  it("keeps the process when Ask and Full access switch, and selects the model config option when advertised", async () => {
    const { instance, recorder } = await create({
      FAKE_ACP_MODELS: "claude-opus-5,claude-sonnet-5",
    });
    await instance.adapter.sendTurn({
      threadId: "t-mode",
      text: "one",
      cwd: scratch,
      model: "claude-sonnet-5",
      approvalMode: "ask",
    });
    await recorder.until((event) => event.type === "turn.completed");
    const pid = JSON.parse(readFileSync(join(scratch, "dump.json"), "utf8")).pid;
    await instance.adapter.sendTurn({
      threadId: "t-mode",
      text: "two",
      cwd: scratch,
      model: "claude-sonnet-5",
      approvalMode: "full",
      resumeCursor: "fake-acp-session",
    });
    await recorder.until((event) => event.type === "turn.completed" && recorder.events.filter((e) => e.type === "turn.completed").length >= 2);
    expect(JSON.parse(readFileSync(join(scratch, "dump.json"), "utf8")).pid).toBe(pid);
    const settings = JSON.parse(readFileSync(join(scratch, "dump.json.config.json"), "utf8"));
    expect(settings).toEqual(expect.arrayContaining([
      { method: "session/set_config_option", params: { sessionId: "fake-acp-session", configId: "model", value: "claude-sonnet-5" } },
      { method: "session/set_mode", params: { sessionId: "fake-acp-session", modeId: "auto-high" } },
    ]));
  });

  it("offers in-app browser sign-in through device-pairing and removes the stored login on sign-out", async () => {
    mkdirSync(join(scratch, ".factory"), { recursive: true });
    const { instance } = await create({
      FAKE_ACP_AUTH_METHOD: "device-pairing",
      FAKE_ACP_DROID_SIGNIN: "1",
    });
    expect(instance.authenticationMethod).toBe("browser-url");
    expect(instance.startAuthentication).toBeTypeOf("function");
    const started = await instance.startAuthentication!();
    expect(started.phase).toBe("waiting");
    const waiting = await instance.getAuthentication!(started.flowId!);
    expect(waiting).toMatchObject({ phase: "waiting", flowId: started.flowId });
    await expect.poll(async () => (await instance.getAuthentication!(started.flowId!)).authorizationUrl, { timeout: 8_000, interval: 50 })
      .toBe("https://app.factory.ai/pair?code=TEST");
    writeFileSync(join(scratch, ".factory", "auth.v2.file"), "{}");
    await expect.poll(async () => (await instance.getAuthentication!(started.flowId!)).phase, { timeout: 8_000, interval: 50 })
      .toBe("succeeded");
    expect((await instance.snapshot()).authenticated).toBe(true);
    await instance.signOut!();
    expect(existsSync(join(scratch, ".factory", "auth.v2.file"))).toBe(false);
    expect((await instance.snapshot()).authenticated).toBe(false);
  });

  it("reports the session model that will receive a turn that names none", async () => {
    const { instance, recorder } = await create({
      FAKE_ACP_MODELS: "claude-sonnet-5,claude-opus-5",
    });
    await instance.adapter.sendTurn({ threadId: "t-default-model", text: "go", cwd: scratch });
    const started = await recorder.until((event) => event.type === "session.started");
    await recorder.until((event) => event.type === "turn.completed");
    expect(started).toMatchObject({ model: "claude-sonnet-5" });
    const settings = existsSync(join(scratch, "dump.json.config.json"))
      ? JSON.parse(readFileSync(join(scratch, "dump.json.config.json"), "utf8")) as Array<{ method: string; params: { value?: string; modelId?: string } }>
      : [];
    expect(settings.some((call) => call.params.value === "claude-opus-5" || call.params.modelId === "claude-opus-5")).toBe(false);
  });

  it("keeps a required background model instead of replacing it with the curated default", async () => {
    const { instance } = await create({
      FAKE_ACP_MODELS: "claude-opus-5,claude-sonnet-5",
      FAKE_ACP_TEXT_REPLY: "[]",
    });
    const usage: Array<{ model?: string }> = [];
    await instance.generateMemoryText!("meeting", { model: "claude-sonnet-5", requireModel: true, onUsage: (row) => usage.push(row) });
    expect(JSON.parse(readFileSync(`${join(scratch, "dump.json")}.prompts.jsonl`, "utf8").trim().split("\n").at(-1)!)).toMatchObject({ model: "claude-sonnet-5" });
    expect(usage).toEqual([expect.objectContaining({ model: "claude-sonnet-5" })]);
    const settings = JSON.parse(readFileSync(join(scratch, "dump.json.config.json"), "utf8")) as Array<{ method: string; params: { value?: string } }>;
    expect(settings.some((call) => call.params.value === "claude-opus-5")).toBe(false);
  });

  it("sets a required background model when the CLI lists none", async () => {
    const { instance } = await create({ FAKE_ACP_TEXT_REPLY: "[]" });
    await instance.generateMemoryText!("meeting", { model: "claude-sonnet-5", requireModel: true });
    const settings = JSON.parse(readFileSync(join(scratch, "dump.json.config.json"), "utf8")) as Array<{ method: string; params: { modelId?: string } }>;
    expect(settings).toEqual(expect.arrayContaining([
      { method: "session/set_model", params: { sessionId: "fake-acp-session", modelId: "claude-sonnet-5" } },
    ]));
  });
});
