import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  disabledEnginesFromConfig,
  disabledEnginesFromEnv,
  disabledEnginesStatus,
  ENGINE_DRIVER_KINDS,
  isKeyHiddenByDisabledEngines,
} from "../shared/disabled-engines.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import {
  bindDisabledEngines,
  disabledEngineRefusal,
  planDisabledEnginesPatch,
} from "./disabled-engines.ts";
import { claudeUserMcpEnabled, instanceConfigs, persistableInstanceConfigs, type AppConfig } from "./config.ts";
import { reloadConfig } from "./config-reload.ts";
import { augmentedPath, resetPathCacheForTests, setDisabledPathEngines } from "./env-path.ts";
import { claudeCodeSkillInputs, detectSetup, type SetupFs, type SetupHost, type SetupMachine } from "./setup-import.ts";
import { claudeUserSkillsEnabled, codexUserSkillsEnabled } from "./turn-settings.ts";
import { nativeSkillFolders } from "./imported-skills.ts";
import { nativeSkills } from "./native-skills.ts";
import { localLiveCodex } from "./live-codex.ts";
import { restoreChatGptPlanSignIn } from "./chatgpt-plan-migration.ts";
import { createEngineUpdater, type EnginePlan } from "./engine-updates.ts";
import { createCliUpdates, type CliPlan } from "./cli-updates.ts";
import { createInstanceRoutes, type InstanceRouteDeps } from "./routes/instances.ts";
import { createAntigravityAccountRoutes } from "./routes/antigravity-accounts.ts";
import type { RouteContext } from "./routes/table.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const originalDisabledEnv = process.env.OMB_DISABLED_ENGINES;

