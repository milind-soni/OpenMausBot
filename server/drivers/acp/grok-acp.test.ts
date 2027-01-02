// The Grok CLI's own ACP behavior on the fake agent: its argv, permission modes, models, effort, sign-in, images,
// ask_user_question and its account failures. The engine-neutral ACP cases live in acp.test.ts.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { extractReplayImages, extractTurnImages, REPLAYED_IMAGE_NOTE } from "../../turn-images.ts";
import { ensureDirs, NATIVE_DIR } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { previewIsPartial } from "../../tool-summary.ts";
import { GeminiAgentDriver } from "./gemini.ts";
import { GrokAgentDriver, grokAcceptsUnadvertisedImages } from "./grok.ts";
import { flushNativeLog } from "../native.ts";
import { KimiAgentDriver } from "./kimi.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

const FAKE_ENV = [
  "FAKE_ACP_MODE", "FAKE_ACP_AUTH_METHOD", "FAKE_ACP_DUMP", "FAKE_ACP_DUMP_PROMPT", "FAKE_ACP_RPC_DUMP", "FAKE_ACP_RPC_FAILURE_FILE",
  "FAKE_ACP_PERMISSION_ANSWER", "FAKE_ACP_ASK_METHOD", "FAKE_ACP_ASK_PARAMS", "FAKE_ACP_ASK_ANSWER", "FAKE_ACP_ASK_TIMING",
  "FAKE_ACP_GROK_VERSION", "FAKE_ACP_GROK_NATIVE_MCP", "FAKE_ACP_SESSION_MODELS",
  "FAKE_ACP_UPDATES_FILE", "FAKE_ACP_TEXT_REPLY",
];

describe("Grok CLI config", () => {
  it("grok defaults to the grok binary", () => {
    expect(GrokAgentDriver.decodeConfig({})).toEqual({ cli: "grok", fullAuto: false, workspace: undefined });
  });

  it.each([null, {}, { _meta: { grokShell: true, agentVersion: "1.0.24" } },
    { _meta: { grokShell: true, agentVersion: "1.0.25-preview" } },
    { _meta: { grokShell: false, agentVersion: "1.0.25" } }])("does not assume image support for unknown Grok runtime %j", (init) => {
    expect(grokAcceptsUnadvertisedImages(init)).toBe(false);
  });
});

