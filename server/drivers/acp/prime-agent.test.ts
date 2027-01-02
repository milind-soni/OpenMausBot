import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TOOL_SCOPE_SUPPORT } from "../../../shared/tool-scope-support.ts";
import { boxEnvironment, spawnAllowEnv } from "../../bot-box/env.ts";
import { planBox } from "../../bot-box/plan.ts";
import { ensureDirs, instanceConfigs } from "../../config.ts";
import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";
import { stripProviderCredentialEnv } from "../../credential-env.ts";
import { readyToRun } from "../../default-model-selection.ts";
import { engineHomes } from "../../engine-homes/engine-homes.ts";
import { Store } from "../../store.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { BUILT_IN_DRIVERS } from "../builtIn.ts";
import { discoverAcpModels } from "./custom-model-catalog.ts";
import {
  classifyPrimeAgentError, PRIME_AGENT_MCP_PROMPT_NOTE, PrimeAgentDriver, primeAgentDaemonSocket, primeAgentSessionDir, primeAgentSignedIn,
  resolvePrimeAgentModels,
} from "./prime-agent.ts";

const spawns = vi.hoisted(() => [] as Array<{
  args: readonly string[];
  env?: Record<string, string | undefined>;
  box?: { allowEnv?: readonly string[]; engine?: string };
}>);
vi.mock("../../procs.ts", async (original) => {
  const procs = await original<typeof import("../../procs.ts")>();
  return {
    ...procs,
    spawnCli: (...args: Parameters<typeof procs.spawnCli>) => {
      spawns.push({ args: args[1], env: args[2]?.env, box: typeof args[2]?.box === "object" ? args[2].box : undefined });
      return procs.spawnCli(...args);
    },
    execCliBoxed: (...args: Parameters<typeof procs.execCliBoxed>) => {
      spawns.push({ args: args[1], env: args[2].env, box: typeof args[2].box === "object" ? args[2].box : undefined });
      return procs.execCliBoxed(...args);
    },
  };
});

const cli = fileURLToPath(new URL("../../testing/fake-prime-agent.ts", import.meta.url));
const FIRST = '["prime-inference","PrimeIntellect/INTELLECT-4"]';
const SECOND = '["alternate","PrimeIntellect/INTELLECT-4"]';
const PLAIN = '["openai","gpt-5-nano"]';
const CF_MODEL = '["cloudflare-workers-ai","@cf/deepseek-ai/deepseek-v4-flash-0731"]';
const TILDE_MODEL = '["openrouter","~anthropic/claude-fable-latest"]';
const levels = (ids: string[]) => ids.map((id) => ({ id, label: id }));
const threadId = "prime-thread";
const processGone = (pid: number) => {
  try { process.kill(pid, 0); return false; } catch (error: any) { return error?.code === "ESRCH"; }
};