afterEach(() => {
  bindDisabledEngines(() => ({}));
  resetPathCacheForTests();
  if (originalDisabledEnv === undefined) delete process.env.OMB_DISABLED_ENGINES;
  else process.env.OMB_DISABLED_ENGINES = originalDisabledEnv;
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("disabled engines catalog and parsers", () => {
  it("matches every built-in driver kind 1:1", () => {
    const builtIn = BUILT_IN_DRIVERS.map((driver) => driver.driverKind).sort();
    expect([...ENGINE_DRIVER_KINDS].sort()).toEqual(builtIn);
  });

  it("parses OMB_DISABLED_ENGINES and config.json leniently with deduplication and warnings", () => {
    const warnings: string[] = [];
    expect(disabledEnginesFromEnv({ OMB_DISABLED_ENGINES: " geminiAgent , claudeAgent, claudeAgent, nope " }, (w) => warnings.push(w)))
      .toEqual(["claudeAgent", "geminiAgent"]);
    expect(disabledEnginesFromConfig(["codex", "unknownDriver", 42], (w) => warnings.push(w))).toEqual(["codex"]);
    expect(disabledEnginesFromConfig("not-an-array", (w) => warnings.push(w))).toEqual([]);
    expect(warnings.length).toBe(4);
    expect(disabledEnginesStatus(["codex"], { OMB_DISABLED_ENGINES: "claudeAgent" })).toEqual({
      disabledEngines: ["claudeAgent", "codex"],
      disabledEnginesEnv: ["claudeAgent"],
    });
  });
});

describe("fleet filtering and reversibility", () => {
  it("omits disabled drivers from DEFAULT_FLEET, PRODUCT_FLEET_ADDITIONS and saved instances while preserving them for persistence", () => {
    const fresh = instanceConfigs({ disabledEngines: ["claudeAgent", "codex"] });
    expect(fresh.claude).toBeUndefined();
    expect(fresh.claudeApi).toBeUndefined();
    expect(fresh.codex).toBeUndefined();
    expect(fresh.chatgpt).toBeUndefined();
    expect(fresh.kimi).toBeDefined();

    const savedCfg: AppConfig = {
      disabledEngines: ["claudeAgent"],
      instances: {
        claude: { driver: "claudeAgent", displayName: "Work Claude", config: { cli: "/custom/claude" } },
        "claude-extra": { driver: "claudeAgent", displayName: "Personal" },
        codex: { driver: "codex" },
      },
    };
    const active = instanceConfigs(savedCfg);
    expect(active.claude).toBeUndefined();
    expect(active["claude-extra"]).toBeUndefined();
    expect(active.claudeApi).toBeUndefined();
    expect(active.codex).toBeDefined();

    // Editing another instance persists through persistableInstanceConfigs without losing disabled Claude configs.
    const persistable = persistableInstanceConfigs(savedCfg);
    expect(persistable.claude).toEqual(savedCfg.instances!.claude);
    expect(persistable["claude-extra"]).toEqual(savedCfg.instances!["claude-extra"]);

    // Re-enabling restores the saved entries immediately.
    const reenabled = instanceConfigs({ ...savedCfg, disabledEngines: [] });
    expect(reenabled.claude?.displayName).toBe("Work Claude");
    expect(reenabled["claude-extra"]?.displayName).toBe("Personal");
  });

  it("enforces OMB_DISABLED_ENGINES even before any config.json entry exists", () => {
    process.env.OMB_DISABLED_ENGINES = "claudeAgent,antigravityAgent";
    const active = instanceConfigs({});
    expect(active.claude).toBeUndefined();
    expect(active.claudeApi).toBeUndefined();
    expect(active.antigravity).toBeUndefined();
    expect(active.codex).toBeDefined();
  });

  it("turns off user MCP, user skills, native skills, Live Codex and ChatGPT migration for disabled engines", () => {
    const cfg: AppConfig = {
      disabledEngines: ["claudeAgent", "codex"],
      features: { claudeUserMcp: true, claudeUserSkills: true, codexUserSkills: true },
      instances: { chatgpt: { driver: "codex" }, codex: { driver: "codex" } },
    };
    bindDisabledEngines(() => cfg);
    expect(claudeUserMcpEnabled(cfg)).toBe(false);
    expect(claudeUserSkillsEnabled(cfg)).toBe(false);
    expect(codexUserSkillsEnabled(cfg)).toBe(false);
    expect(nativeSkillFolders({ driverKind: "claudeAgent" }, { claudeUserSkills: true })).toEqual([]);
    expect(nativeSkills({ driverKind: "claudeAgent" }, { claudeUserSkills: true, cwd: null })).toEqual([]);
    expect(localLiveCodex(cfg, true, "darwin")).toBeNull();
    const rename = vi.fn(() => 0);
    const save = vi.fn();
    expect(restoreChatGptPlanSignIn({ cfg, rename, save, planSignedIn: () => false })).toEqual({ moved: 0, saved: false });
    expect(rename).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("omits disabled engines' installer folders from augmentedPath()", () => {
    const home = makeTempDir("omb-path-home-");
    const claudeLocal = join(home, ".claude", "local");
    const kimiBin = join(home, ".kimi-code", "bin");
    mkdirSync(claudeLocal, { recursive: true });
    mkdirSync(kimiBin, { recursive: true });
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevSealed = process.env.OMB_TEST_SEALED_PATH;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMB_TEST_SEALED_PATH = "1";
    try {
      resetPathCacheForTests();
      expect(augmentedPath()).toContain(claudeLocal);
      expect(augmentedPath()).toContain(kimiBin);

      setDisabledPathEngines(["claudeAgent"]);
      expect(augmentedPath()).not.toContain(claudeLocal);
      expect(augmentedPath()).toContain(kimiBin);

      setDisabledPathEngines([]);
      expect(augmentedPath()).toContain(claudeLocal);

      process.env.OMB_DISABLED_ENGINES = "kimiAgent";
      resetPathCacheForTests();
      expect(augmentedPath()).not.toContain(kimiBin);
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
      if (prevSealed === undefined) delete process.env.OMB_TEST_SEALED_PATH; else process.env.OMB_TEST_SEALED_PATH = prevSealed;
    }
  });
});

describe("setup import never looks inside disabled engine folders", () => {
  it("leaves ~/.claude, Claude Desktop, ~/.codex, ~/.gemini and ~/.hermes completely untouched", () => {
    const home = makeTempDir("omb-setup-disabled-");
    mkdirSync(join(home, ".claude", "skills", "cl-skill"), { recursive: true });
    writeFileSync(join(home, ".claude", "skills", "cl-skill", "SKILL.md"), "---\nname: cl-skill\ndescription: Claude skill\n---\nbody\n");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { claudeTool: { command: "npx", args: ["-y", "x"] } } }));
    mkdirSync(join(home, ".codex", "skills", "cx-skill"), { recursive: true });
    writeFileSync(join(home, ".codex", "skills", "cx-skill", "SKILL.md"), "---\nname: cx-skill\ndescription: Codex skill\n---\nbody\n");
    writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.codexTool]\ncommand = "npx"\n');
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { geminiTool: { command: "npx" } } }));
    mkdirSync(join(home, ".hermes", "skills", "h-skill"), { recursive: true });
    writeFileSync(join(home, ".hermes", "skills", "h-skill", "SKILL.md"), "---\nname: h-skill\ndescription: Hermes skill\n---\nbody\n");
    writeFileSync(join(home, ".hermes", "config.yaml"), "mcp_servers:\n  hermesTool:\n    command: npx\n");
    mkdirSync(join(home, ".openclaw", "skills", "oc-skill"), { recursive: true });
    writeFileSync(join(home, ".openclaw", "skills", "oc-skill", "SKILL.md"), "---\nname: oc-skill\ndescription: OpenClaw skill\n---\nbody\n");

    const touched: string[] = [];
    const { lstatSync, readdirSync, readlinkSync, realpathSync, readFileSync } = require("node:fs") as typeof import("node:fs");
    const spyFs: SetupFs = {
      lstat: (path) => { touched.push(`lstat:${path}`); try { return lstatSync(path); } catch { return null; } },
      readdir: (path) => { touched.push(`readdir:${path}`); try { return readdirSync(path); } catch { return null; } },
      readlink: (path) => { touched.push(`readlink:${path}`); try { return readlinkSync(path); } catch { return null; } },
      realpath: (path) => { touched.push(`realpath:${path}`); try { return realpathSync(path); } catch { return null; } },
      read: (path) => { touched.push(`read:${path}`); try { return readFileSync(path); } catch { return null; } },
    };
    const disabled = new Set(["claudeAgent", "codex", "geminiAgent", "hermesAgent"]);
    const machine: SetupMachine = { home, platform: "linux", env: {}, fs: spyFs };
    const host: SetupHost = {
      mcpServers: () => ({}),
      mcpPolicyRefusal: () => undefined,
      persistMcpServers: () => {},
      mcpConfigBusy: { get: () => false, set: () => {} },
      disabledEngines: () => disabled,
    };

    const detected = detectSetup(machine, host);
    expect(detected.skills).toEqual([{ name: "oc-skill", source: "openclaw" }]);
    expect(detected.tools).toEqual([]);
    expect(claudeCodeSkillInputs(machine, disabled)).toEqual([]);

    const disabledHome = /[\\/](?:\.claude|\.claude\.json|Claude|\.codex|\.gemini|\.hermes)(?:[\\/]|$)/;
    const insideDisabledHome = /[\\/](?:\.claude|Claude|\.codex|\.gemini|\.hermes)[\\/]/;
    const forbidden = touched.filter((entry) => disabledHome.test(entry)
      && (!/^(?:lstat|readlink):/.test(entry) || insideDisabledHome.test(entry) || entry.endsWith(".claude.json")));
    expect(forbidden).toEqual([]);
  });

  it("keeps refusing an enabled engine's skill that links into a disabled engine's real home", () => {
    const home = makeTempDir("omb-setup-linked-home-");
    const privateCodex = join(home, "private-codex");
    mkdirSync(privateCodex, { recursive: true });
    writeFileSync(join(privateCodex, "SKILL.md"), "---\nname: private\ndescription: Codex home\n---\nbody\n");
    writeFileSync(join(privateCodex, "auth.json"), "{}");
    symlinkSync(privateCodex, join(home, ".codex"), "junction");
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(privateCodex, join(home, ".claude", "skills", "private"), "junction");

    const reads: string[] = [];
    const { lstatSync, readdirSync, readlinkSync, realpathSync, readFileSync } = require("node:fs") as typeof import("node:fs");
    const spyFs: SetupFs = {
      lstat: (path) => { try { return lstatSync(path); } catch { return null; } },
      readdir: (path) => { reads.push(path); try { return readdirSync(path); } catch { return null; } },
      readlink: (path) => { try { return readlinkSync(path); } catch { return null; } },
      realpath: (path) => { try { return realpathSync(path); } catch { return null; } },
      read: (path) => { reads.push(path); try { return readFileSync(path); } catch { return null; } },
    };
    const machine: SetupMachine = { home, platform: "linux", env: {}, fs: spyFs };
    const host = (disabled: ReadonlySet<string>): SetupHost => ({
      mcpServers: () => ({}),
      mcpPolicyRefusal: () => undefined,
      persistMcpServers: () => {},
      mcpConfigBusy: { get: () => false, set: () => {} },
      disabledEngines: () => disabled,
    });
    const realPrivate = realpathSync(privateCodex);
    const insidePrivate = (path: string) => { try { return realpathSync(path).startsWith(realPrivate); } catch { return path.startsWith(privateCodex); } };

    for (const disabled of [new Set<string>(), new Set(["codex"])]) {
      reads.length = 0;
      const detected = detectSetup(machine, host(disabled));
      expect(detected.skills.map((skill) => skill.name), [...disabled].join()).not.toContain("private");
      if (disabled.size) expect(reads.filter(insidePrivate)).toEqual([]);
    }
  });
});