describe("Grok CLI turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const create = async (driver = GrokAgentDriver, mode?: string) => {
    if (mode) process.env.FAKE_ACP_MODE = mode;
    instance = await driver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };
  const argvOf = (dump: string) => JSON.parse(readFileSync(dump, "utf8")).argv as string[];

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-grok-acp-test-"));
  });

  afterEach(async () => {
    for (const name of FAKE_ENV) delete process.env[name];
    recorder?.stop();
    await instance?.dispose();
    vi.restoreAllMocks();
    await removeTempDir(scratch);
  });

  it("passes Grok its ACP stdio flags", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-grok-flags", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    const argv = argvOf(dump);
    expect(argv).toContain("agent");
    expect(argv).toContain("stdio");
    expect(argv).toContain("--permission-mode");
  });

  async function playToolUpdates(updates: object[]) {
    process.env.FAKE_ACP_UPDATES_FILE = join(scratch, "updates.json");
    process.env.FAKE_ACP_TEXT_REPLY = "Done.";
    writeFileSync(process.env.FAKE_ACP_UPDATES_FILE, JSON.stringify(updates.map((update) => ({ update }))));
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-grok-output", text: "run checks" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
    return recorder.events.flatMap((e) => e.type === "item.completed" && e.itemType === "tool" ? [e] : []);
  }

  it("decodes live and completed Bash output across interleaved calls without changing Read", async () => {
    const stdout = "Building the application and running checks…\n完了 🐭 café\n";
    const stderr = "Warning: the following files were skipped: résumé.txt, 例.txt\n";
    const ansi = "\u001b[32mPASS\u001b[0m\n";
    const read = { lineNumbers: [10, 20, 30], output: [65, 66, 67, 68, 69] };
    const events = await playToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "cmd", title: "Bash", status: "pending" },
      { sessionUpdate: "tool_call", toolCallId: "read", title: "Read", kind: "read", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: [...Buffer.from(ansi)] } }] },
      { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawOutput: read },
      { sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "completed",
        rawOutput: { stdout: [...Buffer.from(stdout)], stderr: [...Buffer.from(stderr)], exit_code: 0 } },
    ]);
    expect(recorder.events.find((e) => e.type === "item.output")).toMatchObject({ itemId: "cmd", text: ansi, whole: true });
    expect(events).toMatchObject([
      { itemId: "read", ok: true, output: JSON.stringify(read, null, 2) },
      { itemId: "cmd", ok: true, output: JSON.stringify({ stdout, stderr, exit_code: 0 }, null, 2) },
    ]);
    expect(previewIsPartial(events[1]!.output!)).toBe(false);
  });

  it("redacts both Bash streams before the preview cut and marks omitted results partial", async () => {
    const token = `ghp_${"a".repeat(36)}`;
    const stderr = `${"x".repeat(5_915)} ${token} ${token} after`;
    const events = await playToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "cmd", kind: "execute", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "failed",
        rawOutput: { stdout: [...Buffer.from(token)], stderr: [...Buffer.from(stderr)] } },
      { sessionUpdate: "tool_call", toolCallId: "binary", title: "Bash", status: "completed", content: [65, 0, 66] },
      { sessionUpdate: "tool_call", toolCallId: "large", title: "Bash", status: "completed", rawOutput: Array(256_001).fill(65) },
    ]);
    expect(events).toMatchObject([
      { itemId: "cmd", ok: false },
      { itemId: "binary", output: "[binary content omitted]" },
      { itemId: "large", output: "[large content omitted]" },
    ]);
    const shown = events[0]!.output!;
    expect(shown.match(/«redacted 40 chars»/g)).toHaveLength(2);
    expect(shown).not.toContain("ghp_");
    expect(shown.slice(6_000)).toBe("\n[… preview shortened]");
    for (const event of events) expect(previewIsPartial(event.output!)).toBe(true);
  });

  it.each([
    ["1.0.13", false, true],
    ["1.0.13", true, false],
    ["1.0.25", false, true],
  ] as const)("handles history images on Grok %s with a new image: %s", async (version, attach, ok) => {
    const dump = join(scratch, "handoff.json");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_DUMP_PROMPT = "1";
    process.env.FAKE_ACP_GROK_VERSION = version;
    const path = join(scratch, "123e4567-e89b-42d3-a456-426614174000.png");
    writeFileSync(path, "test image");
    const tag = `<attached-image path="${path}" name="old.png" />`;
    const options = { attachmentsDir: scratch };
    const current = extractTurnImages(attach ? `continue\n\n${tag}` : "continue", options);
    const replay = extractReplayImages([{ role: "user", text: `earlier\n\n${tag}` }], current.images, options);
    expect(replay.images).toHaveLength(1);
    expect(current.images).toHaveLength(attach ? 1 : 0);
    await create();
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-grok-history", text: `${replay.transcript[0]!.text}\n${current.text}`, images: [...replay.images, ...current.images],
    });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok });
    if (!ok) {
      expect(recorder.events.find((event) => event.type === "runtime.error")?.message).toContain("does not advertise ACP image input");
      expect(existsSync(`${dump}.prompt.json`)).toBe(false);
      return;
    }
    const prompt = JSON.parse(readFileSync(`${dump}.prompt.json`, "utf8"));
    expect(prompt[0].text).toContain("continue");
    expect(prompt[0].text).toContain("earlier");
    if (version === "1.0.13") {
      expect(prompt[0].text).not.toContain(REPLAYED_IMAGE_NOTE);
      expect(prompt[0].text).toContain('name="old.png"');
      expect(prompt).not.toContainEqual(expect.objectContaining({ type: "image" }));
    } else {
      expect(prompt[0].text).toContain(REPLAYED_IMAGE_NOTE);
      expect(prompt).toContainEqual(expect.objectContaining({ type: "image" }));
    }
  });

  it("sends native images on Grok's verified runtime even with the false capability", async () => {
    const dump = join(scratch, "grok-image.json");
    const imagePath = join(scratch, "grok.png");
    const bytes = Buffer.from("synthetic-private-image");
    writeFileSync(imagePath, bytes);
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_DUMP_PROMPT = "1";
    process.env.FAKE_ACP_GROK_VERSION = "1.0.25";
    await create(GrokAgentDriver);
    expect(instance.adapter.capabilities.images).toBe(true);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-grok-image", text: "Inspect", images: [{ path: imagePath, mime: "image/png", bytes: bytes.length }],
    });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(`${dump}.prompt.json`, "utf8"))).toContainEqual({ type: "image", data: bytes.toString("base64"), mimeType: "image/png" });
    await flushNativeLog("t-grok-image");
    expect(readFileSync(join(NATIVE_DIR, "t-grok-image.ndjson"), "utf8")).not.toContain(bytes.toString("base64"));
  });

  it("tells the person where to turn tool selection off when Grok has its own MCP server", async () => {
    const rpcFile = join(scratch, "grok-native-mcp-rpc.json");
    process.env.FAKE_ACP_RPC_DUMP = rpcFile;
    process.env.FAKE_ACP_GROK_NATIVE_MCP = "github";
    await create(GrokAgentDriver);
    await instance.adapter.sendTurn({ threadId: "t-grok-native-mcp", text: "go", toolScope: { allow: ["native:*"] } });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: false });
    expect(recorder.events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: "Grok has an MCP connection outside the bot's selection. Remove the MCP servers from Grok's own settings, "
        + "or set Tool selection back to all tools in this bot's settings (Access). No prompt was sent.",
    });
    expect(JSON.parse(readFileSync(rpcFile, "utf8"))).not.toContain("session/prompt");
  });

  describe("Grok ask_user_question", () => {
    // The request Grok's shell sends when its ask_user_question tool runs
    // (xai-org/grok-build AskUserQuestionExtRequest, camelCase on the wire).
    const GROK_ASK = {
      sessionId: "fake-acp-session",
      toolCallId: "call-1",
      mode: "default",
      questions: [
        { question: "Which database?", options: [{ label: "Redis", description: "In-memory store" }, { label: "Postgres", description: "Relational" }] },
        { question: "Which caches?", multiSelect: true, options: [{ label: "Hot path", description: "" }, { label: "Cold path", description: "" }] },
        { question: "Anything else?", options: [{ label: "No", description: "" }, { label: "Yes", description: "" }] },
      ],
    };
    const ask = async (threadId: string, env: Record<string, string> = {}, approvalMode?: "full") => {
      Object.assign(process.env, {
        FAKE_ACP_ASK_METHOD: "_x.ai/ask_user_question",
        FAKE_ACP_ASK_PARAMS: JSON.stringify(GROK_ASK),
        FAKE_ACP_ASK_ANSWER: join(scratch, "grok-ask.json"),
        ...env,
      });
      await create(GrokAgentDriver, "ask-question");
      await instance.adapter.sendTurn({ threadId, text: "go", ...(approvalMode ? { approvalMode } : {}) });
    };
    const reply = () => JSON.parse(readFileSync(join(scratch, "grok-ask.json"), "utf8"));

    it("asks every question on one card and keys the answers by Grok's question text", async () => {
      await ask("t-grok-ask");
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({
        requestType: "question",
        tool: "ask_user",
        summary: "Which database? (+2 more questions)",
        questions: [
          { question: "Which database?", options: [{ label: "Redis", description: "In-memory store" }, { label: "Postgres", description: "Relational" }] },
          { question: "Which caches?", multiSelect: true, options: [{ label: "Hot path" }, { label: "Cold path" }] },
          { question: "Anything else?", options: [{ label: "No" }, { label: "Yes" }] },
        ],
      });
      const outcome = await instance.adapter.respondToRequest("t-grok-ask", (opened as { requestId: string }).requestId, {
        behavior: "answer",
        message: "The user answered your questions.\n\nQ: Which database?\nA: Postgres\n\nQ: Which caches?\nA: Hot path, Cold path, and the CDN\n\nQ: Anything else?\nA: Use version 16",
      });
      expect(outcome).toBe("answered");
      await recorder.until((e) => e.type === "turn.completed");
      expect(reply()).toEqual({ result: {
        outcome: "accepted",
        answers: { "Which database?": ["Postgres"], "Which caches?": ["Hot path", "Cold path", "Other"], "Anything else?": ["Other"] },
        annotations: { "Which caches?": { notes: "and the CDN" }, "Anything else?": { notes: "Use version 16" } },
      } });
    });

    it("still asks under Full access, reads multi_select, and accepts the bare method name", async () => {
      await ask("t-grok-ask-full", {
        FAKE_ACP_ASK_METHOD: "x.ai/ask_user_question",
        FAKE_ACP_ASK_PARAMS: JSON.stringify({ ...GROK_ASK, questions: [{ question: "Which caches?", multi_select: true, options: [{ label: "Hot path" }, { label: "Cold path" }] }] }),
      }, "full");
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ requestType: "question", questions: [{ question: "Which caches?", multiSelect: true }] });
      // a multi-select question has no flat one-tap answer
      expect(opened).not.toHaveProperty("choices");
      await instance.adapter.respondToRequest("t-grok-ask-full", (opened as { requestId: string }).requestId, { behavior: "answer", message: "Cold path" });
      await recorder.until((e) => e.type === "turn.completed");
      expect(reply()).toEqual({ result: { outcome: "accepted", answers: { "Which caches?": ["Cold path"] } } });
    });

    it("cancels a denied card and refuses malformed params", async () => {
      await ask("t-grok-ask-deny");
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(await instance.adapter.respondToRequest("t-grok-ask-deny", (opened as { requestId: string }).requestId, { behavior: "deny" })).toBe("rejected");
      expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "user" });
      await recorder.until((e) => e.type === "turn.completed");
      expect(reply()).toEqual({ result: { outcome: "cancelled" } });

      process.env.FAKE_ACP_ASK_PARAMS = JSON.stringify({ ...GROK_ASK, questions: [{ options: [{ label: "Redis" }] }] });
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-grok-ask-deny", text: "again" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(reply()).toMatchObject({ error: { code: -32602 } });
      expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(1);

      // More questions than one card holds: refused whole, not partly answered.
      const seven = Array.from({ length: 7 }, (_, i) => ({ question: `Question ${i}?`, options: [{ label: "Yes" }, { label: "No" }] }));
      process.env.FAKE_ACP_ASK_PARAMS = JSON.stringify({ ...GROK_ASK, questions: seven });
      const many = await instance.adapter.sendTurn({ threadId: "t-grok-ask-deny", text: "seven" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === many.turnId);
      expect(reply()).toMatchObject({ error: { code: -32602, message: "ask needs 1 to 6 distinct questions with question text" } });
      expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(1);

      // Two questions with the same text: Grok keys answers by text, so refused.
      process.env.FAKE_ACP_ASK_PARAMS = JSON.stringify({ ...GROK_ASK, questions: [GROK_ASK.questions[0], GROK_ASK.questions[0]] });
      const twins = await instance.adapter.sendTurn({ threadId: "t-grok-ask-deny", text: "twins" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === twins.turnId);
      expect(reply()).toMatchObject({ error: { code: -32602 } });
      expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(1);
    });

    it("cancels a question that arrives between turns", async () => {
      await ask("t-grok-ask-idle", { FAKE_ACP_ASK_TIMING: "after-result" });
      await recorder.until((e) => e.type === "turn.completed");
      for (let i = 0; i < 80 && !existsSync(join(scratch, "grok-ask.json")); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(reply()).toEqual({ result: { outcome: "cancelled" } });
      expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    });
  });

  it("per-bot Ask runs a legacy full-auto Grok instance in its default permission mode", async () => {
    process.env.FAKE_ACP_MODE = "permission";
    const dump = join(scratch, "ask-permission-overrides-full-auto.json");
    process.env.FAKE_ACP_DUMP = dump;
    instance = await GrokAgentDriver.create({
      instanceId: "grok-ask-override",
      displayName: "Grok Ask Override",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ threadId: "t-ask-permission-override", text: "go", approvalMode: "ask" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    const argv = argvOf(dump);
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");

    await instance.adapter.respondToRequest("t-ask-permission-override", (opened as { requestId: string }).requestId, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("maps Auto-accept edits to Grok's native acceptEdits", async () => {
    await create(GrokAgentDriver);
    const dump = join(scratch, "grok-edits.json");
    process.env.FAKE_ACP_DUMP = dump;
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-grok-edits", text: "go", approvalMode: "edits" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const argv = argvOf(dump);
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
  });

  it.each(["grok-4.7", "grok-4.6", "grok-4.5", "local-model"])(
    "keeps native Grok Auto when selecting and resuming %s",
    async (model) => {
      await create(GrokAgentDriver);
      const agents = { command: "node", args: ["/fixture/agents-proxy.mjs"], env: {} };
      for (const resumeCursor of [undefined, "fake-acp-session"]) {
        const dump = join(scratch, `grok-auto-${resumeCursor ? "resume" : "new"}.json`);
        const threadId = `t-grok-auto-${model}-${resumeCursor ? "resume" : "new"}`;
        process.env.FAKE_ACP_DUMP = dump;
        const { turnId } = await instance.adapter.sendTurn({
          threadId,
          text: "read the roster",
          model,
          effort: "high",
          approvalMode: "auto",
          resumeCursor,
          integrations: {
            agents,
            custom: { agents: { command: "must-not-shadow-agents", args: [], env: {} } },
          },
        });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        const seen = JSON.parse(readFileSync(dump, "utf8"));
        expect(seen.argv).toEqual([
          "--permission-mode", "auto",
          "agent", "-m", model, "--reasoning-effort", "high", "stdio",
        ]);
        const sessionMethod = resumeCursor ? "session/load" : "session/new";
        await flushNativeLog(threadId);
        const sent = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8")
          .trim().split("\n").map((line) => JSON.parse(line))
          .find((entry) => entry.dir === "out" && entry.msg.method === sessionMethod);
        expect(sent.msg.params.mcpServers).toEqual([{ name: "agents", ...agents, env: [] }]);
        expect(JSON.parse(readFileSync(`${dump}.config.json`, "utf8"))).toEqual([
          { method: "session/set_model", params: { sessionId: "fake-acp-session", modelId: model } },
        ]);
        expect(recorder.events.find((e) => e.type === "session.started" && e.turnId === turnId))
          .toMatchObject({ model });
      }
    },
  );

  it("sends Grok session/set_model only when the session runs another model", async () => {
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_SESSION_MODELS = "grok-4.7|Grok 4.7,grok-4.6|Grok 4.6";
    const configCalls = async (threadId: string, model: string) => {
      const dump = join(scratch, `${threadId}.json`);
      process.env.FAKE_ACP_DUMP = dump;
      const { turnId } = await instance.adapter.sendTurn({
        threadId, text: "use a skill", model, approvalMode: "auto",
        integrations: { agents: { command: "node", args: ["/fixture/agents-proxy.mjs"], env: {} } },
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      return existsSync(`${dump}.config.json`) ? JSON.parse(readFileSync(`${dump}.config.json`, "utf8")) : [];
    };
    expect(await configCalls("t-grok-same-model", "grok-4.7")).toEqual([]);
    expect(await configCalls("t-grok-other-model", "grok-4.6")).toEqual([
      { method: "session/set_model", params: { sessionId: "fake-acp-session", modelId: "grok-4.6" } },
    ]);
  });

  it.each([
    ["ask", true, "default"],
    ["full", true, "bypassPermissions"],
    ["custom", true, "default"],
    ["auto", false, "auto"],
  ] as const)("Grok %s with agents mounted=%s overrides a legacy full-auto setting", async (approvalMode, mounted, nativeMode) => {
    instance = await GrokAgentDriver.create({
      instanceId: "grok-mode-override",
      displayName: "Grok",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    const dump = join(scratch, "grok-mode-override.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-grok-mode-override",
      text: "continue",
      approvalMode,
      resumeCursor: "fake-acp-session",
      integrations: mounted ? { agents: { command: "node", args: [], env: {} } } : undefined,
    });
    await recorder.until((e) => e.type === "turn.completed");
    expect(argvOf(dump)).toEqual(["--permission-mode", nativeMode, "agent", "stdio"]);
  });

  it("keeps residual Grok Auto permissions interactive", async () => {
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({
      threadId: "t-grok-auto-permission",
      text: "run the command",
      approvalMode: "auto",
      integrations: { agents: { command: "node", args: [], env: {} } },
    });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "shell" });
    expect(recorder.events.some((e) => e.type === "request.resolved")).toBe(false);
    await instance.adapter.respondToRequest("t-grok-auto-permission", opened.requestId!, { behavior: "deny" });
    expect(await recorder.until((e) => e.type === "request.resolved"))
      .toMatchObject({ behavior: "deny", source: "user" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("grok accepts the grok.com authentication method offered by current CLI versions", async () => {
    process.env.FAKE_ACP_AUTH_METHOD = "grok.com";
    await create(GrokAgentDriver);
    await instance.adapter.sendTurn({ threadId: "t-grok-current-auth", text: "go" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("grok fails closed when the CLI advertises no supported authentication method", async () => {
    await create(GrokAgentDriver, "no-auth");
    await instance.adapter.sendTurn({ threadId: "t-grok-auth", text: "go" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "auth_required" });
    const err = recorder.events.find((e) => e.type === "runtime.error") as { message: string };
    expect(err.message).toMatch(/not signed in/);
  });

  it("grok local inject does not require grok.com login", async () => {
    process.env.FAKE_ACP_MODE = "no-auth";
    mkdirSync(join(scratch, ".grok"), { recursive: true });
    instance = await GrokAgentDriver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: { HOME: scratch, GROK_HOME: join(scratch, ".grok") },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-local-auth", text: "go", model: "omlx::MiniMax-M3-4bit" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  });

  it("declares effort levels for Grok only", async () => {
    await create(GrokAgentDriver);
    expect(instance.adapter.capabilities.effortLevels).toEqual(["low", "medium", "high"]);

    await create(GeminiAgentDriver);
    expect(instance.adapter.capabilities.effortLevels).toBeUndefined();

    await create(KimiAgentDriver);
    expect(instance.adapter.capabilities.effortLevels).toBeUndefined();
  });

  it("passes effort to Grok, and omits the flag when unset", async () => {
    const withEffort = join(scratch, "grok-effort.json");
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_DUMP = withEffort;
    await instance.adapter.sendTurn({ threadId: "t-effort", text: "hi", model: "grok-4.6", effort: "xhigh" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = argvOf(withEffort);
    expect(seen).toContain("--reasoning-effort");
    expect(seen[seen.indexOf("--reasoning-effort") + 1]).toBe("xhigh");

    const without = join(scratch, "grok-no-effort.json");
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_DUMP = without;
    await instance.adapter.sendTurn({ threadId: "t-no-effort", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(argvOf(without)).not.toContain("--reasoning-effort");
  });

  it("puts Grok -m after agent so ACP stdio binds the local slug", async () => {
    const dump = join(scratch, "grok-argv-order.json");
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-argv", text: "hi", model: "grok-4.5", effort: "high" });
    await recorder.until((e) => e.type === "turn.completed");

    const argv = argvOf(dump);
    const agent = argv.indexOf("agent");
    const modelFlag = argv.indexOf("-m");
    const stdio = argv.indexOf("stdio");
    expect(agent).toBeGreaterThan(-1);
    expect(modelFlag).toBeGreaterThan(agent);
    expect(stdio).toBeGreaterThan(modelFlag);
    expect(argv[modelFlag + 1]).toBe("grok-4.5");
    expect(argv.indexOf("--reasoning-effort")).toBeGreaterThan(agent);
    expect(argv.indexOf("--permission-mode")).toBeLessThan(agent);
  });

  it("names a Grok account out of credits, with Grok's own reason, as the account failure it is", async () => {
    // what Cloud routine runs recorded, as far as the aggregate kept it
    const failureFile = join(scratch, "prompt-failure.json");
    process.env.FAKE_ACP_RPC_FAILURE_FILE = failureFile;
    writeFileSync(failureFile, JSON.stringify({ code: -32603, message: "Internal error", data: {
      details: "API error (status 402 Payment Required): Grok Build us…", service: "session", errorName: "APIError",
    } }));
    await create(GrokAgentDriver);
    const ack = await instance.adapter.sendTurn({ threadId: "t-grok-402", text: "Run the morning report" });
    const completed = await recorder.until((e) => e.type === "turn.completed" && e.turnId === ack.turnId);
    const errors = recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === ack.turnId);
    expect(errors).toEqual([expect.objectContaining({
      message: 'Your Grok (SuperGrok) account is out of credits (Grok (SuperGrok) says: "Grok Build us…"). Add credits with Grok (SuperGrok), then run it again.',
      setup: true,
    })]);
    expect(completed).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(completed, "refused after the prompt went out").not.toHaveProperty("unsent");
  });
});