describe("Prime Agent over ACP", () => {
  let scratch: string;
  let log: string;
  let instanceId: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;
  beforeEach(() => {
    ensureDirs();
    spawns.length = 0;
    scratch = mkdtempSync(join(tmpdir(), "omb-prime-contract-"));
    log = join(scratch, "requests.jsonl");
    instanceId = `prime-${randomUUID()}`;
    vi.stubEnv("PRIME_AGENT_TELEMETRY", undefined);
    vi.stubEnv("OMB_OWN_MCP_HTTP", undefined);
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    recorder = undefined;
    engineHomes.stop();
    vi.unstubAllEnvs();
    await removeTempDir(scratch);
  });
  const entries = (method?: string) => readFileSync(log, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line)).filter((row) => !method || row.method === method);
  const environment = () => ({ HOME: scratch, USERPROFILE: scratch, FAKE_PRIME_LOG: log,
    PRIME_API_KEY: "fixture-key", PRIME_TEAM_ID: "fixture-team", ANTHROPIC_API_KEY: "fixture-provider",
    OPENCODE_API_KEY: "workspace-fixture", OMB_OPENAI_API_KEY: "workspace-fixture" });
  async function create(extra: Record<string, string> = {}) {
    instance = await PrimeAgentDriver.create({
      instanceId, displayName: "Prime Agent", enabled: true, environment: { ...environment(), ...extra },
      config: { cli, fullAuto: true, workspace: scratch },
    });
    recorder = recordEvents(instance.adapter);
    return { instance, recorder };
  }
  async function turn(overrides: Partial<SendTurnInput> = {}) {
    const { turnId } = await instance!.adapter.sendTurn({ threadId, text: "hello", model: "agent-default", ...overrides });
    return recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId);
  }

  it("registers a custom engine in fresh and saved fleets without spawning at startup", async () => {
    expect(BUILT_IN_DRIVERS).toContain(PrimeAgentDriver);
    expect(PrimeAgentDriver.driverKind).toBe("primeAgent");
    expect(PrimeAgentDriver.metadata).toMatchObject({ displayName: "Prime Agent", access: "custom" });
    expect(PrimeAgentDriver.defaultConfig!()).toMatchObject({ cli: "prime-agent" });
    expect(PrimeAgentDriver.install).toMatchObject({ signInCommand: "prime-agent", docsUrl: expect.stringContaining("prime-agent") });
    expect(instanceConfigs({}).prime?.driver).toBe("primeAgent");
    expect(instanceConfigs({ instances: { claude: { driver: "claudeAgent" } } }).prime?.driver).toBe("primeAgent");
    const { instance } = await create();
    expect(instance.models.options).toEqual([expect.objectContaining({ id: "agent-default", custom: true })]);
    expect(instance.modelsUnconfirmed).toBe(true);
    expect(existsSync(log)).toBe(false);
  });

  it("reads the advertised tuple and thought levels, probes variants including off-only models, isolates discovery agent dir, and terminates detached discovery workers", async () => {
    const ownSocket = join(scratch, "own.sock");
    const customAgentDir = join(scratch, "custom-agent-dir");
    mkdirSync(customAgentDir, { recursive: true });
    writeFileSync(join(customAgentDir, "auth.json"), JSON.stringify({ "prime-inference": { type: "api_key", key: "stored" } }));
    writeFileSync(join(customAgentDir, "models.json"), JSON.stringify({ providers: {} }));
    writeFileSync(join(customAgentDir, "settings.json"), "{}");
    const { instance } = await create({ PRIME_AGENT_DAEMON_SOCKET: ownSocket, PRIME_AGENT_CODING_AGENT_DIR: customAgentDir });
    await instance.refreshModels!();
    expect(instance.models).toMatchObject({ default: "agent-default", options: [
      { id: "agent-default", custom: true },
      { id: FIRST, provider: "prime-inference", label: "INTELLECT-4 (prime-inference)", custom: true,
        variants: levels(["off", "low", "medium", "high", "max"]) },
      { id: SECOND, provider: "alternate", custom: true },
      { id: PLAIN, provider: "openai", custom: true },
    ] });
    expect(await instance.discoverModelVariants!(SECOND)).toBe(true);
    expect(instance.models.options[2]?.variants).toEqual(levels(["off", "high"]));
    expect(await instance.discoverModelVariants!(PLAIN)).toBe(true);
    expect(instance.models.options[3]?.variants).toEqual([]);
    const launches = entries("launch");
    const shutdowns = entries("shutdown");
    expect(launches).toHaveLength(3);
    expect(new Set(launches.map(({ socket }) => socket)).size).toBe(3);
    expect(shutdowns).toHaveLength(3);
    launches.forEach(({ argv, cwd, socket, agentDir, seededAuth, seededModels, seededSettings, workerPid, telemetry, workspaceKey }, index) => {
      expect(cwd).not.toBe(scratch);
      expect(socket).not.toBe(ownSocket);
      expect(agentDir).toBe(join(cwd, "agent"));
      expect(agentDir).not.toBe(customAgentDir);
      expect({ seededAuth, seededModels, seededSettings }).toEqual({ seededAuth: true, seededModels: true, seededSettings: true });
      expect(typeof workerPid).toBe("number");
      if (process.platform !== "win32") expect(socket).toBe(join(cwd, "acp.sock"));
      const targetFlags = index === 1 ? ["--provider", "alternate", "--model", "PrimeIntellect/INTELLECT-4"]
        : index === 2 ? ["--provider", "openai", "--model", "gpt-5-nano"]
        : [];
      expect(argv).toEqual(["--mode", "acp", "--no-session", "--daemon-socket", socket, "--cwd", cwd, ...targetFlags]);
      expect(telemetry).toBe("0");
      expect(workspaceKey).toBe(false);
      expect(entries("session/new")[index]).toMatchObject({ cwd, mounts: [] });
      expect(shutdowns[index]).toMatchObject({ argv: ["shutdown", "--force"], socket, agentDir, workerPid, workerStopped: true });
      expect(processGone(workerPid)).toBe(true);
      expect(existsSync(cwd)).toBe(false);
    });
    expect(readFileSync(join(customAgentDir, "settings.json"), "utf8")).toBe("{}");
    expect(existsSync(join(customAgentDir, "daemon-workers"))).toBe(false);
    expect(entries("session/prompt")).toEqual([]);
    expect(entries("session/set_config_option")).toEqual([]);
    const catalog = instance.models;
    await instance.dispose();
    expect((await create()).instance.models).toEqual(catalog);
    expect(entries("launch")).toHaveLength(3);
  });

  it("preserves instance-configured env vars in box allowEnv during discovery and shutdown while keeping provider keys stripped on shutdown", async () => {
    const { instance } = await create({ MY_PROVIDER_TOKEN: "custom-secret" });
    await instance.refreshModels!();
    spawns.length = 0;
    expect(await instance.discoverModelVariants!(SECOND)).toBe(true);
    const discoverySpawn = spawns.find((call) => call.args.includes("--no-session"));
    const shutdownSpawn = spawns.find((call) => call.args[0] === "shutdown");
    const discoveryAllowEnv = discoverySpawn?.box?.allowEnv ?? [];
    const shutdownAllowEnv = shutdownSpawn?.box?.allowEnv ?? [];
    expect(discoveryAllowEnv).toEqual(expect.arrayContaining(["MY_PROVIDER_TOKEN", "FAKE_PRIME_LOG"]));
    expect(shutdownSpawn?.box?.engine).toBe("primeAgent");
    expect(shutdownAllowEnv).toEqual(expect.arrayContaining([
      "MY_PROVIDER_TOKEN", "FAKE_PRIME_LOG", "PRIME_AGENT_DAEMON_SOCKET", "PRIME_AGENT_CODING_AGENT_DIR",
    ]));
    expect(boxEnvironment({ MY_PROVIDER_TOKEN: "custom-secret", FAKE_PRIME_LOG: log }, new Set(), new Set(discoveryAllowEnv))).toEqual({
      MY_PROVIDER_TOKEN: "custom-secret",
      FAKE_PRIME_LOG: log,
    });
    const boxedShutdownEnv = boxEnvironment(shutdownSpawn?.env ?? {}, new Set(), new Set(shutdownAllowEnv));
    expect(boxedShutdownEnv).toMatchObject({
      MY_PROVIDER_TOKEN: "custom-secret",
      FAKE_PRIME_LOG: log,
      PRIME_AGENT_DAEMON_SOCKET: shutdownSpawn?.env?.PRIME_AGENT_DAEMON_SOCKET,
      PRIME_AGENT_CODING_AGENT_DIR: shutdownSpawn?.env?.PRIME_AGENT_CODING_AGENT_DIR,
    });
    expect(boxedShutdownEnv.PRIME_API_KEY).toBeUndefined();
    expect(boxedShutdownEnv.PRIME_TEAM_ID).toBeUndefined();
    expect(boxedShutdownEnv.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("sanitizes OAuth refresh tokens and extends expiry in discovery auth.json without touching the source file", async () => {
    const oauthAgentDir = join(scratch, "oauth-discovery-source");
    mkdirSync(oauthAgentDir, { recursive: true });
    const sourceAuthPath = join(oauthAgentDir, "auth.json");
    const originalAuth = {
      "openai-codex": { type: "oauth", access: "acc-old", refresh: "rt-rotating-secret", expires: 1, accountId: "acct-1" },
      "prime-inference": { type: "api_key", key: "stored" },
    };
    const originalJson = JSON.stringify(originalAuth);
    writeFileSync(sourceAuthPath, originalJson);

    const before = Date.now();
    await resolvePrimeAgentModels({ ...process.env, ...environment(), PRIME_AGENT_CODING_AGENT_DIR: oauthAgentDir }, { cli });
    const launch = entries("launch").at(-1);
    expect(launch?.seededAuth).toBe(true);
    const discoveryAuth = JSON.parse(launch?.seededAuthContent);
    expect(Object.prototype.hasOwnProperty.call(discoveryAuth["openai-codex"], "refresh")).toBe(false);
    expect(discoveryAuth["openai-codex"]).toMatchObject({ type: "oauth", access: "acc-old", accountId: "acct-1" });
    expect(Number.isSafeInteger(discoveryAuth["openai-codex"].expires)).toBe(true);
    expect(discoveryAuth["openai-codex"].expires).toBeGreaterThanOrEqual(before + 86_400_000);
    expect(discoveryAuth["prime-inference"]).toEqual({ type: "api_key", key: "stored" });
    expect(JSON.parse(readFileSync(sourceAuthPath, "utf8"))).toEqual(originalAuth);

    for (const invalid of ["{not-json", "[]"]) {
      writeFileSync(sourceAuthPath, invalid);
      await resolvePrimeAgentModels({ ...process.env, ...environment(), PRIME_AGENT_CODING_AGENT_DIR: oauthAgentDir }, { cli });
      expect(entries("launch").at(-1)?.seededAuth).toBe(false);
      expect(readFileSync(sourceAuthPath, "utf8")).toBe(invalid);
    }
  });

  it("normalizes a relative PRIME_AGENT_CODING_AGENT_DIR identically for readiness, discovery, and turns", async () => {
    const relRoot = mkdtempSync(join(isAbsolute(relative(process.cwd(), scratch)) ? process.cwd() : scratch, ".omb-prime-rel-"));
    try {
      const targetDir = join(relRoot, "agent");
      const turnCwd = join(scratch, "other-workspace");
      mkdirSync(targetDir, { recursive: true });
      mkdirSync(turnCwd, { recursive: true });
      writeFileSync(join(targetDir, "auth.json"), JSON.stringify({ "prime-inference": { type: "api_key", key: "stored" } }));
      writeFileSync(join(targetDir, "models.json"), JSON.stringify({ providers: {} }));
      const relDir = relative(process.cwd(), targetDir);
      expect(isAbsolute(relDir)).toBe(false);
      const expectedAbs = resolve(relDir);

      instance = await PrimeAgentDriver.create({
        instanceId, displayName: "Prime Agent", enabled: true,
        environment: { HOME: scratch, USERPROFILE: scratch, FAKE_PRIME_LOG: log, PRIME_AGENT_CODING_AGENT_DIR: relDir },
        config: { cli, fullAuto: true, workspace: turnCwd },
      });
      recorder = recordEvents(instance.adapter);

      expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
      await instance.refreshModels!();
      expect(entries("launch")[0]).toMatchObject({ seededAuth: true, seededModels: true });

      expect(await turn({ cwd: turnCwd })).toMatchObject({ ok: true });
      const turnLaunch = entries("launch").at(-1);
      expect(turnLaunch?.agentDir).toBe(expectedAbs);
      expect(turnLaunch?.seededAuth).toBe(true);
      expect(turnLaunch?.seededModels).toBe(true);
    } finally {
      await removeTempDir(relRoot);
    }
  });

  it("stops the pinned daemon and detached worker even when session/new refuses discovery, and preserves original discovery errors when shutdown also fails", async () => {
    const { instance } = await create({ FAKE_PRIME_DISCOVERY_FAIL: "1" });
    await instance.refreshModels!();
    expect(instance.modelsUnreadable).toBe("signedOut");
    const { cwd, socket, agentDir, workerPid } = entries("launch")[0];
    expect(entries("shutdown")).toMatchObject([{ socket, agentDir, workerPid, workerStopped: true }]);
    expect(processGone(workerPid)).toBe(true);
    expect(existsSync(cwd)).toBe(false);
    await instance.dispose();

    const { instance: failedShutdown } = await create({ FAKE_PRIME_DISCOVERY_FAIL: "1", FAKE_PRIME_SHUTDOWN_FAIL: "1" });
    await failedShutdown.refreshModels!();
    expect(failedShutdown.modelsUnreadable).toBe("signedOut");
    expect(existsSync(entries("launch")[1].cwd)).toBe(false);

    await expect(resolvePrimeAgentModels({ ...process.env, ...environment() }, { cli: join(scratch, "missing-prime-agent") }))
      .rejects.toThrow("Could not start the ACP agent for model discovery.");
  });

  it("applies identical audience-home resolution to discovery launch and shutdown without leaking workers", async () => {
    const dataDir = join(scratch, "data");
    const env = { ...process.env, ...environment() };
    engineHomes.start({
      dataDir,
      serverHome: scratch,
      audienceOf: () => "team",
      threads: () => [],
      env,
      log: () => {},
    });
    const catalog = await engineHomes.within("t-team", () => resolvePrimeAgentModels(env, { cli }));
    expect(catalog.options.length).toBeGreaterThan(1);
    const launch = entries("launch")[0];
    const shutdown = entries("shutdown")[0];
    expect(launch.agentDir.startsWith(join(dataDir, "engine-homes", "team"))).toBe(true);
    expect(shutdown).toMatchObject({ socket: launch.socket, agentDir: launch.agentDir, workerPid: launch.workerPid, workerStopped: true });
    expect(processGone(launch.workerPid)).toBe(true);
    expect(existsSync(launch.agentDir)).toBe(false);
    expect(existsSync(launch.cwd)).toBe(false);
  });

  it("syncs models.json into the audience engine home so team-scoped turns match discovery", async () => {
    const dataDir = join(scratch, "data");
    const serverAgentDir = join(scratch, ".prime", "agent");
    mkdirSync(serverAgentDir, { recursive: true });
    const modelsJson = JSON.stringify({
      providers: {
        "my-fixture": {
          baseUrl: "http://127.0.0.1:19999/custom",
          apiKey: "fixture",
          api: "openai-completions",
          authHeader: true,
          models: [{ id: "fixture-model" }],
        },
      },
    });
    writeFileSync(join(serverAgentDir, "models.json"), modelsJson);
    const env = { ...process.env, ...environment() };
    engineHomes.start({
      dataDir,
      serverHome: scratch,
      audienceOf: () => "team",
      threads: () => [],
      env,
      log: () => {},
    });
    await engineHomes.within("t-team-models", async () => {
      await create();
      expect(await turn({ threadId: "t-team-models" })).toMatchObject({ ok: true });
      const teamModelsPath = join(dataDir, "engine-homes", "team", ".prime", "agent", "models.json");
      expect(existsSync(teamModelsPath)).toBe(true);
      expect(readFileSync(teamModelsPath, "utf8")).toBe(modelsJson);
    });

    const tildeSource = join(scratch, ".prime", "other");
    mkdirSync(tildeSource, { recursive: true });
    const tildeModelsJson = JSON.stringify({
      providers: {
        "tilde-fixture": {
          baseUrl: "http://127.0.0.1:19999/tilde",
          apiKey: "",
          api: "openai-completions",
          models: [{ id: "tilde-model" }],
        },
      },
    });
    writeFileSync(join(tildeSource, "models.json"), tildeModelsJson);
    await engineHomes.within("t-team-tilde", async () => {
      const { instance } = await create({ PRIME_AGENT_CODING_AGENT_DIR: "~/.prime/other" });
      expect(await turn({ threadId: "t-team-tilde" })).toMatchObject({ ok: true });
      const teamOtherDir = join(dataDir, "engine-homes", "team", ".prime", "other");
      expect(entries("launch").at(-1)?.agentDir).toBe(teamOtherDir);
      expect(existsSync(join(teamOtherDir, "models.json"))).toBe(true);
      expect(readFileSync(join(teamOtherDir, "models.json"), "utf8")).toBe(tildeModelsJson);
      await instance.dispose();
    });
  });

  it("reports a failed shutdown and removes its temporary directory", async () => {
    await expect(resolvePrimeAgentModels({ ...process.env, ...environment(), FAKE_PRIME_SHUTDOWN_FAIL: "1" }, { cli }))
      .rejects.toThrow("Could not stop");
    const { cwd, workerPid } = entries("launch")[0];
    expect(entries("shutdown")).toHaveLength(1);
    expect(processGone(workerPid)).toBe(true);
    expect(existsSync(cwd)).toBe(false);
  });

  it("accepts documented Prime @cf/ and ~ provider tuples while rejecting unsafe or non-canonical values", async () => {
    const invalid = ["plain", '["p"]', '["p","m","extra"]', '["p",1]', '["p",""]', '["","m"]', '["p", "m"]',
      '["\\u0061","m"]', '["p","bad\\u0000id"]', '["p","../x"]', '["../p","m"]', '["p","@cf/../x"]', '["p","~/etc/passwd"]',
      '["p","$HOME"]', '["p","a;ls"]', '["p","-m"]', '["p","a\nb"]',
      JSON.stringify(["p", "a\0b"]), JSON.stringify(["p", 'a"b']), JSON.stringify(["p", "a".repeat(201)])];
    const { instance } = await create({ FAKE_PRIME_EXTRA_IDS: JSON.stringify([CF_MODEL, TILDE_MODEL, ...invalid]) });
    await instance.refreshModels!();
    expect(instance.models.options.map(({ id }) => id)).toEqual(["agent-default", FIRST, SECOND, PLAIN, CF_MODEL, TILDE_MODEL]);
    for (const id of invalid) expect(await instance.discoverModelVariants!(id)).toBe(false);
    expect(entries("launch")).toHaveLength(1);
    expect(entries("session/set_config_option")).toEqual([]);
  });

  it("leaves the generic ACP id filter unchanged", async () => {
    const sock = join(scratch, "generic.sock");
    await expect(discoverAcpModels({ ...process.env, ...environment(), PRIME_AGENT_DAEMON_SOCKET: sock }, cli,
      ["--mode", "acp", "--daemon-socket", sock, "--cwd", scratch, "--session-dir", scratch], { cwd: scratch }))
      .rejects.toThrow("did not advertise any usable models");
  });

  it("round-trips saved model and variant settings through config options, with HTTP MCP and native images", async () => {
    const { instance, recorder } = await create();
    const selection = { instanceId, model: SECOND, variant: "high" };
    const fallback = () => ({ instanceId, model: "agent-default" });
    const store = new Store(fallback);
    const bot = store.createBot({ name: "Prime" });
    store.patchBot(bot.id, { modelSelection: selection });
    const saved = new Store(fallback).bot(bot.id)!.modelSelection;
    expect(saved).toEqual(selection);
    const cwd = join(scratch, "project with spaces");
    mkdirSync(cwd);
    const path = join(cwd, "image.png");
    writeFileSync(path, "fixture");
    const agents = { command: process.execPath, args: ["/app/dist-server/agents-proxy.js"],
      env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", OMB_COMMS_TOKEN: "synthetic", OMB_BOT_ID: bot.id, OMB_THREAD_ID: threadId } };
    expect(await turn({ botId: bot.id, cwd, model: saved.model, variant: saved.variant, integrations: { agents },
      images: [{ path, mime: "image/png", bytes: 7 }] })).toMatchObject({ ok: true });
    expect(recorder.events.every((event) => event.provider === "primeAgent")).toBe(true);
    expect(instance.adapter.capabilities).toMatchObject({ modelVariants: true, nativeImageInput: true, localComputerMcp: "full-access" });
    const launch = entries("launch")[0];
    expect(launch.argv).toEqual(["--mode", "acp", "--daemon-socket", launch.socket, "--cwd", cwd, "--session-dir", expect.any(String)]);
    expect(launch.envSocket).toBe(launch.socket);
    expect(launch.argv[7]).not.toBe(cwd);
    if (process.platform !== "win32") expect(Buffer.byteLength(launch.socket)).toBeLessThanOrEqual(103);
    expect(launch).toMatchObject({ primeKey: true, team: true, providerKey: true, workspaceKey: false, telemetry: "0" });
    expect(entries("session/new")[0]).toMatchObject({
      cwd,
      mounts: [expect.objectContaining({
        name: "agents",
        type: "http",
        url: "http://127.0.0.1:8799/api/internal/mcp-http/agents",
        hasHeaders: true,
      })],
    });
    expect(entries("session/set_config_option")).toMatchObject([
      { configId: "model", value: SECOND }, { configId: "thought_level", value: "high" },
    ]);
    expect(entries("session/set_model")).toEqual([]);
    const prompt = entries("session/prompt")[0];
    expect(prompt).toMatchObject({ model: SECOND, variant: "high", image: true, note: PRIME_AGENT_MCP_PROMPT_NOTE });
    for (const text of ["Python REPL", "pre-imported `mcp` module", "await mcp.list_connections()", 'await mcp.list_tools("<name>")',
      'await mcp.call_tool("<name>", "<tool>", {...})']) expect(prompt.note).toContain(text);
  });

  it("isolates simultaneous threads in separate processes and enforces active audience context for session directories", async () => {
    const { instance, recorder } = await create({ PRIME_AGENT_TELEMETRY: "1" });
    const [firstTurn, secondTurn] = await Promise.all([
      instance.adapter.sendTurn({ threadId, text: "first", model: "agent-default" }),
      instance.adapter.sendTurn({ threadId: "another", text: "second", model: "agent-default" }),
    ]);
    await Promise.all([
      recorder.until((event) => event.type === "turn.completed" && event.turnId === firstTurn.turnId),
      recorder.until((event) => event.type === "turn.completed" && event.turnId === secondTurn.turnId),
    ]);
    const sessions = entries("session/new");
    expect(sessions).toHaveLength(2);
    expect(sessions[0].pid).not.toBe(sessions[1].pid);
    const firstSession = sessions.find((entry) => entry.pid === entries("launch").find((l) => l.argv[7] === primeAgentSessionDir({ threadId }))?.pid)!;
    await instance.dispose();
    await create();
    expect(await turn({ resumeCursor: firstSession.sessionId })).toMatchObject({ ok: true });
    expect(entries("session/load")).toMatchObject([{ sessionId: firstSession.sessionId }]);
    expect(entries("session/resume")).toEqual([]);
    expect(entries("session/set_config_option")).toEqual([]);
    const launches = entries("launch");
    expect(launches[0]).toMatchObject({ cwd: scratch, telemetry: "1" });
    expect(launches[0].argv[7]).not.toBe(launches[1].argv[7]);
    expect(launches[2].argv[7]).toBe(primeAgentSessionDir({ threadId }));
    expect(launches[0].socket).toBe(launches[2].socket);

    const other = await PrimeAgentDriver.create({
      instanceId: `prime-other-${randomUUID()}`, displayName: "Prime Other", enabled: true,
      environment: environment(), config: { cli, fullAuto: true, workspace: scratch },
    });
    const otherRecorder = recordEvents(other.adapter);
    try {
      const { turnId } = await other.adapter.sendTurn({ threadId: "other-thread", text: "hi", model: "agent-default" });
      await otherRecorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      const otherLaunch = entries("launch").at(-1)!;
      expect(otherLaunch.socket).not.toBe(launches[0].socket);
      expect(otherLaunch.envSocket).toBe(otherLaunch.socket);
    } finally {
      otherRecorder.stop();
      await other.dispose();
    }

    const longTmp = primeAgentDaemonSocket("prime", { HOME: scratch, TMPDIR: join(scratch, "a".repeat(95)) });
    const macTmp = primeAgentDaemonSocket("prime", { HOME: scratch, TMPDIR: "/var/folders/ab/cdef/T" });
    if (process.platform !== "win32") {
      expect(longTmp.socket.startsWith("/tmp/")).toBe(true);
      expect(macTmp.socket.startsWith("/tmp/")).toBe(true);
      expect(Buffer.byteLength(longTmp.socket)).toBeLessThanOrEqual(103);
      const plan = planBox(
        { home: scratch, dataDir: join(scratch, "data"), codeRoots: [], engineRoots: [], bridges: [] },
        { command: cli, args: ["--mode", "acp", "--daemon-socket", longTmp.socket], cwd: scratch, env: { PRIME_AGENT_DAEMON_SOCKET: longTmp.socket }, rw: longTmp.dir ? [longTmp.dir] : [] },
      );
      expect(plan.writable).toContain(longTmp.dir);
      expect(plan.mounts.some((mount) => mount.kind === "ro" && mount.target === longTmp.socket)).toBe(false);
    }

    engineHomes.start({
      dataDir: scratch,
      serverHome: scratch,
      audienceOf: (id) => id === "t-bob" ? "member:bob" : "team",
      threads: () => [],
    });
    expect(() => primeAgentSessionDir({ threadId: "t-bob" })).toThrow("requires an audience context");
    expect(() => primeAgentDaemonSocket("prime", { HOME: scratch })).toThrow("requires an audience context");
    const bobDir = engineHomes.within("t-bob", () => primeAgentSessionDir({ threadId: "shared-id" }));
    const ownerDir = engineHomes.within("t-owner", () => primeAgentSessionDir({ threadId: "shared-id" }));
    expect(bobDir).not.toBe(ownerDir);
    expect(bobDir.startsWith(join("~", ".prime", "agent", "sessions", "openmausbot"))).toBe(true);
    const bobSock = engineHomes.within("t-bob", () => primeAgentDaemonSocket("prime", { HOME: scratch }));
    const ownerSock = engineHomes.within("t-owner", () => primeAgentDaemonSocket("prime", { HOME: scratch }));
    expect(bobSock.socket).not.toBe(ownerSock.socket);
  });

  it.each([
    { mode: "injected", expected: "steered" },
    { mode: "promptRequired", expected: "refused" },
  ])("maps Prime _session/steering outcome $mode to $expected", async ({ mode, expected }) => {
    const { instance, recorder } = await create({ FAKE_PRIME_STEER: mode });
    expect(instance.adapter.capabilities.queueing).toBe(true);
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "hello" });
    await recorder.until((event) => event.type === "content.delta" && event.turnId === turnId);
    expect(await instance.adapter.steer!(threadId, "narrow the scope")).toBe(expected);
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    expect(entries("_session/steering")).toMatchObject([{ text: "narrow the scope", sessionId: entries("session/new")[0].sessionId }]);
  });

  it("refuses restricted tool scopes and local computer access below Full before launch", async () => {
    await create();
    expect(TOOL_SCOPE_SUPPORT.primeAgent).toBe("none");
    await expect(turn({ toolScope: { allow: ["native:*"] } })).rejects.toThrow("tool selection is not supported");
    await expect(turn({ approvalMode: "ask", integrations: {
      localComputer: { command: "fixture", args: [], env: {}, scope: "local-computer" },
    } })).rejects.toThrow("local computer control requires interactive provider approvals");
    expect(existsSync(log)).toBe(false);
  });

  it.each([
    { model: SECOND, held: [SECOND] },
    { model: "agent-default", held: [FIRST, "agent-default"] },
  ])("scopes a rate limit on $model to the exact provider tuple, any selected alias, and reset time", async ({ model, held }) => {
    const { recorder } = await create({
      FAKE_PRIME_ERROR: JSON.stringify({ category: "rate_limit", details: "429 usage limit reached retry-after-ms=3600000" }),
    });
    expect(await turn({ model })).toMatchObject({ ok: false, stopReason: "quota" });
    expect(recorder.events.find((event) => event.type === "runtime.error")).toMatchObject({
      limit: "model", limitModels: held, limitResetsAt: expect.any(Number),
    });
  });

  it.each([
    { category: "authentication", details: "Request refused" },
    { kind: "other", details: "No API key found for prime-inference." },
    { kind: "other", details: "prime-agent turn failed: No usable xAI credential. Use /login and select an xAI entry to sign in again or configure an API key." },
    { kind: "other", details: 'Authentication failed for "openai".' },
    { reason: 'Provider "anthropic" is not signed in. Sign in to the provider (the TUI\'s /login command), then set the model again.' },
    { details: 'Provider "prime-inference" is not signed in.' },
  ])("reports sign-in needed for $details $reason", async (data) => {
    expect(classifyPrimeAgentError({ data })).toBe("invalid_credentials");
    const { recorder } = await create({ FAKE_PRIME_ERROR: JSON.stringify(data) });
    expect(await turn()).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(recorder.events.find((event) => event.type === "runtime.error")).toMatchObject({
      setup: true, message: expect.stringMatching(/uv.*prime-agent.*\/login.*PRIME_API_KEY/),
    });
    expect(classifyPrimeAgentError({ data: { category: "network", details: "Connection failed" } })).toBeUndefined();
  });

  it.each([
    { category: "other", kind: "other", details: "prime-agent turn failed: Provider requires payment (402)" },
    { category: "other", kind: "other", details: "prime-agent turn failed: 402 status code (no body)" },
    { kind: "payment_required", details: "Wallet balance exhausted" },
    { status: 402, details: "402 Insufficient balance" },
  ])("maps HTTP 402 billing failures to insufficient_funds for $details", async (data) => {
    expect(classifyPrimeAgentError({ data })).toBe("insufficient_funds");
    const { recorder } = await create({ FAKE_PRIME_ERROR: JSON.stringify(data) });
    expect(await turn()).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(recorder.events.find((event) => event.type === "runtime.error")).toMatchObject({ setup: true });
  });

  it("checks provider credentials, OAuth expiry/types, and models.json in the selected agent home without misclassifying PRIME_TEAM_ID as api-key", async () => {
    const home = { HOME: scratch };
    const future = Date.now() + 3_600_000;
    const past = Date.now() - 60_000;
    expect(primeAgentSignedIn({ ...home, PRIME_TEAM_ID: "fixture-team" })).toBe(false);
    expect(primeAgentSignedIn({ ...home, CLOUDFLARE_ACCOUNT_ID: "fixture-acct" })).toBe(false);
    for (const key of [
      "PRIME_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "GEMINI_ACCESS_TOKEN",
      "GOOGLE_CLOUD_API_KEY", "AZURE_OPENAI_API_KEY", "DEEPSEEK_API_KEY", "MINIMAX_CN_API_KEY",
      "CLOUDFLARE_API_KEY", "AI_GATEWAY_API_KEY", "ZAI_API_KEY", "HF_TOKEN", "FIREWORKS_API_KEY",
      "XIAOMI_API_KEY", "COPILOT_GITHUB_TOKEN",
    ]) {
      expect(primeAgentSignedIn({ ...home, [key]: "fixture" }), key).toBe(true);
    }
    for (const workspaceKey of ["XAI_API_KEY", "MISTRAL_API_KEY", "CEREBRAS_API_KEY", "OPENCODE_API_KEY"]) {
      expect(primeAgentSignedIn({ ...home, [workspaceKey]: "fixture" }), workspaceKey).toBe(false);
    }
    const dir = join(scratch, ".prime", "agent");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "auth.json");
    for (const text of [
      "bad json",
      "{}",
      `{"mcp:example":{"type":"oauth","access":"test","expires":${future}}}`,
      '{"serper":{"type":"api_key","key":"test"}}',
      '{"eco":{"type":"api_key","key":"test"}}',
      '{"prime-agent-traces":{"type":"api_key","key":"test"}}',
      '{"openai":{"type":"api_key","key":" "}}',
      '{"openai-codex":{"type":"oauth","access":"test"}}',
      `{"openai-codex":{"type":"oauth","refresh":"tok","expires":${future}}}`,
      `{"openai-codex":{"type":"oauth","access":"test","expires":"${future}"}}`,
      '{"openai-codex":{"type":"oauth","access":"test","expires":1.5}}',
      `{"openai-codex":{"type":"oauth","access":" ","expires":${future}}}`,
      `{"openai-codex":{"type":"oauth","access":"test","expires":${past}}}`,
      `{"openai-codex":{"type":"oauth","access":"test","refresh":" ","expires":${past}}}`,
      `{"openai-codex":{"type":"oauth","access":"test","expires":${future},"accountId":42}}`,
      `{"openai-codex":{"type":"oauth","access":"test","expires":${future},"enterpriseUrl":123}}`,
    ]) {
      writeFileSync(file, text);
      expect(primeAgentSignedIn(home), text).toBe(false);
    }
    writeFileSync(file, `{"openai-codex":{"type":"oauth","access":"expired","refresh":"refresh-tok","expires":${past}}}`);
    expect(primeAgentSignedIn(home)).toBe(true);
    writeFileSync(file, '{"prime-inference":{"type":"api_key","key":"test"}}');
    expect(primeAgentSignedIn(home)).toBe(true);

    const custom = { ...home, PRIME_AGENT_CODING_AGENT_DIR: join(scratch, "custom-home") };
    mkdirSync(custom.PRIME_AGENT_CODING_AGENT_DIR, { recursive: true });
    expect(primeAgentSignedIn(custom)).toBe(false);
    writeFileSync(join(custom.PRIME_AGENT_CODING_AGENT_DIR, "models.json"), JSON.stringify({
      providers: { "openai-codex": { baseUrl: "http://127.0.0.1:9999" } },
    }));
    expect(primeAgentSignedIn(custom)).toBe(false);
    writeFileSync(join(custom.PRIME_AGENT_CODING_AGENT_DIR, "models.json"),
      '// custom gateway\n{"providers":{"custom":{"baseUrl":"http://127.0.0.1:9999","apiKey":"fixture","api":"openai-completions","authHeader":true,"models":[{"id":"my-model",}],},}}');
    expect(primeAgentSignedIn(custom)).toBe(true);

    const validBase = { baseUrl: "http://127.0.0.1:19999", api: "openai-completions", models: [{ id: "my-model" }] };
    for (const [label, providers, expected, extraEnv] of [
      ["custom provider with apiKey", { custom: { ...validBase, apiKey: "fixture", authHeader: true } }, true],
      ["custom provider with model-level api", { custom: { baseUrl: validBase.baseUrl, apiKey: "fixture", models: [{ id: "my-model", api: "openai-completions" }] } }, true],
      ["custom provider headerOnly without apiKey", { custom: { ...validBase, authHeader: true } }, false],
      ["custom provider customHeaders without apiKey", { custom: { ...validBase, headers: { "X-My-Provider": "fixture" } } }, false],
      ["custom provider missing api", { custom: { baseUrl: validBase.baseUrl, apiKey: "fixture", models: [{ id: "my-model" }] } }, false],
      ["custom provider without models", { custom: { baseUrl: validBase.baseUrl, apiKey: "fixture", api: "openai-completions" } }, false],
      ["built-in provider override with apiKey and custom model", { openai: { apiKey: "fixture", models: [{ id: "my-model" }] } }, true],
      ["empty headers", { openai: { headers: {} } }, false],
      ["metadata only", { openai: { headers: { "X-Trace": "fixture" } } }, false],
      ["blank authorization", { openai: { headers: { Authorization: " " } } }, false],
      ["built-in provider with an authorization header", { openai: { headers: { authorization: "Bearer fixture" } } }, true],
      ["built-in provider with an API key header", { anthropic: { headers: { "X-API-Key": "fixture" } } }, true],
      ["provider-specific header on a custom endpoint", { openai: { baseUrl: validBase.baseUrl, headers: { "X-My-Provider": "fixture" } } }, true],
      ["empty headers do not invalidate a different configured provider", { openai: { headers: {} }, custom: { ...validBase, apiKey: "fixture" } }, true],
      ["built-in provider with apiKey alone fails validation", { openai: { apiKey: "fixture" } }, false],
      ["mixed valid built-in and invalid custom rejects whole file", { openai: { apiKey: "fixture", models: [{ id: "my-model" }] }, bad: { ...validBase, authHeader: true } }, false],
      ["empty env var apiKey", { custom: { ...validBase, apiKey: "PRIME_EMPTY_KEY" } }, false, { PRIME_EMPTY_KEY: "" }],
      ["empty env var apiKey with authHeader true", { custom: { ...validBase, apiKey: "PRIME_EMPTY_KEY", authHeader: true } }, false, { PRIME_EMPTY_KEY: "" }],
      ["empty env var apiKey with authHeader false", { custom: { ...validBase, apiKey: "PRIME_EMPTY_KEY", authHeader: false } }, false, { PRIME_EMPTY_KEY: "" }],
      ["built-in provider with baseUrl and authHeader only", { openai: { baseUrl: validBase.baseUrl, authHeader: true } }, false],
      ["empty literal apiKey", { custom: { ...validBase, apiKey: "" } }, true],
      ["invalid model reasoning type", { custom: { ...validBase, apiKey: "fixture", models: [{ id: "my-model", reasoning: "high" }] } }, false],
      ["invalid model input type", { custom: { ...validBase, apiKey: "fixture", models: [{ id: "my-model", input: "text" }] } }, false],
      ["invalid model input entry", { custom: { ...validBase, apiKey: "fixture", models: [{ id: "my-model", input: ["text", "audio"] }] } }, false],
      ["invalid model cost type", { custom: { ...validBase, apiKey: "fixture", models: [{ id: "my-model", cost: { input: "1" } }] } }, false],
      ["invalid model thinkingLevelMap entry", { custom: { ...validBase, apiKey: "fixture", models: [{ id: "my-model", thinkingLevelMap: { high: 3 } }] } }, false],
      ["valid typed model fields", {
        custom: {
          ...validBase, apiKey: "", models: [{
            id: "my-model", reasoning: true, input: ["text", "image", "video"],
            thinkingLevelMap: { low: "minimal", high: null },
            cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384,
          }],
        },
      }, true],
      ["invalid modelOverride reasoning type", { openai: { headers: { "X-API-Key": "fixture" }, modelOverrides: { "gpt-4o": { reasoning: "high" } } } }, false],
      ["invalid modelOverride input type", { openai: { headers: { "X-API-Key": "fixture" }, modelOverrides: { "gpt-4o": { input: "text" } } } }, false],
      ["invalid modelOverride contextWindow negative", { openai: { headers: { "X-API-Key": "fixture" }, modelOverrides: { "gpt-4o": { contextWindow: -1 } } } }, false],
      ["invalid modelOverride cost type", { openai: { headers: { "X-API-Key": "fixture" }, modelOverrides: { "gpt-4o": { cost: { output: "bad" } } } } }, false],
      ["valid typed modelOverride fields", {
        openai: {
          headers: { "X-API-Key": "fixture" },
          modelOverrides: { "gpt-4o": { reasoning: false, input: ["text", "video"], contextWindow: 0, maxTokens: 0, cost: { input: 0.1 } } },
        },
      }, true],
    ] as Array<[string, Record<string, unknown>, boolean, Record<string, string>?]>) {
      writeFileSync(join(custom.PRIME_AGENT_CODING_AGENT_DIR, "models.json"), JSON.stringify({ providers }));
      expect(primeAgentSignedIn({ ...custom, ...extraEnv }), label).toBe(expected);
    }

    const oauthDir = join(scratch, "oauth-home");
    mkdirSync(oauthDir, { recursive: true });
    writeFileSync(join(oauthDir, "auth.json"), JSON.stringify({
      "openai-codex": { type: "oauth", access: "test", expires: future, accountId: "acct-1" },
    }));
    expect(primeAgentSignedIn({ ...home, PRIME_AGENT_CODING_AGENT_DIR: oauthDir })).toBe(true);

    const oauthInstance = await PrimeAgentDriver.create({
      instanceId: `prime-oauth-${randomUUID()}`, displayName: "Prime Agent", enabled: true,
      environment: { HOME: scratch, USERPROFILE: scratch, FAKE_PRIME_LOG: log, PRIME_AGENT_CODING_AGENT_DIR: oauthDir, PRIME_TEAM_ID: "fixture-team" },
      config: { cli, fullAuto: true, workspace: scratch },
    });
    try {
      const snap = await oauthInstance.snapshot();
      expect(snap).toMatchObject({ state: "available", authenticated: true });
      expect(snap.account).toBeUndefined();
    } finally {
      await oauthInstance.dispose();
    }

    const { instance } = await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true, account: { method: "api-key" } });
  });

  it("keeps a hosted provider with only an empty header map signed out", async () => {
    const dir = join(scratch, "empty-headers");
    mkdirSync(dir);
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { openai: { headers: {} } } }));
    instance = await PrimeAgentDriver.create({
      instanceId, displayName: "Prime Agent", enabled: true,
      environment: { HOME: scratch, USERPROFILE: scratch, FAKE_PRIME_LOG: log, PRIME_AGENT_CODING_AGENT_DIR: dir },
      config: { cli, fullAuto: true, workspace: scratch },
    });
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "available", authenticated: false });
    expect(readyToRun({ instanceId, driverKind: "primeAgent", access: "custom", models: instance.models, snapshot })).toBe(false);
  });

  it("keeps Prime credentials specific to the engine in both inherited and boxed environments", () => {
    const credentials = {
      PRIME_API_KEY: "fixture-key", PRIME_TEAM_ID: "fixture-team", AZURE_OPENAI_API_KEY: "fixture-azure",
      DEEPSEEK_API_KEY: "fixture-deepseek", CLOUDFLARE_API_KEY: "fixture-cf", CLOUDFLARE_ACCOUNT_ID: "fixture-cf-acct",
      PRIME_AGENT_CODING_AGENT_DIR: "/opt/prime-home", PRIME_AGENT_DAEMON_SOCKET: "/tmp/omb-pa-test/d.sock",
    };
    expect(boxEnvironment(credentials)).toEqual({});
    const passed = spawnAllowEnv({}, credentials, Object.keys(credentials));
    expect(boxEnvironment(credentials, new Set(), new Set(passed))).toEqual(credentials);
    expect(boxEnvironment({
      GEMINI_ACCESS_TOKEN: "fixture-gemini",
      ANTHROPIC_OAUTH_TOKEN: "fixture-anthropic-oauth",
      GOOGLE_CLOUD_API_KEY: "fixture-google-cloud",
      MINIMAX_CN_API_KEY: "fixture-minimax-cn",
    })).toEqual({
      GEMINI_ACCESS_TOKEN: "fixture-gemini",
      ANTHROPIC_OAUTH_TOKEN: "fixture-anthropic-oauth",
      GOOGLE_CLOUD_API_KEY: "fixture-google-cloud",
      MINIMAX_CN_API_KEY: "fixture-minimax-cn",
    });
    stripProviderCredentialEnv(credentials);
    expect(credentials).toEqual({
      AZURE_OPENAI_API_KEY: "fixture-azure",
      CLOUDFLARE_API_KEY: "fixture-cf",
      CLOUDFLARE_ACCOUNT_ID: "fixture-cf-acct",
      PRIME_AGENT_CODING_AGENT_DIR: "/opt/prime-home",
      PRIME_AGENT_DAEMON_SOCKET: "/tmp/omb-pa-test/d.sock",
    });
  });
});