describe("background engine and CLI updaters skip disabled drivers", () => {
  it("engine updater never checks, updates or lists disabled drivers", async () => {
    const dir = makeTempDir("omb-updater-");
    const npmVersion = vi.fn(() => "1.0.0");
    const npmLatest = vi.fn(async () => "2.0.0");
    const updateNpm = vi.fn(async () => {});
    const plan: EnginePlan = {
      driverKind: "claudeAgent",
      name: "Claude",
      pin: { minimum: "1.0.0", target: "2.0.0" },
      npm: "@anthropic-ai/claude-code",
      cli: "claude",
    };
    const updater = createEngineUpdater({
      plans: [plan],
      baseDir: dir,
      statePath: join(dir, "engine-updates.json"),
      turnRunning: () => false,
      disabled: () => new Set(["claudeAgent"]),
      steps: { npmVersion, npmLatest, updateNpm, sweep: async () => {}, imageVersion: () => null, orderPath: () => {} },
    });
    await updater.check({ force: true });
    expect(await updater.engines({ fresh: true })).toEqual([]);
    expect(updater.shown("claudeAgent")).toEqual({});
    expect(npmVersion).not.toHaveBeenCalled();
    expect(npmLatest).not.toHaveBeenCalled();
    expect(updateNpm).not.toHaveBeenCalled();
  });

  it("engine updater rechecks the disabled set before each plan of a pass", async () => {
    const dir = makeTempDir("omb-updater-mid-");
    const off = new Set<string>();
    let resume!: () => void;
    const paused = new Promise<void>((resolvePaused) => { resume = resolvePaused; });
    const npmVersion = vi.fn((_pkg: string) => "1.0.0");
    const updateNpm = vi.fn(async ({ pkg }: { pkg: string }) => {
      if (pkg === "first-engine") { off.add("kimiAgent"); await paused; }
    });
    const plans: EnginePlan[] = [
      { driverKind: "claudeAgent", name: "Claude", pin: { minimum: "1.0.0", target: "2.0.0" }, npm: "first-engine", cli: "claude" },
      { driverKind: "kimiAgent", name: "Kimi", pin: { minimum: "1.0.0", target: "2.0.0" }, npm: "second-engine", cli: "kimi" },
    ];
    const updater = createEngineUpdater({
      plans,
      baseDir: dir,
      statePath: join(dir, "engine-updates.json"),
      turnRunning: () => false,
      disabled: () => off,
      steps: { npmVersion, npmLatest: async () => "2.0.0", updateNpm, sweep: async () => {}, imageVersion: () => null, orderPath: () => {} },
    });
    const pass = updater.check({ force: true });
    await vi.waitFor(() => expect(updateNpm).toHaveBeenCalledTimes(1));
    resume();
    await pass;
    expect(npmVersion.mock.calls.map(([pkg]) => pkg)).not.toContain("second-engine");
    expect(updateNpm).toHaveBeenCalledTimes(1);
  });

  it("engine updater starts no install, handshake or switch once a driver is disabled mid-update", async () => {
    const dir = makeTempDir("omb-updater-inplan-");
    const off = new Set<string>();
    const plan: EnginePlan = { driverKind: "claudeAgent", name: "Claude", pin: { minimum: "1.0.0", target: "latest", acp: ["--acp"] }, npm: "claude-engine", cli: "claude" };
    const options = (steps: Partial<Parameters<typeof createEngineUpdater>[0]["steps"]>) => ({
      plans: [plan],
      baseDir: dir,
      statePath: join(dir, "engine-updates.json"),
      turnRunning: () => false,
      disabled: () => off,
      steps: { npmVersion: () => "1.0.0", sweep: async () => {}, imageVersion: () => null, orderPath: () => {}, ...steps },
    });

    const install = vi.fn(async () => {});
    await createEngineUpdater(options({ npmLatest: async () => { off.add("claudeAgent"); return "2.0.0"; }, updateNpm: install })).check({ force: true });
    expect(install).not.toHaveBeenCalled();

    off.clear();
    const handshake = vi.fn(async () => null);
    const refusals: Array<string | null> = [];
    await createEngineUpdater(options({
      npmLatest: async () => "2.0.0",
      handshake,
      updateNpm: async ({ beforeSwitch }) => {
        off.add("claudeAgent");
        refusals.push(await beforeSwitch!("claude"));
        throw new Error("switch refused");
      },
    })).check({ force: true });
    expect(handshake).not.toHaveBeenCalled();
    expect(refusals).toEqual(["it was disabled"]);

    off.clear();
    const listed = await createEngineUpdater(options({ npmLatest: async () => { off.add("claudeAgent"); return "2.0.0"; } })).engines({ fresh: true });
    expect(listed).toEqual([]);

    off.clear();
    const opened = vi.fn();
    const turnRunning = vi.fn(() => false);
    const switched: Array<string | null> = [];
    await createEngineUpdater({
      ...options({
        npmLatest: async () => "2.0.0",
        handshake: async () => null,
        updateNpm: async ({ beforeSwitch }) => { switched.push(await beforeSwitch!("claude")); throw new Error("switch refused"); },
      }),
      turnRunning,
      gate: { admit: (_engine, start) => start(), shut: async () => { off.add("claudeAgent"); turnRunning.mockClear(); return opened; }, shutNow: () => true },
    }).check({ force: true });
    expect(switched).toEqual(["it was disabled"]);
    expect(opened).toHaveBeenCalled();
    expect(turnRunning).not.toHaveBeenCalled();
  });

  it("CLI updater skips disabled driver kinds without locating executables or asking npm", async () => {
    const locate = vi.fn(() => ({ found: "/usr/bin/claude", real: "/usr/bin/claude" }));
    const latest = vi.fn(async () => "9.9.9");
    const plan: CliPlan = { driverKind: "claudeAgent", name: "Claude Code", cli: "claude", npm: "@anthropic-ai/claude-code" };
    const updates = createCliUpdates({
      plans: [plan],
      instances: () => [{ instanceId: "claude", driverKind: "claudeAgent", cli: "claude", version: "1.0.0" }],
      disabled: () => new Set(["claudeAgent"]),
      locate,
      latest,
    });
    expect(await updates.rows({ fresh: true })).toEqual([]);
    expect(locate).not.toHaveBeenCalled();
    expect(latest).not.toHaveBeenCalled();
  });
});

