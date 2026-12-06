import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs, instanceConfigs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { assertToolScopeSupported } from "../../../shared/tool-scope-support.ts";
import { BUILT_IN_DRIVERS } from "../builtIn.ts";
import {
  classifyMinimaxCodeError, MinimaxCodeAgentDriver, minimaxCodeDataDir, minimaxCodeSignedIn, resolveMinimaxCodeModels,
} from "./minimax-code.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
// Model ids and effort options as @minimax-ai/code 0.8.2 advertised them.
const MODELS = "m:minimax:MiniMax-M4:v:thinking,m:minimax:MiniMax-M4:v:fast";
const VARIANTS = JSON.stringify({
  "m:minimax:MiniMax-M4:v:thinking": { id: "thinkingEffort", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "low", name: "Low" }, { value: "max", name: "Max" }] },
});
const SAVED_KEY = "minimaxModelSource: minimax_api_key\nminimax_api:\n  baseUrl: https://api.minimax.io\n  apiKey: fixture-key\n";
const homeVar = process.platform === "win32" ? "USERPROFILE" : "HOME";

describe("MiniMax Code ACP driver", () => {
  let scratch: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  beforeEach(() => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "omb-minimax-code-contract-"));
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    recorder = undefined;
    await removeTempDir(scratch);
  });

  async function create(environment: Record<string, string> = {}) {
    instance = await MinimaxCodeAgentDriver.create({
      instanceId: `minimax-code-contract-${Math.random().toString(36).slice(2)}`, displayName: "MiniMax Code", enabled: true,
      environment: { FAKE_ACP_MODELS: MODELS, FAKE_ACP_VARIANTS: VARIANTS, FAKE_ACP_EXTRA_CONFIG_IDS: "permissionMode",
        FAKE_ACP_DUMP: join(scratch, "launch.json"), ...environment },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    return { instance, recorder };
  }

  const prompts = () => readFileSync(join(scratch, "launch.json.prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const configCalls = () => JSON.parse(readFileSync(join(scratch, "launch.json.config.json"), "utf8")) as Array<{ method: string; params: any }>;
  const modeValues = () => configCalls().filter((call) => call.params.configId === "permissionMode").map((call) => call.params.value);
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };

  it("is a built-in engine in fresh and existing fleets, beside the MiniMax API engine", () => {
    expect(BUILT_IN_DRIVERS.some((driver) => driver.driverKind === "minimaxCodeAgent")).toBe(true);
    expect(instanceConfigs({}).minimaxCode?.driver).toBe("minimaxCodeAgent");
    const existing = instanceConfigs({ instances: { claude: { driver: "claudeAgent" } } });
    expect(existing.minimaxCode?.driver).toBe("minimaxCodeAgent");
    expect(MinimaxCodeAgentDriver.models).toEqual({ default: "agent-default", options: [{ id: "agent-default", label: "MiniMax Code default" }] });
  });

  it("is signed in by a key saved with `mcode provider set-minimax-key` or by `mcode login`'s files, and by nothing else", () => {
    const home = join(scratch, "home");
    const env = { [homeVar]: home };
    const dataDir = join(home, ".minimax");
    expect(minimaxCodeDataDir(env)).toBe(dataDir);
    expect(minimaxCodeSignedIn(env)).toBe(false);
    // A fresh install leaves only lock files in the account folder.
    write(join(dataDir, "auth", "prod", "global", "cli", "auth.lock"), "");
    expect(minimaxCodeSignedIn(env)).toBe(false);
    // A key the person typed but did not pick as the model source, or an empty key, is not a sign-in.
    write(join(dataDir, "config.yaml"), "minimax_api:\n  apiKey: fixture-key\n");
    expect(minimaxCodeSignedIn(env)).toBe(false);
    write(join(dataDir, "config.yaml"), "minimaxModelSource: minimax_api_key\nminimax_api:\n  apiKey: \"\"\n");
    expect(minimaxCodeSignedIn(env)).toBe(false);
    write(join(dataDir, "config.yaml"), SAVED_KEY);
    expect(minimaxCodeSignedIn(env)).toBe(true);
    // The key alone in the environment does not sign the CLI in.
    expect(minimaxCodeSignedIn({ [homeVar]: join(scratch, "empty"), MINIMAX_API_KEY: "fixture-key" })).toBe(false);

    const login = join(scratch, "login-data");
    expect(minimaxCodeDataDir({ [homeVar]: home, MINIMAX_DATA_DIR: login })).toBe(login);
    expect(minimaxCodeSignedIn({ [homeVar]: home, MINIMAX_DATA_DIR: login })).toBe(false);
    write(join(login, "auth", "prod", "global", "cli", "auth-state.json"), "{}");
    expect(minimaxCodeSignedIn({ [homeVar]: join(scratch, "empty"), MINIMAX_DATA_DIR: login })).toBe(true);
  });

  it("lists the advertised models after MiniMax Code's own default, each with its thinking levels", async () => {
    const catalog = await resolveMinimaxCodeModels({ ...process.env, FAKE_ACP_MODELS: MODELS, FAKE_ACP_VARIANTS: VARIANTS }, { cli: FAKE_CLI });
    expect(catalog.default).toBe("agent-default");
    expect(catalog.options.map((option) => option.id)).toEqual(["agent-default", ...MODELS.split(",")]);
    expect(catalog.options.find((option) => option.id === "m:minimax:MiniMax-M4:v:thinking")?.variants).toEqual([
      { id: "default", label: "Default" }, { id: "low", label: "Low" }, { id: "max", label: "Max" },
    ]);
  });

  it("reads -32000 as a missing login only when MiniMax Code says so", () => {
    expect(classifyMinimaxCodeError({ code: -32000, message: "Authentication required: Run `mcode login` and try again." })).toBe("invalid_credentials");
    expect(classifyMinimaxCodeError({ code: -32000, message: "session already active" })).toBeUndefined();
    expect(classifyMinimaxCodeError({ code: -32603, message: "Authentication required" })).toBeUndefined();
    expect(classifyMinimaxCodeError(null)).toBeUndefined();
  });

  it("starts nothing when the instance is created, so an `mcode` on PATH costs no launch", async () => {
    await create();
    expect(existsSync(join(scratch, "launch.json"))).toBe(false);
    expect(instance!.models.default).toBe("agent-default");
  });

  it("runs `mcode acp` on the picked model and sets Ask permissions every turn, never the CLI's own `auto`", async () => {
    const dataDir = join(scratch, "data");
    write(join(dataDir, "config.yaml"), SAVED_KEY);
    const { instance, recorder } = await create({ MINIMAX_DATA_DIR: dataDir });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "minimax-code-chat", text: "hello", model: "m:minimax:MiniMax-M4:v:fast", approvalMode: "ask" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(recorder.events.every((event) => event.provider === "minimaxCodeAgent")).toBe(true);
    const launch = JSON.parse(readFileSync(join(scratch, "launch.json"), "utf8"));
    expect(launch.argv.at(-1)).toBe("acp");
    expect(modeValues()).toEqual(["default"]);
    expect(prompts().at(-1)).toMatchObject({ model: "m:minimax:MiniMax-M4:v:fast" });
  });

  it("stops the turn before the prompt when MiniMax Code does not confirm the permission mode", async () => {
    const { instance, recorder } = await create({ FAKE_ACP_EMPTY_MODE_ACK: "1" });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "minimax-code-unconfirmed", text: "hello", model: "agent-default", approvalMode: "ask" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false });
    expect(modeValues()).toEqual(["default"]);
    expect(existsSync(join(scratch, "launch.json.prompts.jsonl"))).toBe(false);
  });

  it("leaves MiniMax Code on its own default model, and bypasses permissions only under Full access", async () => {
    const { instance, recorder } = await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "minimax-code-full", text: "hello", model: "agent-default", approvalMode: "full" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(configCalls().some((call) => call.params.configId === "model")).toBe(false);
    expect(modeValues()).toEqual(["bypassPermissions"]);
    expect(prompts().at(-1)).toMatchObject({ model: "m:minimax:MiniMax-M4:v:thinking" });
  });

  it("refuses a saved tool selection at the turn, even under Full access, before anything reaches mcode", async () => {
    const { instance } = await create();
    await expect(instance.adapter.sendTurn({ threadId: "minimax-code-scoped", text: "hello", model: "agent-default", approvalMode: "full",
      toolScope: { allow: ["native:*"] } })).rejects.toThrow(/tool selection is not supported/);
    expect(existsSync(join(scratch, "launch.json.prompts.jsonl"))).toBe(false);
  });
});

it("refuses tool selection, since mcode loads MCP servers from its own mcp.json and .mcp.json", () => {
  expect(assertToolScopeSupported("minimaxCodeAgent", undefined)).toBeUndefined();
  expect(() => assertToolScopeSupported("minimaxCodeAgent", { allow: ["native:*"] })).toThrow(/tool selection is not supported/);
  expect(() => assertToolScopeSupported("minimaxCodeAgent", { allow: ["native:*", "mcp:agents:*"] })).toThrow(/tool selection is not supported/);
  expect(() => assertToolScopeSupported("minimaxCodeAgent", { deny: ["mcp:mail:*"] })).toThrow(/tool selection is not supported/);
});
