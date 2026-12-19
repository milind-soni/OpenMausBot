import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs, instanceConfigs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { WORKSPACE_CREDENTIAL_ENV } from "../../credential-env.ts";
import { boxEnvironmentAllows, spawnAllowEnv } from "../../bot-box/env.ts";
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
  });

  it("reads its version from `a0lite info`, since it has no --version", async () => {
    expect(a0liteVersionFromInfo(INFO)).toBe("0.16.0");
    expect(a0liteVersionFromInfo("\u001b[36mA0 Lite: \u001b[0m0.17.1, on Python 3.12.3")).toBe("0.17.1");
    expect(a0liteVersionFromInfo("Error: Unknown command: info")).toBeNull();
    expect(await probeA0Lite(FAKE_CLI, { ...process.env, FAKE_ACP_INFO: INFO })).toMatchObject({ state: "available", version: "0.16.0" });
    expect(await probeA0Lite(FAKE_CLI, { ...process.env, FAKE_ACP_INFO: "some-other-tool 1.0.0" })).toMatchObject({ state: "unavailable", notEngineCli: true });
    expect(await probeA0Lite(join(scratch, "missing-a0lite"), process.env)).toMatchObject({ state: "unavailable", reasonCode: { code: "cli-not-installed-recheck" } });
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

  it("runs `a0lite acp` on the picked model", async () => {
    const { instance, recorder } = await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "a0lite-chat", text: "hello", model: MODEL, approvalMode: "full" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    expect(recorder.events.every((event) => event.provider === "a0liteAgent")).toBe(true);
    const launch = JSON.parse(readFileSync(join(scratch, "launch.json"), "utf8"));
    expect(launch.argv.at(-1)).toBe("acp");
    expect(prompts().at(-1)).toMatchObject({ model: MODEL });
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

  it("keeps This computer to Full access and runs no memory upkeep, since A0 Lite never asks before a tool runs", async () => {
    const { instance } = await create();
    expect(instance.adapter.capabilities?.localComputerMcp).toBe("full-access");
    expect(instance.generateMemoryText).toBeUndefined();
  });
});

it("refuses tool selection, since A0 Lite takes no MCP servers from a session", () => {
  expect(assertToolScopeSupported("a0liteAgent", undefined)).toBeUndefined();
  expect(() => assertToolScopeSupported("a0liteAgent", { allow: ["native:*"] })).toThrow(/tool selection is not supported/);
});