describe("config patch validation and reload classification", () => {
  const baseDeps = () => ({
    cfg: { defaultModelSelection: { instanceId: "codex", model: "gpt-5" } },
    providerConfigs: {
      claude: { driver: "claudeAgent" },
      codex: { driver: "codex" },
      kimi: { driver: "kimiAgent" },
    },
    store: {
      bots: [{ id: "b1", name: "Helper", modelSelection: { instanceId: "codex", model: "gpt-5" } }],
      tasks: () => [],
    },
  });

  it("refuses unpinning an env-disabled driver and keeps env-only drivers out of persisted config.json", () => {
    const env = { OMB_DISABLED_ENGINES: "claudeAgent" };
    const unpin = planDisabledEnginesPatch({ ...baseDeps(), patch: { disabledEngines: [] }, env });
    expect(unpin).toMatchObject({ ok: false, status: 409, code: "disabled_engines_env" });

    const disableAnother = planDisabledEnginesPatch({
      ...baseDeps(),
      patch: { disabledEngines: ["claudeAgent", "kimiAgent"] },
      env,
    });
    expect(disableAnother).toEqual({ ok: true, persisted: ["kimiAgent"], newlyDisabled: ["kimiAgent"] });
  });

  it("refuses disabling an engine while a bot, conversation, active turn or default model uses it", () => {
    const used = planDisabledEnginesPatch({
      ...baseDeps(),
      patch: { disabledEngines: ["codex"] },
      env: {},
    });
    expect(used).toMatchObject({ ok: false, status: 409 });

    const inThread = planDisabledEnginesPatch({
      ...baseDeps(),
      store: {
        bots: [{ id: "b1", name: "Helper", modelSelection: { instanceId: "codex", model: "gpt-5" } }],
        tasks: () => [{ title: "Planning", modelSelection: { instanceId: "kimi", model: "k2" } }],
      },
      patch: { disabledEngines: ["kimiAgent"] },
      env: {},
    });
    expect(inThread).toMatchObject({ ok: false, status: 409 });
    if (!inThread.ok) expect(inThread.error).toContain("Planning");

    const busy = planDisabledEnginesPatch({
      ...baseDeps(),
      busySelections: () => [{ instanceId: "kimi", model: "k2" }],
      patch: { disabledEngines: ["kimiAgent"] },
      env: {},
    });
    expect(busy).toMatchObject({ ok: false, status: 409 });

    const image = planDisabledEnginesPatch({
      ...baseDeps(),
      store: {
        bots: [{ id: "b1", name: "Helper", modelSelection: { instanceId: "codex", model: "gpt-5" }, imageModelSelection: { instanceId: "claude" } }],
        tasks: () => [],
      },
      patch: { disabledEngines: ["claudeAgent"] },
      env: {},
    });
    expect(image).toMatchObject({ ok: false, status: 409 });

    const template = planDisabledEnginesPatch({
      ...baseDeps(),
      patch: { disabledEngines: ["claudeAgent"], newBotDefaults: { profile: { modelSelection: { instanceId: "claude" } } } },
      env: {},
    });
    expect(template).toMatchObject({ ok: false, status: 409 });

    const savedTemplate = planDisabledEnginesPatch({
      ...baseDeps(),
      cfg: { defaultModelSelection: { instanceId: "codex", model: "gpt-5" }, newBotDefaults: { profile: { modelSelection: { instanceId: "claude" } } } },
      patch: { disabledEngines: ["claudeAgent"] },
      env: {},
    });
    expect(savedTemplate).toMatchObject({ ok: false, status: 409 });

    const templateMovedAway = planDisabledEnginesPatch({
      ...baseDeps(),
      cfg: { defaultModelSelection: { instanceId: "claude", model: "opus" } },
      patch: { disabledEngines: ["claudeAgent"], newBotDefaults: { profile: { modelSelection: { instanceId: "codex" } } } },
      env: {},
    });
    expect(templateMovedAway).toMatchObject({ ok: true, newlyDisabled: ["claudeAgent"] });

    const defaultMovesTemplate = planDisabledEnginesPatch({
      ...baseDeps(),
      cfg: { defaultModelSelection: { instanceId: "claude", model: "opus" }, newBotDefaults: { profile: { modelSelection: { instanceId: "claude" } } } },
      patch: { disabledEngines: ["claudeAgent"], defaultModelSelection: { instanceId: "codex", model: "gpt-5" } },
      env: {},
    });
    expect(defaultMovesTemplate).toMatchObject({ ok: true, newlyDisabled: ["claudeAgent"] });
  });

  it("saves a disabled built-in instance with the fleet, so enabling it again brings it back", () => {
    const cfg: AppConfig = { disabledEngines: ["claudeAgent"] };
    const saved = persistableInstanceConfigs(cfg);
    expect(saved.claude?.driver).toBe("claudeAgent");
    expect(instanceConfigs(cfg).claude).toBeUndefined();
    const enabled: AppConfig = { instances: saved };
    expect(instanceConfigs(enabled).claude?.driver).toBe("claudeAgent");
  });

  it("marks config.json edits to disabledEngines as requiring a restart on reload", () => {
    const cfg: AppConfig = {};
    const text = JSON.stringify({ disabledEngines: ["claudeAgent"] });
    const result = reloadConfig({
      cfg,
      read: () => text,
      load: () => ({ disabledEngines: ["claudeAgent"] }),
      engines: (c) => instanceConfigs(c),
    });
    expect(result).toEqual({ ok: true, applied: [], restart: ["disabledEngines"] });
  });
});

