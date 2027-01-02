import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { testCliBinary } from "../../cli-probe.ts";
import { ensureDirs, instanceConfigs, openCodeProviderKeys } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { PROVIDER_CREDENTIAL_ENV, WORKSPACE_CREDENTIAL_ENV } from "../../credential-env.ts";
import { boxEnvironment, boxEnvironmentAllows, spawnAllowEnv } from "../../bot-box/env.ts";
import { signInMasks } from "../../bot-box/sign-in-masks.ts";
import { homedSpawn } from "../../engine-homes/layout.ts";
import { engineCapabilities } from "../../runtime/capabilities.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { assertToolScopeSupported } from "../../../shared/tool-scope-support.ts";
import { BUILT_IN_DRIVERS } from "../builtIn.ts";
import {
  A0LITE_CREDENTIAL_ENV,
  A0LiteAgentDriver,
  a0litePromptText,
  a0liteVersionFromInfo,
  classifyA0LiteError,
  probeA0Lite,
  resolveA0LiteModels,
} from "./a0lite.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const MODEL = "openrouter/fixture-model";
const INFO = "A0 Lite: 0.16.0, on Python 3.13.1\nInstallation: /opt/a0lite\n";

describe("A0 Lite ACP driver", () => {
  let scratch: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  beforeEach(() => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "omb-a0lite-contract-"));
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    recorder = undefined;
    await removeTempDir(scratch);
  });

  async function create(environment: Record<string, string> = {}) {
    instance = await A0LiteAgentDriver.create({
      instanceId: `a0lite-contract-${Math.random().toString(36).slice(2)}`, displayName: "A0 Lite", enabled: true,
      environment: { FAKE_ACP_MODELS: MODEL, FAKE_ACP_INFO: INFO, FAKE_ACP_DUMP: join(scratch, "launch.json"),
        FAKE_ACP_RPC_DUMP: join(scratch, "rpc.json"), ...environment },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    return { instance, recorder };
  }

  const prompts = () => readFileSync(join(scratch, "launch.json.prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const methods = () => JSON.parse(readFileSync(join(scratch, "rpc.json"), "utf8")) as string[];

  it("is a built-in custom engine in fresh and existing fleets, without taking a custom engine's `a0lite` id", () => {
    expect(BUILT_IN_DRIVERS.some((driver) => driver.driverKind === "a0liteAgent")).toBe(true);
    expect(instanceConfigs({}).agentZeroLite?.driver).toBe("a0liteAgent");
    expect(instanceConfigs({ instances: { claude: { driver: "claudeAgent" } } }).agentZeroLite?.driver).toBe("a0liteAgent");
    const custom = instanceConfigs({ instances: { claude: { driver: "claudeAgent" }, a0lite: { driver: "customAcp", config: { cli: "a0lite", args: ["acp"] } } } });
    expect(custom.a0lite?.driver).toBe("customAcp");
    expect(A0LiteAgentDriver.metadata).toMatchObject({ displayName: "A0 Lite", access: "custom" });
    expect(A0LiteAgentDriver.models.default).toBe("agent-default");
    expect(engineCapabilities("a0liteAgent").resume).toBe(true);
  });

  it("passes A0 Lite's provider keys but never the workspace's own", () => {
    expect(A0LITE_CREDENTIAL_ENV).toEqual(expect.arrayContaining(["A0_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY"]));
    for (const key of WORKSPACE_CREDENTIAL_ENV) expect(A0LITE_CREDENTIAL_ENV, key).not.toContain(key);
  });

  it("passes the Agent Zero key only into A0 Lite's own box, and A0 Lite's settings into any", () => {
    expect(boxEnvironmentAllows("A0LITE_HOME")).toBe(true);
    expect(boxEnvironmentAllows("A0_API_KEY")).toBe(false);
    expect(spawnAllowEnv({}, { A0_API_KEY: "k" }, A0LITE_CREDENTIAL_ENV)).toEqual(["A0_API_KEY"]);
    expect(spawnAllowEnv({}, { A0_API_KEY: "k" }, ["QODER_PERSONAL_ACCESS_TOKEN"])).toEqual([]);
    // Not a billing identity another CLI reads: kept out of the list OMP's credentials derive from, and OpenCode keeps a saved one.
    expect(PROVIDER_CREDENTIAL_ENV).not.toContain("A0_API_KEY");
    expect(openCodeProviderKeys({ opencodeGo: { providerKeys: { A0_API_KEY: "k" } } })).toEqual({ A0_API_KEY: "k" });
  });

  it("carries every provider key A0 Lite reads into its own box, and the ones no engine prefix admits into no other", () => {
    const env = Object.fromEntries(A0LITE_CREDENTIAL_ENV.map((key) => [key, "k"]));
    const boxed = boxEnvironment(env, new Set(), new Set(spawnAllowEnv({}, env, A0LITE_CREDENTIAL_ENV)));
    expect(Object.keys(boxed).sort()).toEqual([...A0LITE_CREDENTIAL_ENV].sort());
    for (const key of ["A0_API_KEY", "VENICE_API_KEY", "DEEPSEEK_API_KEY", "TOGETHER_API_KEY", "BEDROCK_API_KEY"]) {
      expect(boxEnvironment(env, new Set(), new Set(spawnAllowEnv({}, env, ["MISTRAL_API_KEY"]))), key).not.toHaveProperty(key);
    }
  });

  it("hides A0 Lite's own key file from every other engine's box, and keeps it for A0 Lite's", () => {
    const home = join(scratch, "home"), dataDir = join(home, ".openmausbot"), keys = join(home, ".a0lite", "config", ".a0lite", ".env");
    mkdirSync(dirname(keys), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(keys, "VENICE_API_KEY=fixture\n");
    const real = realpathSync(keys);
    expect(signInMasks({ home, dataDir, env: { HOME: home }, engine: "ompAgent" }).masked).toContain(real);
    const own = signInMasks({ home, dataDir, env: { HOME: home }, engine: "a0liteAgent" });
    expect(own.own).toContain(real);
    expect(own.masked).not.toContain(real);
    // A Team Cloud audience's engine home gets the team's file where A0 Lite looks for it, A0LITE_HOME included.
    const audience = join(scratch, "audience");
    expect(homedSpawn({ HOME: home }, { dataDir, serverHome: home, home: audience }).shared)
      .toContainEqual({ source: join(home, ".a0lite", "config", ".a0lite", ".env"), target: join(audience, ".a0lite", "config", ".a0lite", ".env") });
    const custom = join(home, "a0-instance");
    expect(homedSpawn({ HOME: home, A0LITE_HOME: custom }, { dataDir, serverHome: home, home: audience }).shared)
      .toContainEqual({ source: join(custom, "config", ".a0lite", ".env"), target: join(audience, "a0-instance", "config", ".a0lite", ".env") });
  });

  it("reads its version from `a0lite info`, since it has no --version", async () => {
    expect(a0liteVersionFromInfo(INFO)).toBe("0.16.0");
    expect(a0liteVersionFromInfo("\u001b[36mA0 Lite: \u001b[0m0.17.1, on Python 3.12.3")).toBe("0.17.1");
    expect(a0liteVersionFromInfo("Error: Unknown command: info")).toBeNull();
    expect(await probeA0Lite(FAKE_CLI, { ...process.env, FAKE_ACP_INFO: INFO })).toMatchObject({ state: "available", version: "0.16.0" });
    expect(await probeA0Lite(FAKE_CLI, { ...process.env, FAKE_ACP_INFO: "some-other-tool 1.0.0" })).toMatchObject({ state: "unavailable", notEngineCli: true });
    expect(await probeA0Lite(join(scratch, "missing-a0lite"), process.env)).toMatchObject({ state: "unavailable", reasonCode: { code: "cli-not-installed-recheck" } });
  });

  it("passes Settings' CLI test with `a0lite info`, and refuses a program that names no A0 Lite version", async () => {
    const saved = process.env.FAKE_ACP_INFO;
    try {
      process.env.FAKE_ACP_INFO = INFO;
      expect(await testCliBinary(FAKE_CLI, A0LiteAgentDriver, () => null)).toEqual({ ok: true, version: "0.16.0" });
      process.env.FAKE_ACP_INFO = "some-other-tool 1.0.0";
      expect(await testCliBinary(FAKE_CLI, A0LiteAgentDriver, () => null)).toMatchObject({ ok: false, message: expect.stringContaining(" info"), messageCode: { code: "cli-not-engine", params: { command: "info" } } });
    } finally {
      if (saved === undefined) delete process.env.FAKE_ACP_INFO; else process.env.FAKE_ACP_INFO = saved;
    }
  });

  it("lists A0 Lite's own default first, then the model it reports in use", async () => {
    const catalog = await resolveA0LiteModels({ ...process.env, FAKE_ACP_MODELS: MODEL }, { cli: FAKE_CLI });
    expect(catalog.default).toBe("agent-default");
    expect(catalog.options.map((option) => option.id)).toEqual(["agent-default", MODEL]);
    expect(catalog.options.every((option) => option.custom)).toBe(true);
  });

  it("starts nothing when the instance is created, so an `a0lite` on PATH costs no launch", async () => {
    await create();
    expect(existsSync(join(scratch, "launch.json"))).toBe(false);
  });

  it("runs `a0lite acp` on the picked model, with the Agent Zero key the server holds", async () => {
    const saved = process.env.A0_API_KEY;
    try {
      process.env.A0_API_KEY = "server-a0-key";
      const { instance, recorder } = await create();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "a0lite-chat", text: "hello", model: MODEL, approvalMode: "full" });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      expect(recorder.events.every((event) => event.provider === "a0liteAgent")).toBe(true);
      const launch = JSON.parse(readFileSync(join(scratch, "launch.json"), "utf8"));
      expect(launch.argv.at(-1)).toBe("acp");
      expect(launch.env.A0_API_KEY).toBe("server-a0-key");
      expect(prompts().at(-1)).toMatchObject({ model: MODEL });
    } finally {
      if (saved === undefined) delete process.env.A0_API_KEY; else process.env.A0_API_KEY = saved;
    }
  });

  it("keeps Qoder's token out of A0 Lite, unless A0 Lite's own environment saved it", async () => {
    const saved = process.env.QODER_PERSONAL_ACCESS_TOKEN;
    try {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "server-qoder-token";
      const launched = async (environment: Record<string, string>, threadId: string) => {
        const { instance, recorder } = await create(environment);
        const { turnId } = await instance.adapter.sendTurn({ threadId, text: "hello", model: MODEL, approvalMode: "full" });
        await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
        await instance.dispose();
        return JSON.parse(readFileSync(join(scratch, "launch.json"), "utf8")).env as Record<string, string>;
      };
      expect((await launched({}, "a0lite-qoder-server")).QODER_PERSONAL_ACCESS_TOKEN).toBeUndefined();
      expect((await launched({ QODER_PERSONAL_ACCESS_TOKEN: "saved-qoder-token" }, "a0lite-qoder-saved")).QODER_PERSONAL_ACCESS_TOKEN).toBe("saved-qoder-token");
    } finally {
      if (saved === undefined) delete process.env.QODER_PERSONAL_ACCESS_TOKEN; else process.env.QODER_PERSONAL_ACCESS_TOKEN = saved;
    }
  });

  it("resumes a thread's A0 Lite session with session/resume, which is all A0 Lite offers", async () => {
    const { instance, recorder } = await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "a0lite-resume", text: "hello again", model: "agent-default", approvalMode: "full", resumeCursor: "fake-acp-session" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(methods()).toContain("session/resume");
    expect(methods()).not.toContain("session/load");
  });

  it("sends a message that starts with `/` as text, never as an A0 Lite command", () => {
    expect(a0litePromptText({ text: "/update -y" })).toBe("Message:\n/update -y");
    expect(a0litePromptText({ text: "  /model x" })).toBe("Message:\n  /model x");
    expect(a0litePromptText({ text: "use /tmp please" })).toBe("use /tmp please");
    expect(a0litePromptText({ system: "You are a bot.", text: "/help" })).toBe("You are a bot.\n\n/help");
  });

  it("reads A0 Lite's missing model as the setup note, and no other -32603", async () => {
    expect(classifyA0LiteError({ code: -32603, message: "No model is set. Run /model to choose one." })).toBe("invalid_credentials");
    expect(classifyA0LiteError({ code: -32603, message: "A message is being answered" })).toBeUndefined();
    expect(classifyA0LiteError(null)).toBeUndefined();
    const failure = join(scratch, "failure.json");
    writeFileSync(failure, JSON.stringify({ code: -32603, message: "No model is set. Run /model to choose one." }));
    const { instance, recorder } = await create({ FAKE_ACP_RPC_FAILURE_FILE: failure });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "a0lite-no-model", text: "hello", model: "agent-default", approvalMode: "full" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false, stopReason: "auth_required" });
  });

  it("advertises none of MausBot's tools, This computer included, and runs no memory upkeep, since A0 Lite takes no MCP and never asks", async () => {
    const { instance } = await create();
    expect(instance.adapter.capabilities).toMatchObject({
      agentsMcp: false, customMcp: false, computerMcp: false, composioMcp: false, browserMcp: false,
      dataMcp: false, emailMcp: false, deviceMcp: false, localComputerMcp: false,
    });
    expect(instance.generateMemoryText).toBeUndefined();
  });

  it("refuses a turn below Full access before launching, since its terminal would run without an approval card", async () => {
    const { instance } = await create();
    for (const approvalMode of ["ask", "edits", "auto"] as const) {
      await expect(instance.adapter.sendTurn({ threadId: `a0lite-${approvalMode}`, text: "rm -rf build", model: MODEL, approvalMode }), approvalMode)
        .rejects.toThrow(/only runs at Full access/);
    }
    await expect(instance.adapter.sendTurn({ threadId: "a0lite-unset", text: "hello", model: MODEL })).rejects.toThrow(/only runs at Full access/);
    expect(existsSync(join(scratch, "launch.json"))).toBe(false);
  });
});

it("refuses tool selection, since A0 Lite takes no MCP servers from a session", () => {
  expect(assertToolScopeSupported("a0liteAgent", undefined)).toBeUndefined();
  expect(() => assertToolScopeSupported("a0liteAgent", { allow: ["native:*"] })).toThrow(/tool selection is not supported/);
});
