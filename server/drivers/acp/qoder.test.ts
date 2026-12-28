import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs, instanceConfigs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { assertToolScopeSupported } from "../../../shared/tool-scope-support.ts";
import { BUILT_IN_DRIVERS } from "../builtIn.ts";
import { classifyQoderError, QoderAgentDriver, qoderConfigDir, qoderSignedIn, resolveQoderModels } from "./qoder.ts";

/** Records each spawn's bot-box request; the real spawn still runs. */
const spawns = vi.hoisted(() => [] as Array<{ box?: unknown }>);
vi.mock("../../procs.ts", async (original) => {
  const procs = await original<typeof import("../../procs.ts")>();
  return { ...procs, spawnCli: (...args: Parameters<typeof procs.spawnCli>) => { spawns.push(args[2]); return procs.spawnCli(...args); } };
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const MODELS = "auto,ultimate";
const VARIANTS = JSON.stringify({
  ultimate: { id: "reasoning_effort", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
});
const homeVar = process.platform === "win32" ? "USERPROFILE" : "HOME";

describe("Qoder ACP driver", () => {
  let scratch: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  beforeEach(() => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "omb-qoder-contract-"));
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    recorder = undefined;
    await removeTempDir(scratch);
  });

  async function create(environment: Record<string, string> = {}) {
    instance = await QoderAgentDriver.create({
      instanceId: `qoder-contract-${Math.random().toString(36).slice(2)}`, displayName: "Qoder", enabled: true,
      environment: { FAKE_ACP_MODELS: MODELS, FAKE_ACP_VARIANTS: VARIANTS, FAKE_ACP_EXTRA_CONFIG_IDS: "mode",
        FAKE_ACP_DUMP: join(scratch, "launch.json"), ...environment },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    return { instance, recorder };
  }

  const prompts = () => readFileSync(join(scratch, "launch.json.prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const configCalls = () => JSON.parse(readFileSync(join(scratch, "launch.json.config.json"), "utf8")) as Array<{ method: string; params: any }>;
  const modeValues = () => configCalls().filter((call) => call.params.configId === "mode").map((call) => call.params.value);
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };

  it("is a built-in engine in fresh and existing fleets, without taking a custom engine's `qoder` id", () => {
    expect(BUILT_IN_DRIVERS.some((driver) => driver.driverKind === "qoderAgent")).toBe(true);
    expect(instanceConfigs({}).qoderCli?.driver).toBe("qoderAgent");
    expect(instanceConfigs({}).qoder).toBeUndefined();
    const existing = instanceConfigs({ instances: { claude: { driver: "claudeAgent" } } });
    expect(existing.qoderCli?.driver).toBe("qoderAgent");
    const custom = instanceConfigs({ instances: { claude: { driver: "claudeAgent" }, qoder: { driver: "customAcp", config: { cli: "qodercli", args: ["--acp"] } } } });
    expect(custom.qoder?.driver).toBe("customAcp");
    expect(QoderAgentDriver.models).toEqual({ default: "agent-default", options: [{ id: "agent-default", label: "Qoder default" }] });
  });

  it("is signed in by `qodercli login`'s account file or a personal access token, and by nothing else", () => {
    const home = join(scratch, "home");
    const env = { [homeVar]: home };
    const configDir = join(home, ".qoder");
    expect(qoderConfigDir(env)).toBe(configDir);
    expect(qoderSignedIn(env)).toBe(false);
    // A signed-out run already leaves machine files in .auth.
    write(join(configDir, ".auth", "machine_id"), "fixture");
    expect(qoderSignedIn(env)).toBe(false);
    write(join(configDir, ".auth", "user"), "fixture-login");
    expect(qoderSignedIn(env)).toBe(true);

    const empty = { [homeVar]: join(scratch, "empty") };
    expect(qoderSignedIn({ ...empty, QODER_PERSONAL_ACCESS_TOKEN: " " })).toBe(false);
    expect(qoderSignedIn({ ...empty, QODER_PERSONAL_ACCESS_TOKEN: "fixture-token" })).toBe(true);

    const cliHome = join(scratch, "cli-home");
    expect(qoderConfigDir({ ...empty, QODER_CLI_HOME: cliHome })).toBe(join(cliHome, ".qoder"));
    const own = join(scratch, "own-config");
    expect(qoderConfigDir({ ...empty, QODER_CLI_HOME: cliHome, QODER_CONFIG_DIR: own })).toBe(own);
    write(join(own, ".auth", "user"), "fixture-login");
    expect(qoderSignedIn({ ...empty, QODER_CONFIG_DIR: own })).toBe(true);
  });

  it("lists the advertised models after Qoder's own default, each with its reasoning levels", async () => {
    const catalog = await resolveQoderModels({ ...process.env, FAKE_ACP_MODELS: MODELS, FAKE_ACP_VARIANTS: VARIANTS }, { cli: FAKE_CLI });
    expect(catalog.default).toBe("agent-default");
    expect(catalog.options.map((option) => option.id)).toEqual(["agent-default", ...MODELS.split(",")]);
    expect(catalog.options.find((option) => option.id === "ultimate")?.variants).toEqual([
      { id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" },
    ]);
  });

  it("lets model discovery's box keep the Qoder token the engine vouches for, as a turn's box does", async () => {
    spawns.length = 0;
    await resolveQoderModels({ ...process.env, FAKE_ACP_MODELS: MODELS }, { cli: FAKE_CLI }, ["QODER_PERSONAL_ACCESS_TOKEN"]);
    expect(spawns.at(-1)?.box).toEqual({ allowEnv: ["QODER_PERSONAL_ACCESS_TOKEN"] });
  });

  it("mounts the turn's shared skill folders read-only, and starts a new process when they change", async () => {
    const { instance, recorder } = await create();
    const roots = [join(scratch, "skills-library", "skills", "standup")];
    spawns.length = 0;
    const first = await instance.adapter.sendTurn({ threadId: "qoder-skills", text: "hello", model: "agent-default", skillReadRoots: roots });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
    expect(spawns.at(-1)?.box).toMatchObject({ ro: expect.arrayContaining(roots) });
    const started = spawns.length;
    const second = await instance.adapter.sendTurn({ threadId: "qoder-skills", text: "again", model: "agent-default" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId);
    expect(spawns.length).toBeGreaterThan(started);
    expect((spawns.at(-1)?.box as { ro?: string[] } | undefined)?.ro ?? []).not.toContain(roots[0]);
  });

  it("reads -32000 as a missing login only when Qoder says so", () => {
    expect(classifyQoderError({ code: -32000, message: "Authentication required: Authentication is required." })).toBe("invalid_credentials");
    expect(classifyQoderError({ code: -32000, message: "Authentication required: identity.job.exchange failed: HTTP 400" })).toBe("invalid_credentials");
    expect(classifyQoderError({ code: -32000, message: "session already active" })).toBeUndefined();
    expect(classifyQoderError({ code: -32603, message: "Authentication required" })).toBeUndefined();
    expect(classifyQoderError(null)).toBeUndefined();
  });

  it("starts nothing when the instance is created, so a `qodercli` on PATH costs no launch", async () => {
    await create();
    expect(existsSync(join(scratch, "launch.json"))).toBe(false);
    expect(instance!.models.default).toBe("agent-default");
  });

  it("runs `qodercli --acp` on the picked model and sets Ask permissions every turn", async () => {
    const { instance, recorder } = await create({ QODER_PERSONAL_ACCESS_TOKEN: "fixture-token" });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "qoder-chat", text: "hello", model: "ultimate", approvalMode: "ask" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(recorder.events.every((event) => event.provider === "qoderAgent")).toBe(true);
    const launch = JSON.parse(readFileSync(join(scratch, "launch.json"), "utf8"));
    expect(launch.argv.at(-1)).toBe("--acp");
    expect(modeValues()).toEqual(["default"]);
    expect(prompts().at(-1)).toMatchObject({ model: "ultimate" });
  });

  it("stops the turn before the prompt when Qoder does not confirm the permission mode", async () => {
    const { instance, recorder } = await create({ FAKE_ACP_EMPTY_MODE_ACK: "1" });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "qoder-unconfirmed", text: "hello", model: "agent-default", approvalMode: "ask" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false });
    expect(modeValues()).toEqual(["default"]);
    expect(existsSync(join(scratch, "launch.json.prompts.jsonl"))).toBe(false);
  });

  it("keeps a sign-in refusal of the permission mode a sign-in error, so the turn shows the sign-in note", async () => {
    const { instance, recorder } = await create({
      FAKE_ACP_EXTRA_CONFIG_ERROR: JSON.stringify({ code: -32000, message: "Authentication required: Authentication is required." }),
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "qoder-mode-signed-out", text: "hello", model: "agent-default", approvalMode: "ask" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(existsSync(join(scratch, "launch.json.prompts.jsonl"))).toBe(false);
  });

  it("leaves Qoder on its own default model, and switches to yolo only under Full access", async () => {
    const { instance, recorder } = await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "qoder-full", text: "hello", model: "agent-default", approvalMode: "full" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(configCalls().some((call) => call.params.configId === "model")).toBe(false);
    expect(modeValues()).toEqual(["yolo"]);
  });
});

it("refuses tool selection, since Qoder loads MCP servers from its own settings", () => {
  expect(assertToolScopeSupported("qoderAgent", undefined)).toBeUndefined();
  expect(() => assertToolScopeSupported("qoderAgent", { allow: ["native:*"] })).toThrow(/tool selection is not supported/);
  expect(() => assertToolScopeSupported("qoderAgent", { deny: ["mcp:mail:*"] })).toThrow(/tool selection is not supported/);
});