describe("instance routes refuse mutations and probes for disabled engines", () => {
  function invokeRoute(
    handler: ReturnType<typeof createInstanceRoutes>,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    return new Promise((resolve) => {
      const ctx: RouteContext = {
        req: { headers: { "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage,
        res: { setHeader: () => {} } as unknown as ServerResponse,
        url: new URL(`http://127.0.0.1${path}`),
        path,
        method,
        auth: { kind: "loopback", scopes: ["admin", "client"] },
        json: (_res, status, payload) => { resolve({ status, body: payload as Record<string, unknown> }); return true; },
        readBody: async () => (body ?? {}) as Record<string, unknown>,
      };
      void handler(ctx);
    });
  }

  function instanceDeps(cfg: AppConfig, testCliBinary: InstanceRouteDeps["testCliBinary"], persistProviderInstance: InstanceRouteDeps["persistProviderInstance"] = async () => {}): InstanceRouteDeps {
    return {
      store: { bots: [], tasks: () => [] },
      cfg,
      registry: {
        get: () => null,
        refreshModels: async () => false,
        installRuntime: async () => false,
        installProgress: () => undefined,
        cliTarget: () => null,
        forgetSnapshots: () => {},
        onWrongCli: () => {},
      },
      sessions: { isLive: () => true },
      providerAuthSessions: {
        status: async () => ({ phase: "idle" } as never),
        start: async () => ({ phase: "idle" } as never),
        revokeOwner: () => {},
        signOut: async () => {},
        complete: async () => {},
        cancel: async () => {},
      },
      hostedModels: false,
      providerConfigBusy: { get: () => false, set: () => {} },
      providerInstancesChanging: new Set(),
      describeInstances: async () => [],
      persistProviderInstance,
      configStatus: () => ({}),
      broadcast: () => {},
      testCliBinary,
      cliProbeEnvironment: () => ({}),
      threadBusy: () => false,
      botForThread: () => null,
      groupTurnsForBot: () => [],
      runningInstanceId: () => undefined,
    };
  }

  it("opens no sign-in Terminal for an engine disabled while the request body was read", async () => {
    const cfg: AppConfig = {};
    bindDisabledEngines(() => cfg);
    const openSignInTerminal = vi.fn(async () => {});
    const deps = instanceDeps(cfg, vi.fn(async () => ({ ok: true })));
    const live = { instanceId: "claude", driverKind: "claudeAgent", openSignInTerminal };
    deps.registry = { ...deps.registry, get: ((id: string) => (id === "claude" && !cfg.disabledEngines ? live : null)) as never };
    const routes = createInstanceRoutes({ ...deps, env: {}, teamHomes: () => false });
    const reply = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
      void routes({
        req: { headers: { "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage,
        res: { setHeader: () => {} } as unknown as ServerResponse,
        url: new URL("http://127.0.0.1/api/instances/claude/auth/terminal"),
        path: "/api/instances/claude/auth/terminal",
        method: "POST",
        auth: { kind: "loopback", scopes: ["admin", "client"], desktopViewer: true } as RouteContext["auth"],
        json: (_res, status, payload) => { resolve({ status, body: payload as Record<string, unknown> }); return true; },
        readBody: async () => { cfg.disabledEngines = ["claudeAgent"]; return {}; },
      });
    });
    expect(reply.status).not.toBe(200);
    expect(openSignInTerminal).not.toHaveBeenCalled();
  });

  it("rechecks the disable switch after a slow request body arrives", async () => {
    const cfg: AppConfig = {};
    bindDisabledEngines(() => cfg);
    const persist = vi.fn(async () => {});
    const routes = createInstanceRoutes(instanceDeps(cfg, vi.fn(async () => ({ ok: true })), persist));
    const reply = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
      void routes({
        req: { headers: { "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage,
        res: { setHeader: () => {} } as unknown as ServerResponse,
        url: new URL("http://127.0.0.1/api/instances/claude-accounts"),
        path: "/api/instances/claude-accounts",
        method: "POST",
        auth: { kind: "loopback", scopes: ["admin", "client"] },
        json: (_res, status, payload) => { resolve({ status, body: payload as Record<string, unknown> }); return true; },
        readBody: async () => { cfg.disabledEngines = ["claudeAgent"]; return { displayName: "Work" }; },
      });
    });
    expect(reply.status).toBe(409);
    expect(reply.body.code).toBe("engine_disabled");
    expect(persist).not.toHaveBeenCalled();
  });
  it("hides disabled entries from /api/instances/hidden and blocks engine-specific routes with 409", async () => {
    const cfg: AppConfig = {
      disabledEngines: ["claudeAgent", "codex", "openai-compat", "antigravityAgent"],
      instances: {
        claude: { driver: "claudeAgent", hidden: true },
        kimi: { driver: "kimiAgent", hidden: true },
      },
    };
    bindDisabledEngines(() => cfg);
    const testCliBinary = vi.fn(async () => ({ ok: true }));
    const routes = createInstanceRoutes(instanceDeps(cfg, testCliBinary));

    const hidden = await invokeRoute(routes, "GET", "/api/instances/hidden");
    expect(hidden.status).toBe(200);
    expect(hidden.body.instances).toEqual([{ instanceId: "kimi", driverKind: "kimiAgent", displayName: "Kimi" }]);

    for (const [method, path, body] of [
      ["POST", "/api/instances/claude-accounts", { displayName: "Work" }],
      ["POST", "/api/instances/claude-endpoint", { displayName: "GW", baseUrl: "https://example.com", token: "tok" }],
      ["POST", "/api/instances/claude-bedrock", { displayName: "Bedrock", profile: "dev", region: "us-east-1" }],
      ["POST", "/api/instances/codex-endpoint", { displayName: "GW", baseUrl: "https://example.com", token: "tok" }],
      ["POST", "/api/instances/chatgpt-accounts", { displayName: "Work" }],
      ["POST", "/api/instances/openai-compat", { displayName: "Local", url: "http://127.0.0.1:11434/v1", apiKey: "k" }],
      ["GET", "/api/instances/ollama", undefined],
      ["POST", "/api/cli-test", { cli: "claude", driver: "claudeAgent" }],
      ["PATCH", "/api/instances/claude", { hidden: false }],
      ["DELETE", "/api/instances/claude", undefined],
    ] as const) {
      const reply = await invokeRoute(routes, method, path, body);
      expect(reply.status, `${method} ${path}`).toBe(409);
      expect(reply.body.code).toBe("engine_disabled");
    }
    expect(testCliBinary).not.toHaveBeenCalled();
    const unnamed = await invokeRoute(routes, "POST", "/api/cli-test", { cli: "/usr/bin/claude" });
    expect(unnamed.status).toBe(400);
    expect(unnamed.body.code).toBe("engine_required");
    const unknown = await invokeRoute(routes, "POST", "/api/cli-test", { cli: "/usr/bin/claude", driver: "notAnEngine" });
    expect(unknown.status).toBe(400);
    expect(testCliBinary).not.toHaveBeenCalled();

    const agyRoutes = createAntigravityAccountRoutes({
      instances: () => persistableInstanceConfigs(cfg),
      persist: async () => {},
      describe: async () => [],
      exclusive: (work) => work(),
    });
    const agyReply = await invokeRoute(agyRoutes, "POST", "/api/instances/antigravity-accounts", { displayName: "Work", sourceInstanceId: "antigravity" });
    expect(agyReply.status).toBe(409);
    expect(agyReply.body.code).toBe("engine_disabled");

    expect(disabledEngineRefusal("claudeAgent", cfg)).toContain("Claude is disabled");
    expect(isKeyHiddenByDisabledEngines("anthropic", ["claudeAgent"])).toBe(true);
    expect(isKeyHiddenByDisabledEngines("mistral", ["mistral"])).toBe(false);
    expect(isKeyHiddenByDisabledEngines("mistral", ["mistral", "mistralVibeAgent"])).toBe(true);
  });
});
