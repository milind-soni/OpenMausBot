import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hasNativeAutoReview, supportsApprovalMode } from "../../../shared/approval-mode.ts";
import { formatQuestionAnswers } from "../../../shared/ask-question.ts";
import { assertToolScopeSupported } from "../../../shared/tool-scope-support.ts";
import { distrustHomePrograms } from "../../bot-box/program-trust.ts";
import { ensureDirs, instanceConfigs } from "../../config.ts";
import type { EngineInstall, ProviderInstance, SendTurnInput } from "../../contracts.ts";
import { findCliCandidates, resetPathCache } from "../../env-path.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { BUILT_IN_DRIVERS } from "../builtIn.ts";
import { FxAgentDriver, createFxAgentDriver, isFxKeychainRpcError, parseFxStatusAuth, probeFxStatus } from "./fx.ts";

const CLI = join(import.meta.dirname, "../../testing/fake-fx-cli.ts");
const MODELS = ["gateway/alpha", "gateway/beta"];
const VARIANTS = { id: "effort", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] };
const FX = createFxAgentDriver("linux");

describe("fx ACP", () => {
  let scratch: string;
  let dump: string;
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  beforeEach(() => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "omb-fx-"));
    dump = join(scratch, "acp");
    for (const name of ["FX_AUTO_UPGRADE", "FX_HERDR", "FX_PROVIDER", "FX_MODEL", "FX_REVIEW_MODEL", "AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN", "GEMINI_API_KEY", "OMB_OWN_MCP_HTTP"]) {
      vi.stubEnv(name, undefined);
    }
  });

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await removeTempDir(scratch);
  });

  async function create(environment: Record<string, string> = {}, fullAuto = false, driver = FX) {
    instance = await driver.create({
      instanceId: `fx-test-${randomUUID()}`,
      displayName: "fx",
      enabled: true,
      environment: {
        HOME: scratch, USERPROFILE: scratch, FX_HOME: join(scratch, ".fx"),
        FAKE_FX_LOG: join(scratch, "starts"), FAKE_ACP_DUMP: dump, FAKE_ACP_DUMP_PROMPT: "1",
        FAKE_ACP_RPC_DUMP: dump + ".rpc", FAKE_ACP_IMAGE_CAPABILITY: "1",
        FAKE_ACP_MODELS: MODELS.join(","), FAKE_ACP_MODES: "ask,auto,full-access",
        ...environment,
      },
      config: { cli: CLI, fullAuto },
    });
    recorder = recordEvents(instance.adapter);
  }

  const read = (suffix: string) => JSON.parse(readFileSync(dump + suffix, "utf8"));
  const launches = () => readFileSync(join(scratch, "starts"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const start = (turn: Partial<SendTurnInput> = {}) =>
    instance.adapter.sendTurn({ threadId: "fx-thread", cwd: scratch, text: "hello", model: "agent-default", ...turn });
  async function send(turn: Partial<SendTurnInput> = {}) {
    const { turnId } = await start(turn);
    return recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
  }

  it("registers a custom engine with native review for new and upgraded fleets", async () => {
    expect(BUILT_IN_DRIVERS).toContain(FxAgentDriver);
    expect(instanceConfigs({}).fx?.driver).toBe("fxAgent");
    expect(instanceConfigs({ instances: { claude: { driver: "claudeAgent" } } }).fx?.driver).toBe("fxAgent");
    expect(FxAgentDriver.metadata).toMatchObject({ displayName: "fx", access: "custom" });
    expect(FxAgentDriver.defaultConfig()).toMatchObject({ cli: "fx" });
    expect(hasNativeAutoReview("fxAgent")).toBe(true);
    expect(supportsApprovalMode("fxAgent", "edits")).toBe(false);
    expect(() => assertToolScopeSupported("fxAgent", { deny: ["mcp:mail:*"] })).toThrow(/not supported/);
    await create();
    expect(instance.models).toEqual({ default: "agent-default", options: [{ id: "agent-default", label: "fx default", custom: true }] });
    expect(existsSync(join(scratch, "starts"))).toBe(false);
  });

  it("only offers the macOS and Linux install command and refuses to run on Windows", async () => {
    const { installCommandFor } = await vi.importActual<{ installCommandFor(install: EngineInstall): string | null }>(
      "../../../src/state/engine-install.ts",
    );
    vi.stubGlobal("window", { ogb: { platform: "win32" } });
    for (const platform of ["darwin", "linux"] as const) {
      expect(installCommandFor({ ...FX.install, platform })).toBe("curl -fsSL https://fx.sh/setup.sh | bash");
    }
    const windows = createFxAgentDriver("win32");
    expect(installCommandFor({ ...windows.install, platform: "win32" })).toBeNull();
    expect(FX.install).toMatchObject({ docsUrl: "https://github.com/vercel-labs/fx", signInCommand: "fx login" });
    await create({}, false, windows);
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("macOS or Linux") });
    expect(await send()).toMatchObject({ ok: false, stopReason: "setup_required" });
    expect(existsSync(join(scratch, "starts"))).toBe(false);
  });

  it("switches processes on Full → Auto → Ask, including resumed turns, without a mode setter", async () => {
    await create({}, true);
    for (const approvalMode of ["full", "auto", "ask"] as const) {
      const resumed = approvalMode !== "full";
      expect(await send({ approvalMode, ...(resumed ? { resumeCursor: "fake-acp-session" } : {}) })).toMatchObject({ ok: true });
      const methods = read(".rpc");
      expect(methods).toContain(resumed ? "session/resume" : "session/new");
      expect(methods).not.toContain("session/load");
      expect(methods).not.toContain("session/set_mode");
      expect(methods).not.toContain("session/set_config_option");
    }
    expect(launches().map((entry) => entry.argv)).toEqual(["full-access", "auto", "ask"].map((mode) => ["acp", "--permission-mode", mode]));
    expect(recorder.events.every((event) => event.provider === "fxAgent")).toBe(true);
    expect(existsSync(join(scratch, ".fx", "settings.json"))).toBe(false);
  });

  it.each([[false, "ask"], [true, "full-access"]] as const)("uses fullAuto=%s when the level is absent", async (fullAuto, mode) => {
    await create({}, fullAuto);
    expect(await send()).toMatchObject({ ok: true });
    expect(launches()).toMatchObject([{ argv: ["acp", "--permission-mode", mode], FX_AUTO_UPGRADE: "0", FX_HERDR: "0" }]);
  });

  it("forces FX_AUTO_UPGRADE=0 and FX_HERDR=0 while preserving provider settings and selected credentials", async () => {
    const preserved = { FX_PROVIDER: "gateway", FX_MODEL: "gateway/alpha", FX_REVIEW_MODEL: "gateway/beta" };
    await create({
      ...preserved, FX_AUTO_UPGRADE: "1", FX_HERDR: "1",
      AI_GATEWAY_API_KEY: "fixture", VERCEL_OIDC_TOKEN: "fixture", GEMINI_API_KEY: "fixture",
      ANTHROPIC_API_KEY: "foreign", OMB_OPENAI_API_KEY: "workspace",
    });
    expect(await send()).toMatchObject({ ok: true });
    expect(launches()).toMatchObject([{
      ...preserved, FX_AUTO_UPGRADE: "0", FX_HERDR: "0",
      credentials: ["AI_GATEWAY_API_KEY", "GEMINI_API_KEY", "VERCEL_OIDC_TOKEN"],
    }]);
  });

  it.each([
    ['{"auth":"missing"}', false],
    ['{"kind":"status","auth":"missing"}', false],
    ['{"auth":"fx login","auth_expired":true}', false],
    ['{"auth":"fx login"}', true],
    ['info\n{"kind":"status","auth":"keychain","auth_expired":false}\n', true],
    ['{"kind":"other","auth":"fx login"}', false],
    ['{"unrelated":true}', false],
    ["malformed", false],
  ] as const)("reads a zero-exit status %s", async (status, authenticated) => {
    expect(parseFxStatusAuth(status).authenticated).toBe(authenticated);
    await create({ FAKE_FX_STATUS: status, FX_MODEL: "gateway/alpha" });
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "available", version: "0.0.21", authenticated });
    expect(snapshot.account).toBeUndefined();
    expect(launches()).toContainEqual(expect.objectContaining({ argv: ["status", "--json"], FX_AUTO_UPGRADE: "0", FX_HERDR: "0" }));
  });

  it("trusts fx status --json over raw env keys, empty files, and unrelated provider keys", async () => {
    await create({ GEMINI_API_KEY: "fixture", FAKE_FX_STATUS: '{"kind":"status","auth":"missing"}' });
    const missing = await instance.snapshot();
    expect(missing).toMatchObject({ state: "available", authenticated: false });
    expect(missing.account).toBeUndefined();
    expect(launches()).toContainEqual(expect.objectContaining({ argv: ["status", "--json"], credentials: ["GEMINI_API_KEY"] }));
    await instance.dispose();

    await create({ AI_GATEWAY_API_KEY: "fixture", FAKE_FX_STATUS: '{"kind":"status","auth":"fx login","auth_expired":true}' });
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
    await instance.dispose();

    mkdirSync(join(scratch, ".fx"), { recursive: true });
    writeFileSync(join(scratch, ".fx", "auth.json"), "{}");
    await create({ GEMINI_API_KEY: "fixture", FAKE_FX_STATUS_EXIT: "1" });
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
    await instance.dispose();

    await create({ FX_PROVIDER: "gateway", GEMINI_API_KEY: "fixture", FAKE_FX_STATUS: '{"kind":"status","auth":"fx login"}' });
    const gatewayLogin = await instance.snapshot();
    expect(gatewayLogin).toMatchObject({ state: "available", authenticated: true });
    expect(gatewayLogin.account).toBeUndefined();
    await instance.dispose();

    await create({ AI_GATEWAY_API_KEY: "fixture" });
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true, account: { method: "api-key" } });
    expect(launches()).toContainEqual(expect.objectContaining({ argv: ["status", "--json"], credentials: ["AI_GATEWAY_API_KEY"] }));
    await instance.dispose();

    const geminiStatus = {
      kind: "status",
      model: "gemini-4-hydrogen",
      model_source: "Google",
      auth: "Gemini API key",
      connected_providers: ["google"],
      auth_refreshable: false,
    };
    const methods: Array<string | null> = [];
    for (const status of [undefined, geminiStatus, { ...geminiStatus, auth: "Google AI Ultra plan" }, { kind: "status", auth: "fx login" }]) {
      await create({
        FX_PROVIDER: status?.auth === "fx login" ? "gateway" : "google",
        GEMINI_API_KEY: "fixture",
        ...(status ? { FAKE_FX_STATUS: JSON.stringify(status) } : {}),
      });
      const snapshot = await instance.snapshot();
      expect(snapshot.authenticated).toBe(true);
      methods.push(snapshot.account?.method ?? null);
      await instance.dispose();
    }
    expect(methods).toEqual(["api-key", "api-key", null, null]);
  });

  it("reports inconclusive fx status --json timeouts and kills as unavailable + busy while keeping auth fail-closed", async () => {
    const fast = createFxAgentDriver("linux", { statusTimeoutMs: 200 });
    await create({ FAKE_FX_STATUS_DELAY_MS: "5000" }, false, fast);
    const timedOut = await instance.snapshot();
    expect(timedOut).toMatchObject({ state: "unavailable", busy: true });
    expect(timedOut.reason).toContain("timed out");
    const timedOutProbe = await probeFxStatus({ ...process.env, FAKE_FX_LOG: join(scratch, "probe.jsonl"), FAKE_FX_STATUS_DELAY_MS: "5000" }, CLI, undefined, 200);
    expect(timedOutProbe).toMatchObject({ valid: false, authenticated: false, inconclusive: true });
    await instance.dispose();

    if (process.platform !== "win32") {
      await create({ FAKE_FX_STATUS_SIGNAL: "SIGKILL" });
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", busy: true });
      const killedProbe = await probeFxStatus({ ...process.env, FAKE_FX_LOG: join(scratch, "probe.jsonl"), FAKE_FX_STATUS_SIGNAL: "SIGKILL" }, CLI);
      expect(killedProbe).toMatchObject({ valid: false, authenticated: false, inconclusive: true });
    }
  });

  it.each([
    [-32000, "Authentication required", "auth_required", "fx login", true],
    [-32600, "Saved credential storage is unavailable. Unlock the Keychain.", "rpc_error", "FX_DISABLE_KEYCHAIN=1", false],
    [-32600, "Invalid JSON-RPC request", "rpc_error", "Invalid JSON-RPC request", false],
  ] as const)("separates missing sign-in, keychain storage errors, and generic -32600 (%s %s)", async (code, message, stopReason, expectedText, expectSetup) => {
    expect(isFxKeychainRpcError({ code, message })).toBe(code === -32600 && message.includes("Keychain"));
    const failure = join(scratch, "failure");
    writeFileSync(failure, JSON.stringify({ code, message }));
    await create({ FAKE_ACP_RPC_FAILURE_METHOD: "session/new", FAKE_ACP_RPC_FAILURE_FILE: failure });
    expect(await send()).toMatchObject({ ok: false, stopReason, unsent: true });
    const error = recorder.events.find((event) => event.type === "runtime.error");
    expect(error?.message).toContain(expectedText);
    expect(Boolean(error?.setup)).toBe(expectSetup);
  });

  it.each([
    ["with recovery text", "prior turn context"],
    ["without recovery text", undefined],
  ] as const)("preserves a -32600 Keychain failure on session/resume (%s) without falling back to session/new", async (_label, recoveryText) => {
    await create({
      FAKE_ACP_LOAD_ERROR: JSON.stringify({ code: -32600, message: "Saved credential storage is unavailable. Unlock the Keychain." }),
    });
    expect(await send({ resumeCursor: "fake-acp-session", recoveryText })).toMatchObject({ ok: false, stopReason: "rpc_error", unsent: true });
    const error = recorder.events.find((event) => event.type === "runtime.error");
    expect(error?.message).toContain("FX_DISABLE_KEYCHAIN=1");
    expect(Boolean(error?.setup)).toBe(false);
    expect(read(".rpc")).toContain("session/resume");
    expect(read(".rpc")).not.toContain("session/new");
  });

  it.skipIf(process.platform === "win32")("resolves bare and cwd-relative executables and preserves HTTP, absolute paths, args and env on new and resumed sessions", async () => {
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    writeFileSync(join(scratch, "uvx"), "", { mode: 0o600 });
    writeFileSync(join(bin, "uvx"), "", { mode: 0o755 });
    writeFileSync(join(bin, "tool"), "#!/bin/sh\n", { mode: 0o755 });
    const path = [scratch, bin].join(delimiter);
    const integrations = {
      browser: { command: "node", args: ["/app/harness-mcp-proxy.js", "browser"],
        env: { OMB_HARNESS_URL: "http://127.0.0.1:1234", OMB_MCP_TOKEN_BROWSER: "synthetic" } },
      custom: {
        notes: { command: "uvx", args: ["notes"], env: { PATH: path } },
        relPath: { command: "tool", args: ["--from-rel-path"], env: { PATH: "./bin" } },
        local: { command: "./bin/tool", args: ["--serve"], env: {} },
        files: { command: process.execPath, args: ["files.js"], env: {} },
        search: { command: "node", args: ["search.js"], env: {} },
      },
    };
    await create();
    for (const approvalMode of ["ask", "auto"] as const) {
      const resumed = approvalMode === "auto";
      expect(await send({ approvalMode, integrations, ...(resumed ? { resumeCursor: "fake-acp-session" } : {}) })).toMatchObject({ ok: true });
      expect(read(".rpc")).toContain(resumed ? "session/resume" : "session/new");
      const [browser, notes, relPath, local, files, search] = read(".mcp.json");
      expect(browser).toEqual({ name: "browser", type: "http", url: "http://127.0.0.1:1234/api/internal/mcp-http/browser",
        headers: [{ name: "authorization", value: "Bearer synthetic" }] });
      expect(notes).toEqual({ name: "notes", command: join(bin, "uvx"), args: ["notes"], env: [{ name: "PATH", value: path }] });
      expect(relPath).toEqual({ name: "relPath", command: join(bin, "tool"), args: ["--from-rel-path"], env: [{ name: "PATH", value: "./bin" }] });
      expect(local).toEqual({ name: "local", command: join(bin, "tool"), args: ["--serve"], env: [] });
      expect(files).toEqual({ name: "files", command: process.execPath, args: ["files.js"], env: [] });
      expect(isAbsolute(search.command)).toBe(true);
      expect(search).not.toHaveProperty("type");
    }
    expect(integrations.custom.notes.command).toBe("uvx");
    expect(integrations.custom.local.command).toBe("./bin/tool");
  });

  it.skipIf(process.platform === "win32")("resolves bare MCP commands in HOME program dirs when host HOME programs are distrusted for bot-box", async () => {
    const fakeHome = join(scratch, "boxed-home");
    const localBin = join(fakeHome, ".local", "bin");
    const toolName = "omb-fx-home-only-mcp";
    const toolPath = join(localBin, toolName);
    mkdirSync(localBin, { recursive: true });
    writeFileSync(toolPath, "#!/bin/sh\n", { mode: 0o755 });
    distrustHomePrograms(fakeHome);
    resetPathCache();
    try {
      expect(findCliCandidates(toolName)).toEqual([]);
      await create({ HOME: fakeHome });
      expect(await send({ integrations: { custom: { homeTool: { command: toolName, args: ["--serve"], env: {} } } } })).toMatchObject({ ok: true });
      expect(read(".mcp.json")).toContainEqual({ name: "homeTool", command: toolPath, args: ["--serve"], env: [] });
    } finally {
      distrustHomePrograms(null);
      resetPathCache();
    }
  });

  it.each([
    [undefined, "omb-fixture-missing-executable"],
    ["fake-acp-session", "omb-fixture-missing-executable"],
    [undefined, "./bin/missing-tool"],
    ["fake-acp-session", "./bin"],
    ...(process.platform === "win32" ? [] : [["fake-acp-session", "./bin/nonexec-tool"] as const]),
  ] as const)("refuses an unresolved or non-executable MCP command before sending a session request (cursor %s, %s)", async (resumeCursor, command) => {
    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "nonexec-tool"), "#!/bin/sh\n", { mode: 0o600 });
    await create();
    const missing = { command, args: [], env: { PATH: scratch } };
    expect(await send({ resumeCursor, integrations: { custom: { missing } } })).toMatchObject({ ok: false });
    expect(recorder.events.find((event) => event.type === "runtime.error")?.message).toContain("absolute command path");
    expect(read(".rpc")).toEqual(["initialize"]);
  });

  it("discovers model-specific effort, selects it on a prompt, and never sets mode", async () => {
    await create({ FAKE_ACP_VARIANTS: JSON.stringify({ [MODELS[1]]: VARIANTS }) });
    await instance.refreshModels!();
    expect(instance.models.default).toBe("agent-default");
    expect(instance.models.options.map(({ id }) => id)).toEqual(["agent-default", ...MODELS]);
    expect(instance.models.options.every((option) => option.custom)).toBe(true);
    expect(instance.models.options.at(-1)?.variants).toEqual([{ id: "low", label: "Low" }, { id: "high", label: "High" }]);
    expect(read(".config.json")).toMatchObject([{ params: { configId: "model", value: MODELS[1] } }]);
    expect(await send({ model: MODELS[1], variant: "high", approvalMode: "full" })).toMatchObject({ ok: true });
    expect(read(".selection.json")).toMatchObject({ model: MODELS[1], variant: "high" });
    expect(read(".config.json")).toMatchObject([
      { params: { configId: "model", value: MODELS[1] } }, { params: { configId: "effort", value: "high" } },
    ]);
    expect(launches()[0]).toMatchObject({ argv: ["acp", "--permission-mode", "ask"], FX_AUTO_UPGRADE: "0", FX_HERDR: "0" });
  });

  it("waits for a late config_option_update catalog when session/new initially lists one model", async () => {
    await create({
      FAKE_ACP_MODELS: "gateway/alpha",
      FAKE_ACP_LATE_MODELS: "gateway/alpha,gateway/beta,gateway/gamma",
      FAKE_ACP_LATE_MODELS_MS: "20",
    });
    await instance.refreshModels!();
    expect(instance.models.options.map(({ id }) => id)).toEqual(["agent-default", "gateway/alpha", "gateway/beta", "gateway/gamma"]);
  });

  it("keeps a large gateway catalog and reads another model’s effort only when requested", async () => {
    const models = Array.from({ length: 160 }, (_, index) => `gateway/model-${index}`);
    const last = models.at(-1)!;
    await create({ FAKE_ACP_MODELS: models.join(","), FAKE_ACP_VARIANTS: JSON.stringify({ [last]: VARIANTS }) });
    await instance.refreshModels!();
    expect(instance.models.options.map(({ id }) => id)).toEqual(["agent-default", ...models]);
    expect(read(".rpc")).not.toContain("session/set_config_option");
    expect(await instance.discoverModelVariants!(last)).toBe(true);
    expect(read(".config.json")).toMatchObject([{ params: { configId: "model", value: last } }]);
    expect(instance.models.options.at(-1)?.variants?.map(({ id }) => id)).toEqual(["low", "high"]);
  });

  it("puts large system text and an image on the prompt instead of session setup", async () => {
    await create();
    const system = "x".repeat(65_537);
    const path = join(scratch, "image.png");
    writeFileSync(path, "abc");
    expect(await send({ system, images: [{ path, mime: "image/png", bytes: 3 }] })).toMatchObject({ ok: true });
    expect(read(".session.json")).not.toHaveProperty("systemPrompt");
    expect(read(".prompt.json")).toEqual([{ type: "text", text: system + "\n\nhello" }, { type: "image", mimeType: "image/png", data: "YWJj" }]);
  });

  async function openForm(count: number) {
    const names = Array.from({ length: count }, (_, index) => `answer_${index + 1}`);
    const properties = Object.fromEntries([...names].sort().map((name) => [name, {
      type: "string", title: "Which branch?", oneOf: [{ const: "main", title: "main" }, { const: "dev", title: "dev" }, { const: "Other", title: "Other" }],
    }]));
    const body = count === 1
      ? "Which branch?"
      : names.map((_, index) => `${index + 1}. Which branch?`).join("\n\n");
    await create({
      FAKE_ACP_MODE: "ask-question", FAKE_ACP_ASK_METHOD: "elicitation/create", FAKE_ACP_ASK_ANSWER: dump + ".answer",
      FAKE_ACP_ASK_PARAMS: JSON.stringify({ mode: "form", message: `fx asks: ${body}`,
        requestedSchema: { type: "object", properties, required: names } }),
    });
    await start({ approvalMode: "full" });
    return recorder.until((event) => event.type === "request.opened" || event.type === "turn.completed");
  }

  async function ask(count: number) {
    const opened = await openForm(count);
    if (opened.type !== "request.opened" || !opened.questions || !opened.requestId) throw new Error("Missing fx question card");
    expect(read(".initialize.json").clientCapabilities.elicitation).toEqual({ form: {} });
    expect(opened).toMatchObject({ requestType: "question", tool: "ask_user_question", requiresExplicitApproval: true, declinable: true });
    const { questions, requestId } = opened;
    expect(questions).toHaveLength(count);
    for (const [index, question] of questions.entries()) {
      expect(question).toMatchObject({ question: `${index + 1}. Which branch?`, custom: false,
        options: [{ label: "main" }, { label: "dev" }, { label: "Other" }] });
    }
    return async (answers: string[]) => {
      const message = formatQuestionAnswers(questions, answers.map((answer) => [answer]));
      const outcome = await instance.adapter.respondToRequest("fx-thread", requestId, { behavior: "answer", message });
      await recorder.until((event) => event.type === "turn.completed");
      return { outcome, reply: read(".answer").result };
    };
  }

  it("round-trips Other and the exact choices for all 20 numerically ordered fields", async () => {
    const answer = await ask(20);
    const answers = Array.from({ length: 20 }, (_, index) => index === 1 ? "Other" : index === 9 ? "dev" : "main");
    expect(await answer(answers)).toEqual({ outcome: "answered", reply: { action: "accept",
      content: Object.fromEntries(answers.map((value, index) => [`answer_${index + 1}`, value])) } });
  });

  it("enriches colon-containing option labels and multiline Markdown descriptions from fx asks messages", async () => {
    const message = [
      "fx asks: 1. Pick deploy strategy",
      "- Mode: Fast: Uses cached artifacts",
      "  - Skips full rebuild",
      "  - Keeps existing DB",
      "- Mode: Fast: Extra: Prewarms edge caches",
      "Runs a canary probe before cutover",
      "",
      "2. Target environment?",
      "- Env: Prod: Production cluster",
      "- Env: Staging: Pre-release cluster",
    ].join("\n");
    await create({
      FAKE_ACP_MODE: "ask-question", FAKE_ACP_ASK_METHOD: "elicitation/create", FAKE_ACP_ASK_ANSWER: dump + ".answer",
      FAKE_ACP_ASK_PARAMS: JSON.stringify({
        mode: "form",
        message,
        requestedSchema: {
          type: "object",
          properties: {
            answer_1: {
              type: "string",
              title: "Pick deploy strategy",
              oneOf: [
                { const: "Mode: Fast", title: "Mode: Fast" },
                { const: "Mode: Fast: Extra", title: "Mode: Fast: Extra" },
                { const: "Other", title: "Other" },
              ],
            },
            answer_2: {
              type: "string",
              title: "Target environment?",
              oneOf: [
                { const: "Env: Prod", title: "Env: Prod" },
                { const: "Env: Staging", title: "Env: Staging" },
                { const: "Other", title: "Other" },
              ],
            },
          },
          required: ["answer_1", "answer_2"],
        },
      }),
    });
    await start({ approvalMode: "full" });
    const opened = await recorder.until((event) => event.type === "request.opened");
    if (opened.type !== "request.opened" || !opened.questions || !opened.requestId) throw new Error("Missing fx question card");
    expect(opened).toMatchObject({ requestType: "question", tool: "ask_user_question" });
    expect(opened.questions).toEqual([
      {
        question: "1. Pick deploy strategy",
        custom: false,
        options: [
          { label: "Mode: Fast", description: "Uses cached artifacts\n  - Skips full rebuild\n  - Keeps existing DB" },
          { label: "Mode: Fast: Extra", description: "Prewarms edge caches\nRuns a canary probe before cutover" },
          { label: "Other" },
        ],
      },
      {
        question: "2. Target environment?",
        custom: false,
        options: [
          { label: "Env: Prod", description: "Production cluster" },
          { label: "Env: Staging", description: "Pre-release cluster" },
          { label: "Other" },
        ],
      },
    ]);
    const reply = formatQuestionAnswers(opened.questions, [["Mode: Fast: Extra"], ["Env: Staging"]]);
    expect(await instance.adapter.respondToRequest("fx-thread", opened.requestId, { behavior: "answer", message: reply })).toBe("answered");
    await recorder.until((event) => event.type === "turn.completed");
    expect(read(".answer").result).toEqual({
      action: "accept",
      content: { answer_1: "Mode: Fast: Extra", answer_2: "Env: Staging" },
    });
  });

  it("matches overlapping prefix option descriptions in option order and skips ambiguous lines", async () => {
    const oneOf = ["Mode", "Mode: Fast", "Other"].map((title) => ({ const: title, title }));
    const run = async (message: string) => {
      await create({
        FAKE_ACP_MODE: "ask-question", FAKE_ACP_ASK_METHOD: "elicitation/create", FAKE_ACP_ASK_ANSWER: dump + ".answer",
        FAKE_ACP_ASK_PARAMS: JSON.stringify({
          mode: "form",
          message,
          requestedSchema: { type: "object", required: ["answer_1"], properties: { answer_1: { type: "string", title: "Pick", oneOf } } },
        }),
      });
      await start({ approvalMode: "full" });
      const opened = await recorder.until((event) => event.type === "request.opened");
      if (opened.type !== "request.opened" || !opened.questions || !opened.requestId) throw new Error("Missing fx question card");
      const descriptions = opened.questions[0]!.options?.map((option) => option.description ?? null);
      await instance.adapter.respondToRequest("fx-thread", opened.requestId, { behavior: "deny" });
      await recorder.until((event) => event.type === "turn.completed");
      await instance.dispose();
      return descriptions;
    };

    expect(await run("fx asks: Pick\n- Mode: Fast: standard\n- Mode: Fast: premium")).toEqual(["Fast: standard", "premium", null]);
    expect(await run("fx asks: Pick\n- Mode: Fast: standard")).toEqual([null, null, null]);
  });

  it("excludes fx's synthetic trailing Other option from description matching while keeping Other selectable", async () => {
    const run = async (labels: string[], lines: string[]) => {
      const oneOf = [...labels, "Other"].map((title) => ({ const: title, title }));
      await create({
        FAKE_ACP_MODE: "ask-question", FAKE_ACP_ASK_METHOD: "elicitation/create", FAKE_ACP_ASK_ANSWER: dump + ".answer",
        FAKE_ACP_ASK_PARAMS: JSON.stringify({
          mode: "form",
          message: ["fx asks: Pick", ...lines].join("\n"),
          requestedSchema: { type: "object", required: ["answer_1"], properties: { answer_1: { type: "string", title: "Pick", oneOf } } },
        }),
      });
      await start({ approvalMode: "full" });
      const opened = await recorder.until((event) => event.type === "request.opened");
      if (opened.type !== "request.opened" || !opened.questions || !opened.requestId) throw new Error("Missing fx question card");
      const options = opened.questions[0]!.options ?? [];
      expect(options.at(-1)).toEqual({ label: "Other" });
      const descriptions = options.map((option) => option.description ?? null);
      await instance.adapter.respondToRequest("fx-thread", opened.requestId, { behavior: "deny" });
      await recorder.until((event) => event.type === "turn.completed");
      await instance.dispose();
      return descriptions;
    };

    expect(await run(["Basic", "Other: Manual"], ["- Basic: Keep defaults", "- Other: Manual: Pick a path"]))
      .toEqual(["Keep defaults", "Pick a path", null]);
    expect(await run(["Basic", "Detailed"], ["- Basic: Keep defaults", "- Detailed: Include details", "- Other: Include links"]))
      .toEqual(["Keep defaults", "Include details\n- Other: Include links", null]);
  });

  it("keeps forwarded MCP server forms generic even when a field is named answer_1", async () => {
    await create({
      FAKE_ACP_MODE: "ask-question", FAKE_ACP_ASK_METHOD: "elicitation/create", FAKE_ACP_ASK_ANSWER: dump + ".answer",
      FAKE_ACP_ASK_PARAMS: JSON.stringify({
        mode: "form",
        message: "fx received a form request from MCP server db. Choose target database",
        requestedSchema: {
          type: "object",
          properties: {
            answer_1: {
              type: "string",
              title: "Target database",
              oneOf: [{ const: "primary", title: "Primary" }, { const: "replica", title: "Replica" }],
            },
          },
          required: ["answer_1"],
        },
      }),
    });
    await start({ approvalMode: "full" });
    const opened = await recorder.until((event) => event.type === "request.opened");
    if (opened.type !== "request.opened" || !opened.questions || !opened.requestId) throw new Error("Missing generic MCP question card");
    expect(opened).toMatchObject({ requestType: "question", tool: "mcp" });
    expect(opened.questions).toHaveLength(1);
    expect(opened.questions[0]).toMatchObject({ question: "answer_1", header: "Target database" });
    const reply = formatQuestionAnswers(opened.questions, [["Replica"]]);
    expect(await instance.adapter.respondToRequest("fx-thread", opened.requestId, { behavior: "answer", message: reply })).toBe("answered");
    await recorder.until((event) => event.type === "turn.completed");
    expect(read(".answer").result).toEqual({ action: "accept", content: { answer_1: "replica" } });
  });

  it("declines arbitrary free text even when Other is offered", async () => {
    const answer = await ask(1);
    expect(await answer(["some other branch"])).toEqual({ outcome: "rejected", reply: { action: "decline" } });
  });

  it("declines a form above the fx limit without dropping questions", async () => {
    expect(await openForm(21)).toMatchObject({ type: "turn.completed" });
    expect(read(".answer").result).toEqual({ action: "decline" });
  });
});
