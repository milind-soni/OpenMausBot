import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelCatalog, ProviderDriver, ProviderInstance, SendTurnInput } from "./contracts.ts";
import { createAcpDriver, type AcpSupport } from "./drivers/acp/core.ts";
import { acpModelCatalog, modelReadBeganAt } from "./drivers/acp/model-catalog.ts";
import { createOpenCodeDriver } from "./drivers/acp/opencode-go.ts";
import { keepOpenCodeModelsFresh } from "./drivers/acp/opencode-model-refresh.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import * as procs from "./procs.ts";
import { holdUntilFirstEngineRead, holdUntilStartupRead } from "./first-engine-read.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { openStartupModelCatalog, readStartupModelCache, startupRefreshNow, startupRefreshTurn, readStartupModelCacheEntry, STARTUP_MODEL_CACHE_FRESH_MS, SMALL_BOX_CATALOG_WAIT_MS, modelReadFailed, modelReadHasFailed, unconfirmedModelCatalog, writeStartupModelCache } from "./startup-model-catalog.ts";
import * as startupModelCatalog from "./startup-model-catalog.ts";

/** A box above the small line, whatever machine runs the tests: the small box's own paths are tested with explicit sizes. */
vi.mock("./box-memory.ts", async (original) => ({
  ...await original<typeof import("./box-memory.ts")>(),
  boxMemory: () => ({ bytes: 16 * 1024 ** 3, cgroupLimit: null }),
}));

const CACHED: ModelCatalog = {
  default: "cached-model",
  options: [{ id: "cached-model", label: "Cached" }],
};
/** Saved by a run long enough ago that a later start reads the list again. */
const STALE = { checkedAt: Date.now() - STARTUP_MODEL_CACHE_FRESH_MS };
const FRESH: ModelCatalog = {
  default: "fresh-model",
  options: [{ id: "fresh-model", label: "Fresh" }],
};

function seedBots(): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "bot-1" }]));
}

function deferredCatalog(): { promise: Promise<ModelCatalog>; release: (catalog: ModelCatalog) => void } {
  let release: (catalog: ModelCatalog) => void = () => {};
  const promise = new Promise<ModelCatalog>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function slowDriver(gate: Promise<ModelCatalog>): {
  driver: ProviderDriver<Record<string, unknown>>;
  seenByTurn: () => ModelCatalog | null;
} {
  let seen: ModelCatalog | null = null;
  const driver: ProviderDriver<Record<string, unknown>> = {
    driverKind: "slow-catalog",
    metadata: { displayName: "Slow catalog" },
    models: { default: "static-model", options: [{ id: "static-model", label: "Static" }] },
    decodeConfig: (raw) => (raw ?? {}) as Record<string, unknown>,
    defaultConfig: () => ({}),
    async create(input): Promise<ProviderInstance> {
      let models = driver.models;
      const opened = await openStartupModelCatalog({
        instanceId: input.instanceId,
        use: (catalog) => { models = catalog; },
        current: () => models,
        refresh: async () => { models = await gate; },
      });
      const startupModelRefresh = opened?.pending;
      return {
        instanceId: input.instanceId,
        driverKind: "slow-catalog",
        displayName: input.displayName,
        enabled: input.enabled,
        get models() { return models; },
        ...(startupModelRefresh ? { startupModelRefresh } : {}),
        snapshot: async () => ({ state: "available", version: "0" }),
        adapter: {
          provider: "slow-catalog",
          capabilities: { sessionModelSwitch: "unsupported" },
          sendTurn: async () => {
            if (startupModelRefresh) await startupModelRefresh;
            seen = models;
            return { turnId: "turn-1" };
          },
          interruptTurn: async () => {},
          respondToRequest: async () => "unavailable" as const,
          hasSession: () => false,
          stopAll: async () => {},
          onEvent: () => () => {},
        },
        dispose: async () => {},
      };
    },
  };
  return { driver, seenByTurn: () => seen };
}

const acpSupport = (resolveModels: NonNullable<AcpSupport["resolveModels"]>): AcpSupport => ({
  driverKind: "startup-catalog-test",
  displayName: "Startup catalog",
  models: { default: "static-model", options: [{ id: "static-model", label: "Static" }] },
  defaultCli: "startup-catalog-test",
  nativeSource: "startup-catalog-test.acp",
  loginNote: "not signed in",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
  resolveModels,
});

async function settledSoon(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  // create() and registry.load() queue a few already-resolved awaits; a refresh still on the gate never settles inside this drain.
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  return settled;
}

describe("startup model catalogs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(join(DATA_DIR, "bots.json"), { force: true });
    rmSync(join(DATA_DIR, "providers", "engine-models"), { recursive: true, force: true });
  });

  it("keeps a model the organization turned off marked in the saved list, so no start offers it while its refresh waits", () => {
    writeStartupModelCache("org-blocked", { default: "a", options: [{ id: "a", label: "A" }, { id: "b", label: "B", orgBlocked: true }] });
    expect(readStartupModelCache("org-blocked")?.options[1]).toEqual({ id: "b", label: "B", orgBlocked: true });
  });

  it("preserves per-model effortLevels in the saved list so warm restarts do not leak unsupported efforts, and reads an empty list as none", () => {
    writeStartupModelCache("per-model-efforts", {
      default: "gpt-5.4",
      options: [
        { id: "gpt-5.4", label: "GPT-5.4", effortLevels: ["low", "high", "ultra"] },
        { id: "gpt-5.3", label: "GPT-5.3", effortLevels: ["low", "high"] },
        { id: "gpt-4o", label: "GPT-4o", effortLevels: [] },
      ],
    });
    expect(readStartupModelCache("per-model-efforts")?.options).toEqual([
      { id: "gpt-5.4", label: "GPT-5.4", effortLevels: ["low", "high", "ultra"] },
      { id: "gpt-5.3", label: "GPT-5.3", effortLevels: ["low", "high"] },
      { id: "gpt-4o", label: "GPT-4o" },
    ]);
  });

  it("does not wait for a slow refresh when a later start already has a catalog", async () => {
    seedBots();
    writeStartupModelCache("slow", CACHED, STALE);
    const gate = deferredCatalog();
    const { driver } = slowDriver(gate.promise);
    const registry = new ProviderRegistry([driver]);
    const loading = registry.load({ slow: { driver: "slow-catalog" } });
    expect(await settledSoon(loading)).toBe(true);
    await loading;
    expect(registry.get("slow")!.models).toEqual(CACHED);
    expect(registry.get("slow")!.startupModelRefresh).toEqual(expect.any(Promise));
    gate.release(FRESH);
    await registry.get("slow")!.startupModelRefresh;
    expect(registry.get("slow")!.models).toEqual(FRESH);
  });

  it("holds a later start's refresh behind the first engine read only while a saved list stands in, and a first run's never", async () => {
    seedBots();
    let refreshes = 0;
    const open = (instanceId = "held") => openStartupModelCatalog({ instanceId, use: () => {}, current: () => CACHED, refresh: async () => { refreshes += 1; } });
    writeStartupModelCache("held", CACHED, STALE);
    const release = holdUntilFirstEngineRead();
    const opened = open() as { pending: Promise<void> };
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    expect(refreshes).toBe(0);
    await (open("nothing-saved") as { pending: Promise<void> }).pending;
    expect(refreshes).toBe(1);
    refreshes = 0;
    release();
    await opened.pending;
    expect(refreshes).toBe(1);
    writeStartupModelCache("held", CACHED, STALE);
    await (open() as { pending: Promise<void> }).pending;
    expect(refreshes).toBe(2);

    rmSync(join(DATA_DIR, "bots.json"), { force: true });
    const releaseAgain = holdUntilFirstEngineRead();
    await open();
    expect(refreshes).toBe(3);
    releaseAgain();
  });

  it("uses a list read within the fresh window as it is, and reads an older one again", async () => {
    seedBots();
    let refreshes = 0;
    const now = 1_800_000_000_000;
    const open = (instanceId: string, age: number, build?: string) => {
      writeStartupModelCache(instanceId, CACHED, { checkedAt: now - age, ...(build ? { build } : {}) });
      let used: ModelCatalog | null = null;
      const opened = openStartupModelCatalog({ instanceId, use: (catalog) => { used = catalog; }, current: () => CACHED,
        refresh: async () => { refreshes += 1; }, now });
      return { opened, used: () => used };
    };
    const fresh = open("timed-fresh", STARTUP_MODEL_CACHE_FRESH_MS - 1);
    expect(fresh.used()).toEqual(CACHED);
    expect(await fresh.opened).toBeNull();
    expect(refreshes).toBe(0);
    await (open("timed-old", STARTUP_MODEL_CACHE_FRESH_MS).opened as { pending: Promise<void> }).pending;
    expect(refreshes).toBe(1);
    // A clock set back is no proof the list is fresh, and another build's CLIs may list other models.
    await (open("timed-ahead", -60_000).opened as { pending: Promise<void> }).pending;
    expect(refreshes).toBe(2);
    await (open("timed-build", 0, "0.0.1 an older image").opened as { pending: Promise<void> }).pending;
    expect(refreshes).toBe(3);
    expect(readStartupModelCacheEntry("timed-fresh")).toMatchObject({ catalog: CACHED, checkedAt: now - STARTUP_MODEL_CACHE_FRESH_MS + 1, build: expect.any(String) });
  });

  it("reads the list again when an engine opens a second time in one run: its key or settings just changed", async () => {
    seedBots();
    let refreshes = 0;
    const open = () => openStartupModelCatalog({ instanceId: "reopened", use: () => {}, current: () => CACHED, refresh: async () => { refreshes += 1; } });
    writeStartupModelCache("reopened", CACHED);
    expect(await open()).toBeNull();
    expect(refreshes).toBe(0);
    await (open() as { pending: Promise<void> }).pending;
    expect(refreshes).toBe(1);

    // A key saved in a server's first run: the bots exist by then, and the engine has opened once already.
    rmSync(join(DATA_DIR, "bots.json"), { force: true });
    const firstRun = () => openStartupModelCatalog({ instanceId: "first-run", use: () => {}, current: () => CACHED, refresh: async () => { refreshes += 1; } });
    await firstRun();
    expect(refreshes).toBe(2);
    seedBots();
    await (firstRun() as { pending: Promise<void> }).pending;
    expect(refreshes).toBe(3);
  });

  it("reads a list the engine did not confirm again at the next start", async () => {
    seedBots();
    const standIn = { ...CACHED };
    unconfirmedModelCatalog(standIn);
    writeStartupModelCache("unconfirmed", standIn);
    expect(readStartupModelCacheEntry("unconfirmed")?.checkedAt).toBe(0);
    let refreshes = 0;
    const opened = openStartupModelCatalog({ instanceId: "unconfirmed", use: () => {}, current: () => standIn, refresh: async () => { refreshes += 1; } }) as { pending: Promise<void> };
    await opened.pending;
    expect(refreshes).toBe(1);
  });

  it("stamps the saved list with the time its refresh began, so a config edit during the refresh still counts as newer", async () => {
    seedBots();
    writeStartupModelCache("observed-at", CACHED, STALE);
    let refreshStartedAt = 0;
    const opened = openStartupModelCatalog({
      instanceId: "observed-at",
      use: () => {},
      current: () => FRESH,
      refresh: async () => {
        refreshStartedAt = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 25));
      },
    }) as { pending: Promise<void> };
    await opened.pending;
    const saved = readStartupModelCacheEntry("observed-at");
    expect(saved?.catalog).toEqual(FRESH);
    expect(saved?.checkedAt).toBeLessThanOrEqual(refreshStartedAt);
  });

  it("a later start of Codex on a fresh list starts no app-server; on an older one it does, once the first engine is read", async () => {
    seedBots();
    const appServers = () => spawn.mock.calls.filter(([, args]) => (args as string[] | undefined)?.[0] === "app-server").length;
    const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => { throw new Error("spawned"); });
    const start = () => CodexDriver.create({ instanceId: "codex-later", displayName: "Codex", environment: {}, enabled: true, config: CodexDriver.defaultConfig() });
    writeStartupModelCache("codex-later", CACHED);
    const fresh = await start();
    expect(fresh.models).toEqual(CACHED);
    expect(fresh.startupModelRefresh).toBeUndefined();
    expect(appServers()).toBe(0);
    await fresh.dispose();
    writeStartupModelCache("codex-later", CACHED, STALE);
    const stale = await start();
    await stale.startupModelRefresh;
    expect(appServers()).toBe(1);
    await stale.dispose();
  });

  it.each([
    { configAge: "newer", offsetSeconds: 1, refresh: true },
    { configAge: "equal", offsetSeconds: 0, refresh: false },
    { configAge: "older", offsetSeconds: -1, refresh: false },
    { configAge: "missing", offsetSeconds: undefined, refresh: false },
  ])("refreshes OpenCode on restart only when its global config is newer ($configAge)", async ({ configAge, offsetSeconds, refresh }) => {
    seedBots();
    const instanceId = `opencode-restart-${configAge}`;
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "studio-local/qwen3.5:9b";
    const loadCatalog = vi.fn(async () => ({
      ...CACHED,
      options: [...CACHED.options, { id: modelId, label: "Qwen3.5 9B" }],
    }));
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-restart-"));
    const release = holdUntilFirstEngineRead();
    let instance: ProviderInstance | undefined;
    try {
      if (offsetSeconds !== undefined) {
        const configDir = join(configHome, "opencode");
        const configPath = join(configDir, "opencode.json");
        mkdirSync(configDir);
        writeFileSync(configPath, JSON.stringify({
          provider: { "studio-local": { models: { "qwen3.5:9b": { name: "Qwen3.5 9B" } } } },
        }));
        const mtimeSeconds = checkedAt / 1000 + offsetSeconds;
        utimesSync(configPath, mtimeSeconds, mtimeSeconds);
      }
      instance = await driver.create({
        instanceId,
        displayName: "OpenCode",
        environment: { XDG_CONFIG_HOME: configHome },
        enabled: true,
        config: driver.defaultConfig(),
      });
      expect(instance.models).toEqual(CACHED);
      expect(loadCatalog).toHaveBeenCalledTimes(0);
      if (refresh) {
        expect(instance.startupModelRefresh).toEqual(expect.any(Promise));
        release();
        await instance.startupModelRefresh;
        expect(loadCatalog).toHaveBeenCalledTimes(1);
        expect(instance.models.options.map(({ id }) => id)).toContain(modelId);
        expect(readStartupModelCache(instanceId)?.options.map(({ id }) => id)).toContain(modelId);
      } else {
        expect(instance.startupModelRefresh).toBeUndefined();
        expect(readStartupModelCacheEntry(instanceId)).toMatchObject({ catalog: CACHED, checkedAt });
      }
    } finally {
      release();
      await instance?.dispose();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("picks up a provider added to opencode.json while OpenCode is already running", async () => {
    seedBots();
    const instanceId = "opencode-live-config";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    let offered = CACHED;
    const loadCatalog = vi.fn(async () => offered);
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-live-"));
    const registry = new ProviderRegistry([driver]);
    try {
      const configDir = join(configHome, "opencode");
      const configPath = join(configDir, "opencode.json");
      mkdirSync(configDir);
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({
        [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } },
      });
      const instance = registry.get(instanceId);
      expect(instance).not.toBeNull();
      instance!.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const reuse = { ms: 60_000, changed() {} };
      const listed = async () => (await registry.describe({ reuse })).find((row) => row.instanceId === instanceId)?.models;
      expect(loadCatalog).not.toHaveBeenCalled();
      expect(await listed()).toEqual(CACHED);
      expect(loadCatalog).not.toHaveBeenCalled();
      offered = {
        default: CACHED.default,
        options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }],
      };
      writeFileSync(configPath, JSON.stringify({
        provider: { bailian: { models: { "qwen4-max": { name: "Qwen4 Max" } } } },
      }));
      expect((await listed())?.options.map(({ id }) => id)).toContain(modelId);
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      expect((await listed())?.options.map(({ id }) => id)).toContain(modelId);
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      expect(readStartupModelCache(instanceId)?.options.map(({ id }) => id)).toContain(modelId);
    } finally {
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("does not let a read that began before an opencode.json edit stand for that edit", async () => {
    seedBots();
    const instanceId = "opencode-live-overlap";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    const gate = deferredCatalog();
    let calls = 0;
    const loadCatalog = vi.fn(async (_environment: unknown, _cli: unknown, options?: { refresh?: boolean }) => {
      if (!options?.refresh) return CACHED;
      calls += 1;
      return calls === 1 ? gate.promise : withNew;
    });
    const driver = createOpenCodeDriver(loadCatalog as never, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-overlap-"));
    const registry = new ProviderRegistry([driver]);
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = async () => (await registry.describe({ reuse: { ms: 60_000, changed() {} } })).find((row) => row.instanceId === instanceId)?.models;
      const settingsRefresh = instance.refreshModels!();
      await vi.waitFor(() => expect(calls).toBe(1));
      // Edited after the held read began, as a real save is.
      await new Promise((resolve) => setTimeout(resolve, 20));
      writeFileSync(configPath, JSON.stringify({ provider: { bailian: { models: { "qwen4-max": {} } } } }));
      const picker = listed();
      gate.release(CACHED);
      await settingsRefresh;
      expect((await picker)?.options.map(({ id }) => id)).toContain(modelId);
      expect(calls).toBe(2);
    } finally {
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("reads again when opencode.json is saved while that list's own read is still running", async () => {
    seedBots();
    const instanceId = "opencode-live-during-read";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    const gate = deferredCatalog();
    let calls = 0;
    const loadCatalog = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? gate.promise : withNew;
    });
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-during-read-"));
    const registry = new ProviderRegistry([driver]);
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = async () => (await registry.describe({ reuse: { ms: 60_000, changed() {} } })).find((row) => row.instanceId === instanceId)?.models;
      const seen = checkedAt / 1000 + 2;
      utimesSync(configPath, seen, seen);
      const picker = listed();
      await vi.waitFor(() => expect(calls).toBe(1));
      // Dated at the read's own start, the same millisecond a save can land in.
      const began = modelReadBeganAt(instanceId);
      expect(began).toEqual(expect.any(Number));
      utimesSync(configPath, began! / 1000, began! / 1000);
      expect(Math.abs(statSync(configPath).mtimeMs - began!)).toBeLessThan(1);
      gate.release(CACHED);
      expect((await picker)?.options.map(({ id }) => id)).toContain(modelId);
      expect(calls).toBe(2);
      await listed();
      expect(calls).toBe(2);
    } finally {
      gate.release(CACHED);
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("returns a model saved while the start-up read that list is waiting on is still running", async () => {
    seedBots();
    const instanceId = "opencode-live-during-startup";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    const startupGate = deferredCatalog();
    const followGate = deferredCatalog();
    let calls = 0;
    const loadCatalog = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return startupGate.promise;
      if (calls === 2) return followGate.promise;
      return withNew;
    });
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-during-startup-"));
    const registry = new ProviderRegistry([driver]);
    const releaseFirst = holdUntilFirstEngineRead();
    let picker: Promise<ModelCatalog | undefined> | undefined;
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const newer = checkedAt / 1000 + 2;
      utimesSync(configPath, newer, newer);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      expect(instance.startupModelRefresh).toEqual(expect.any(Promise));
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = async () => (await registry.describe({ reuse: { ms: 60_000, changed() {} } })).find((row) => row.instanceId === instanceId)?.models;
      picker = listed();
      releaseFirst();
      await vi.waitFor(() => expect(calls).toBe(1));
      const began = modelReadBeganAt(instanceId)!;
      utimesSync(configPath, (began + 5_000) / 1000, (began + 5_000) / 1000);
      startupGate.release(CACHED);
      await vi.waitFor(() => expect(calls).toBe(2));
      expect(await settledSoon(picker)).toBe(false);
      followGate.release(withNew);
      expect((await picker)?.options.map(({ id }) => id)).toContain(modelId);
      expect(calls).toBe(2);
    } finally {
      releaseFirst();
      startupGate.release(CACHED);
      followGate.release(withNew);
      await picker?.catch(() => {});
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("returns the new catalog to both listings when opencode.json is saved at the start-up read's own stamp", async () => {
    seedBots();
    const stamp = Math.floor(Date.now() / 1000) * 1000;
    const now = vi.spyOn(Date, "now").mockReturnValue(stamp);
    const instanceId = "opencode-live-startup-stamp";
    const checkedAt = stamp - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    const gate = deferredCatalog();
    const followGate = deferredCatalog();
    const loadCatalog = vi.fn(() => followGate.promise).mockImplementationOnce(() => gate.promise);
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-startup-stamp-"));
    const registry = new ProviderRegistry([driver]);
    const releaseFirst = holdUntilFirstEngineRead();
    let picker: Promise<ModelCatalog | undefined> | undefined;
    let concurrent: Promise<ModelCatalog | undefined> | undefined;
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const earlier = (stamp - 10_000) / 1000;
      utimesSync(configPath, earlier, earlier);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      expect(instance.startupModelRefresh).toEqual(expect.any(Promise));
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = async () => (await registry.describe({ reuse: { ms: 60_000, changed() {} } })).find((row) => row.instanceId === instanceId)?.models;
      picker = listed();
      releaseFirst();
      await vi.waitFor(() => expect(loadCatalog).toHaveBeenCalledTimes(1));
      concurrent = listed();
      expect(modelReadBeganAt(instanceId)).toBe(stamp);
      utimesSync(configPath, stamp / 1000, stamp / 1000);
      expect(statSync(configPath).mtimeMs).toBe(stamp);
      gate.release(CACHED);
      await vi.waitFor(() => expect(loadCatalog).toHaveBeenCalledTimes(2));
      expect(await settledSoon(concurrent)).toBe(false);
      followGate.release(withNew);
      expect(await Promise.all([picker, concurrent])).toEqual([withNew, withNew]);
      expect(readStartupModelCacheEntry(instanceId)?.checkedAt).toBe(stamp);
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
      releaseFirst();
      gate.release(CACHED);
      followGate.release(withNew);
      await Promise.allSettled([picker, concurrent]);
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("reads a future-dated opencode.json again when a read ends on an earlier covered mtime", async () => {
    seedBots();
    const instanceId = "opencode-live-covered-mtime";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    const gate = deferredCatalog();
    let calls = 0;
    const loadCatalog = vi.fn(async () => {
      calls += 1;
      if (calls === 2) return gate.promise;
      return calls === 1 ? CACHED : withNew;
    });
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-covered-mtime-"));
    const registry = new ProviderRegistry([driver]);
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = async () => (await registry.describe({ reuse: { ms: 60_000, changed() {} } })).find((row) => row.instanceId === instanceId)?.models;
      const future = Date.now() / 1000 + 3_600;
      utimesSync(configPath, future, future);
      await listed();
      expect(calls).toBe(1);
      const further = Date.now() / 1000 + 7_200;
      utimesSync(configPath, further, further);
      const during = listed();
      await vi.waitFor(() => expect(calls).toBe(2));
      utimesSync(configPath, future, future);
      gate.release(CACHED);
      expect((await during)?.options.map(({ id }) => id)).toContain(modelId);
      expect(calls).toBe(3);
    } finally {
      gate.release(CACHED);
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("starts a queued startup refresh from a model list without waiting out the small-box start-up read", async () => {
    vi.useFakeTimers();
    const releaseFirst = holdUntilFirstEngineRead();
    const releaseStartup = holdUntilStartupRead();
    let instance: ProviderInstance | undefined;
    let listed: Promise<void> | undefined;
    try {
      seedBots();
      const instanceId = "opencode-small-box-list";
      const checkedAt = Date.now() - 60_000;
      writeStartupModelCache(instanceId, CACHED, { checkedAt });
      let reads = 0;
      const opened = await openStartupModelCatalog({
        instanceId,
        use: () => {},
        current: () => CACHED,
        refresh: async () => { reads += 1; },
        modelConfigMtimeMs: () => Date.now() - 30_000,
        small: true,
      });
      expect(reads).toBe(0);
      instance = {
        instanceId,
        driverKind: "opencodeGo",
        displayName: "OpenCode",
        enabled: true,
        models: CACHED,
        startupModelRefresh: opened!.pending,
        refreshModels: async () => { reads += 1; },
        snapshot: async () => ({ state: "available", version: "0" }),
        dispose: async () => {},
        adapter: { provider: "opencodeGo", capabilities: { sessionModelSwitch: "unsupported" }, sendTurn: async () => ({ turnId: "t" }) },
      } as unknown as ProviderInstance;
      const prepare = keepOpenCodeModelsFresh(instance, instanceId, {
        everyMs: Infinity,
        configMtimeMs: () => Date.now() - 30_000,
      });
      releaseFirst();
      listed = prepare();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reads).toBe(1);
      await listed;
      expect(reads).toBe(1);
    } finally {
      releaseFirst();
      releaseStartup();
      await vi.advanceTimersByTimeAsync(SMALL_BOX_CATALOG_WAIT_MS);
      await listed?.catch(() => {});
      await instance?.dispose();
      vi.useRealTimers();
    }
  });

  it("reads an edited opencode.json again after the retry wait when the first read failed, without another edit", async () => {
    seedBots();
    const instanceId = "opencode-live-retry";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    let failing = true;
    const loadCatalog = vi.fn(async () => {
      if (failing) throw new Error("OpenCode did not list its models in time");
      return withNew;
    });
    let clock = Date.now();
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [], now: () => clock });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-retry-"));
    const registry = new ProviderRegistry([driver]);
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = async () => (await registry.describe({ reuse: { ms: 60_000, changed() {} } })).find((row) => row.instanceId === instanceId)?.models;
      writeFileSync(configPath, JSON.stringify({ provider: { bailian: { models: { "qwen4-max": {} } } } }));
      expect((await listed())?.options.map(({ id }) => id)).not.toContain(modelId);
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      failing = false;
      clock += 61_000;
      expect((await listed())?.options.map(({ id }) => id)).toContain(modelId);
      expect(loadCatalog).toHaveBeenCalledTimes(2);
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(2);
    } finally {
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it.each(["config refresh", "start-up read"])("backs off when a changed Go login supersedes a %s", async (read) => {
    seedBots();
    vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _options, callback) => callback(null, "2.3.1"));
    const instanceId = read === "start-up read" ? "opencode-startup-go-login" : "opencode-live-go-login";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const heldRead = deferredCatalog();
    const loadCatalog = vi.fn(async () => FRESH).mockImplementationOnce(() => heldRead.promise);
    let clock = Date.now();
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [], now: () => clock });
    const home = mkdtempSync(join(tmpdir(), "omb-opencode-go-login-"));
    const registry = new ProviderRegistry([driver]);
    const listed = async () => (await registry.describe()).find((row) => row.instanceId === instanceId);
    let pendingList: ReturnType<typeof listed> | undefined;
    try {
      const configDir = join(home, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      const save = (model: string, offsetSeconds: number) => {
        writeFileSync(configPath, JSON.stringify({ model }));
        const mtime = checkedAt / 1000 + offsetSeconds;
        utimesSync(configPath, mtime, mtime);
      };
      const login = (key: string) => writeFileSync(join(configDir, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key } }));
      const duringStartup = read === "start-up read";
      save("opencode-go/old", duringStartup ? 5 : -5);
      login("fixture-old");
      await registry.load({
        [instanceId]: { driver: "opencodeGo", environment: { HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, OPENCODE_AUTH_CONTENT: "" } },
      });
      const instance = registry.get(instanceId)!;
      expect(Boolean(instance.startupModelRefresh)).toBe(duringStartup);
      if (!duringStartup) save("opencode-go/new", 5);
      pendingList = listed();
      await vi.waitFor(() => expect(loadCatalog).toHaveBeenCalledTimes(1));
      login("fixture-new");
      expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
      heldRead.release(CACHED);
      expect(await pendingList).toMatchObject({ models: { default: "", options: [] }, modelsUnconfirmed: true });
      expect(await listed()).toMatchObject({ modelsUnconfirmed: true });
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      clock += 61_000;
      expect((await listed())?.models).toEqual(FRESH);
      expect(loadCatalog).toHaveBeenCalledTimes(2);
    } finally {
      heldRead.release(CACHED);
      await pendingList?.catch(() => {});
      await registry.disposeAll();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("lists an unchanged opencode.json from the saved list without waiting for a start-up read still running", async () => {
    seedBots();
    const instanceId = "opencode-live-unchanged";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - STARTUP_MODEL_CACHE_FRESH_MS - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const loadCatalog = vi.fn(async () => CACHED);
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-unchanged-"));
    const registry = new ProviderRegistry([driver]);
    const release = holdUntilFirstEngineRead();
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      expect(instance.startupModelRefresh).toEqual(expect.any(Promise));
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const rows = registry.describe({ reuse: { ms: 60_000, changed() {} } });
      expect(await settledSoon(rows)).toBe(true);
      expect((await rows).find((row) => row.instanceId === instanceId)?.models).toEqual(CACHED);
      expect(loadCatalog).not.toHaveBeenCalled();
    } finally {
      release();
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("reads once, and returns, when opencode.json is edited after a deferred start-up read has finished", async () => {
    seedBots();
    const instanceId = "opencode-live-after-startup";
    const staleAt = Math.floor(Date.now() / 1000) * 1000 - STARTUP_MODEL_CACHE_FRESH_MS - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt: staleAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    let offered = CACHED;
    const loadCatalog = vi.fn(async () => offered);
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-after-startup-"));
    const registry = new ProviderRegistry([driver]);
    const release = holdUntilFirstEngineRead();
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = staleAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      expect(instance.startupModelRefresh).toEqual(expect.any(Promise));
      release();
      await instance.startupModelRefresh;
      await new Promise((resolve) => setTimeout(resolve, 20));
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = async () => (await registry.describe({ reuse: { ms: 60_000, changed() {} } })).find((row) => row.instanceId === instanceId)?.models;
      const before = loadCatalog.mock.calls.length;
      offered = withNew;
      writeFileSync(configPath, JSON.stringify({ provider: { bailian: { models: { "qwen4-max": {} } } } }));
      const rows = listed();
      const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 2_000));
      expect(await Promise.race([rows.then(() => "listed"), timeout])).toBe("listed");
      expect((await rows)?.options.map(({ id }) => id)).toContain(modelId);
      expect(loadCatalog.mock.calls.length - before).toBe(1);
    } finally {
      release();
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("reads a future-dated opencode.json once, not again on every list", async () => {
    seedBots();
    const instanceId = "opencode-live-future";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const loadCatalog = vi.fn(async () => CACHED);
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-future-"));
    const registry = new ProviderRegistry([driver]);
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = () => registry.describe({ reuse: { ms: 60_000, changed() {} } });
      const future = Date.now() / 1000 + 3_600;
      utimesSync(configPath, future, future);
      await listed();
      await listed();
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(1);
    } finally {
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("reads a future-dated opencode.json again when a later save has an earlier mtime", async () => {
    seedBots();
    const instanceId = "opencode-live-future-then-saved";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    let offered = CACHED;
    const loadCatalog = vi.fn(async () => offered);
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-future-then-saved-"));
    const registry = new ProviderRegistry([driver]);
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = () => registry.describe({ reuse: { ms: 60_000, changed() {} } });
      const future = Date.now() / 1000 + 3_600;
      utimesSync(configPath, future, future);
      await listed();
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      offered = withNew;
      const later = Date.now() / 1000 + 2;
      utimesSync(configPath, later, later);
      expect((await listed()).find((row) => row.instanceId === instanceId)?.models.options.map(({ id }) => id)).toContain(modelId);
      expect(loadCatalog).toHaveBeenCalledTimes(2);
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(2);
    } finally {
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("retries an opencode.json edit when the read is unconfirmed but not failed", async () => {
    seedBots();
    const instanceId = "opencode-live-unconfirmed";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    let unconfirmed = true;
    const loadCatalog = vi.fn(async () => {
      if (!unconfirmed) return withNew;
      const partial = { default: withNew.default, options: withNew.options.map((option) => ({ ...option })) };
      unconfirmedModelCatalog(partial);
      return partial;
    });
    let clock = Date.now();
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [], now: () => clock });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-unconfirmed-"));
    const registry = new ProviderRegistry([driver]);
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = async () => (await registry.describe({ reuse: { ms: 60_000, changed() {} } })).find((row) => row.instanceId === instanceId)?.models;
      writeFileSync(configPath, JSON.stringify({ provider: { bailian: { models: { "qwen4-max": {} } } } }));
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      unconfirmed = false;
      clock += 61_000;
      expect((await listed())?.options.map(({ id }) => id)).toContain(modelId);
      expect(loadCatalog).toHaveBeenCalledTimes(2);
    } finally {
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("waits out the retry after an unconfirmed start-up read before discovering an edited opencode.json again", async () => {
    seedBots();
    const instanceId = "opencode-live-startup-unconfirmed";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const modelId = "bailian/qwen4-max";
    const withNew = { default: CACHED.default, options: [...CACHED.options, { id: modelId, label: "Qwen4 Max" }] };
    let unconfirmed = true;
    const loadCatalog = vi.fn(async () => {
      if (!unconfirmed) return withNew;
      const partial = { default: withNew.default, options: withNew.options.map((option) => ({ ...option })) };
      unconfirmedModelCatalog(partial);
      return partial;
    });
    let clock = Date.now();
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [], now: () => clock });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-startup-unconfirmed-"));
    const registry = new ProviderRegistry([driver]);
    const release = holdUntilFirstEngineRead();
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const newer = checkedAt / 1000 + 2;
      utimesSync(configPath, newer, newer);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      expect(instance.startupModelRefresh).toEqual(expect.any(Promise));
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      const listed = async () => (await registry.describe({ reuse: { ms: 60_000, changed() {} } })).find((row) => row.instanceId === instanceId)?.models;
      release();
      const waiting = listed();
      await instance.startupModelRefresh;
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      expect(readStartupModelCacheEntry(instanceId)?.checkedAt).toBe(0);
      await waiting;
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(1);
      unconfirmed = false;
      clock += 61_000;
      expect((await listed())?.options.map(({ id }) => id)).toContain(modelId);
      expect(loadCatalog).toHaveBeenCalledTimes(2);
      await listed();
      expect(loadCatalog).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("does not parse the saved catalog for an unchanged opencode.json, and still sees a newer stamp", async () => {
    seedBots();
    const instanceId = "opencode-live-no-parse";
    const checkedAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    writeStartupModelCache(instanceId, CACHED, { checkedAt });
    const loadCatalog = vi.fn(async () => CACHED);
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [] });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-no-parse-"));
    const registry = new ProviderRegistry([driver]);
    const reads = vi.spyOn(startupModelCatalog, "readStartupModelCacheEntry");
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, JSON.stringify({ provider: {} }));
      const older = checkedAt / 1000 - 5;
      utimesSync(configPath, older, older);
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      instance.snapshot = async () => ({ state: "available", version: "0", authenticated: true });
      reads.mockClear();
      const listed = () => registry.describe({ reuse: { ms: 60_000, changed() {} } });
      await listed();
      await listed();
      expect(loadCatalog).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      const savedLater = checkedAt + 50_000;
      writeStartupModelCache(instanceId, CACHED, { checkedAt: savedLater });
      const between = (checkedAt + 20_000) / 1000;
      utimesSync(configPath, between, between);
      await listed();
      expect(loadCatalog).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("remembers a missing startup catalog while empty OpenCode discovery backs off", async () => {
    const instanceId = "opencode-live-no-cache";
    let clock = Date.now();
    const loadCatalog = vi.fn(async () => ({ default: "", options: [] }));
    const driver = createOpenCodeDriver(loadCatalog, { everyMs: Infinity, liveLists: [], now: () => clock });
    const configHome = mkdtempSync(join(tmpdir(), "omb-opencode-no-cache-"));
    const registry = new ProviderRegistry([driver]);
    const reads = vi.spyOn(startupModelCatalog, "readStartupModelCacheEntry");
    try {
      const configDir = join(configHome, "opencode");
      mkdirSync(configDir);
      const configPath = join(configDir, "opencode.json");
      writeFileSync(configPath, "{}");
      await registry.load({ [instanceId]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: configHome } } });
      const instance = registry.get(instanceId)!;
      const list = instance.prepareModelList!;
      await list();
      const discoveries = loadCatalog.mock.calls.length;
      expect(discoveries).toBeGreaterThan(0);
      reads.mockClear();
      await list();
      await list();
      expect(reads).not.toHaveBeenCalled();
      expect(loadCatalog).toHaveBeenCalledTimes(discoveries);

      startupModelCatalog.forgetStartupModelCache(instanceId);
      await list();
      await list();
      expect(reads).toHaveBeenCalledExactlyOnceWith(instanceId);

      writeStartupModelCache(instanceId, CACHED, { checkedAt: statSync(configPath).mtimeMs + 1 });
      clock += 61_000;
      await list();
      expect(loadCatalog).toHaveBeenCalledTimes(discoveries);
    } finally {
      await registry.disposeAll();
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it("keeps failed discovery marked through the OpenCode driver and its local-model merge", async () => {
    const failed: ModelCatalog = { ...CACHED };
    modelReadFailed(failed);
    unconfirmedModelCatalog(failed);
    const driver = createOpenCodeDriver(async () => failed, { everyMs: Infinity, liveLists: [] });
    const home = mkdtempSync(join(tmpdir(), "omb-opencode-marks-"));
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 503 }));
    const registry = new ProviderRegistry([driver]);
    const id = "opencode-mark-copy";
    try {
      await registry.load({ [id]: { driver: "opencodeGo", environment: { XDG_CONFIG_HOME: home, OPENMAUSBOT_PROBE_LOCAL_INJECT: "1" } } });
      const instance = registry.get(id)!;
      await instance.refreshModels?.();
      expect(fetch).toHaveBeenCalled();
      expect(instance.models).not.toBe(failed);
      expect(modelReadHasFailed(instance.models)).toBe(true);
    } finally {
      fetch.mockRestore();
      await registry.get(id)?.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("still waits for discovery on the first run, when nothing is cached", async () => {
    const gate = deferredCatalog();
    const { driver } = slowDriver(gate.promise);
    const registry = new ProviderRegistry([driver]);
    const loading = registry.load({ slow: { driver: "slow-catalog" } });
    expect(await settledSoon(loading)).toBe(false);
    gate.release(FRESH);
    await loading;
    expect(registry.get("slow")!.models).toEqual(FRESH);
    expect(registry.get("slow")!.startupModelRefresh).toBeUndefined();
  });

  it("a turn waits for the in-flight refresh instead of the saved catalog", async () => {
    seedBots();
    writeStartupModelCache("slow", CACHED, STALE);
    const gate = deferredCatalog();
    const { driver, seenByTurn } = slowDriver(gate.promise);
    const registry = new ProviderRegistry([driver]);
    await registry.load({ slow: { driver: "slow-catalog" } });
    const instance = registry.get("slow")!;
    let finished = false;
    const turn = instance.adapter.sendTurn({ threadId: "thread-1", text: "hello" } satisfies SendTurnInput)
      .then(() => { finished = true; });
    expect(await settledSoon(turn)).toBe(false);
    expect(seenByTurn()).toBeNull();
    gate.release(FRESH);
    await turn;
    expect(finished).toBe(true);
    expect(seenByTurn()).toEqual(FRESH);
  });

  it("keeps the newer ACP read's timestamp when a superseded read finishes last", async () => {
    const instanceId = "acp-superseded-read";
    const gate = deferredCatalog();
    const firstContext = { superseded: false, cache: {} };
    let context = firstContext;
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const resolve = vi.fn(async () => FRESH).mockImplementationOnce(() => gate.promise);
    const catalog = acpModelCatalog({
      instanceId, fixed: CACHED, startFromSaved: false, resolve, prepare: () => ({ env: {}, context }),
    });
    const first = catalog.refresh();
    try {
      await Promise.resolve();
      expect(resolve).toHaveBeenCalledTimes(1);
      firstContext.superseded = true;
      context = { superseded: false, cache: {} };
      clock.mockReturnValue(2_000);
      await catalog.refresh();
      expect(modelReadBeganAt(instanceId)).toBe(2_000);
      gate.release(CACHED);
      await first;
      expect(modelReadBeganAt(instanceId)).toBe(2_000);
    } finally {
      gate.release(CACHED);
      await first;
    }
  });

  it("a saved catalog stands in without counting as confirmed, and Refresh drops ids the engine no longer returns", async () => {
    writeStartupModelCache("saved-gone", {
      default: "gone-model",
      options: [{ id: "gone-model", label: "Gone" }, { id: "kept-model", label: "Kept" }],
    });
    let reads = 0;
    const freshSeen: boolean[] = [];
    const driver = createAcpDriver({
      ...acpSupport((_env, _config, _id, fresh) => {
        reads += 1;
        freshSeen.push(fresh === true);
        return { default: "kept-model", options: [{ id: "kept-model", label: "Kept" }] };
      }),
      // Not probed at startup, so a recent file is the only list until Refresh.
      resolveModelsOnCreate: false,
    });
    const instance = await driver.create({
      instanceId: "saved-gone",
      displayName: "Saved gone",
      environment: {},
      enabled: true,
      config: driver.defaultConfig(),
    });
    try {
      expect(instance.models.options.map((option) => option.id)).toEqual(["gone-model", "kept-model"]);
      expect(instance.modelsUnconfirmed).toBe(true);
      expect(reads).toBe(0);
      await instance.refreshModels?.();
      expect(reads).toBe(1);
      expect(freshSeen).toEqual([true]);
      expect(instance.models).toEqual({ default: "kept-model", options: [{ id: "kept-model", label: "Kept" }] });
      expect(instance.modelsUnconfirmed).toBe(false);
      expect(readStartupModelCache("saved-gone")?.options.map((option) => option.id)).toEqual(["kept-model"]);
    } finally {
      await instance.dispose();
    }
  });

  it("an ACP engine serves a saved catalog and lets the turn wait for the refresh", async () => {
    seedBots();
    writeStartupModelCache("acp-engine", CACHED, STALE);
    const gate = deferredCatalog();
    const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => {
      throw new Error("spawned");
    });
    const driver = createAcpDriver(acpSupport(() => gate.promise));
    const creating = driver.create({
      instanceId: "acp-engine",
      displayName: "ACP engine",
      environment: {},
      enabled: true,
      config: driver.defaultConfig(),
    });
    expect(await settledSoon(creating)).toBe(true);
    const instance = await creating;
    expect(instance.models).toEqual(CACHED);
    const turn = instance.adapter.sendTurn({ threadId: "thread-1", text: "hello", cwd: DATA_DIR });
    expect(await settledSoon(turn)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    gate.release(FRESH);
    await expect(turn).rejects.toThrow("spawned");
    expect(instance.models).toEqual(FRESH);
    expect(spawn).toHaveBeenCalled();
    await instance.dispose();
  });

  it("an ACP engine that opts in runs a turn the saved catalog serves without waiting for the refresh", async () => {
    seedBots();
    writeStartupModelCache("acp-engine", CACHED, STALE);
    const gate = deferredCatalog();
    const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => {
      throw new Error("spawned");
    });
    const driver = createAcpDriver({ ...acpSupport(() => gate.promise), modelListStandsIn: true });
    const instance = await driver.create({ instanceId: "acp-engine", displayName: "ACP engine", environment: {}, enabled: true, config: driver.defaultConfig() });
    for (const model of ["cached-model", undefined]) {
      await expect(instance.adapter.sendTurn({ threadId: `thread-${model ?? "default"}`, text: "hello", model, cwd: DATA_DIR })).rejects.toThrow("spawned");
    }
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(instance.models).toEqual(CACHED);
    // A model the saved catalog lacks still waits for the read.
    const unknown = instance.adapter.sendTurn({ threadId: "thread-unknown", text: "hello", model: "fresh-model", cwd: DATA_DIR });
    expect(await settledSoon(unknown)).toBe(false);
    gate.release(FRESH);
    await expect(unknown).rejects.toThrow("spawned");
    expect(instance.models).toEqual(FRESH);
    await instance.dispose();
  });
});

describe("refreshing saved lists at start on a small box", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const tick = () => vi.advanceTimersByTimeAsync(5);
  const refreshes = (count: number, small: boolean, wait = 30_000) => {
    const started: number[] = [], finish: Array<() => void> = [];
    const turns = Array.from({ length: count }, (_, index) => startupRefreshTurn(() => new Promise<void>((resolve) => {
      started.push(index);
      finish[index] = resolve;
    }), small, wait));
    return { started, finish, turns };
  };

  it("waits for the start-up status read and runs the refreshes one at a time", async () => {
    const firstRead = holdUntilFirstEngineRead(), startupRead = holdUntilStartupRead();
    const { started, finish, turns } = refreshes(2, true);
    firstRead();
    await tick();
    expect(started).toEqual([]);
    startupRead();
    await tick();
    expect(started).toEqual([0]);
    finish[0]!();
    await tick();
    expect(started).toEqual([0, 1]);
    finish[1]!();
    await Promise.all(turns);
  });

  it("waits for the start-up read no longer than its bound", async () => {
    const firstRead = holdUntilFirstEngineRead();
    holdUntilStartupRead();
    const { started, finish, turns } = refreshes(1, true, 20);
    firstRead();
    await tick();
    expect(started).toEqual([]);
    await vi.advanceTimersByTimeAsync(15);
    expect(started).toEqual([0]);
    finish[0]!();
    await Promise.all(turns);
  });

  it("waits on a refresh queued before it no longer than its bound", async () => {
    holdUntilFirstEngineRead()();
    holdUntilStartupRead()();
    const { started, finish, turns } = refreshes(2, true, 20);
    await tick();
    expect(started).toEqual([0]);
    await vi.advanceTimersByTimeAsync(15);
    expect(started).toEqual([0, 1]);
    for (const done of finish) done();
    await Promise.all(turns);
  });

  it("on a slow start, still starts the refreshes one at a time once its bound is past, not all together", async () => {
    const firstRead = holdUntilFirstEngineRead();
    holdUntilStartupRead();
    const { started, finish, turns } = refreshes(3, true, 30);
    firstRead();
    await vi.advanceTimersByTimeAsync(30);
    expect(started).toEqual([0]);
    finish[0]!();
    await tick();
    expect(started).toEqual([0, 1]);
    finish[1]!();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    finish[2]!();
    await Promise.all(turns);
  });

  it("starts the refresh a turn waits on at once, ahead of other engines' queued refreshes, and keeps the rest one at a time", async () => {
    const firstRead = holdUntilFirstEngineRead(), startupRead = holdUntilStartupRead();
    const { started, finish, turns } = refreshes(3, true, 30_000);
    firstRead();
    await tick();
    expect(started).toEqual([]);
    turns[2]!.now();
    await tick();
    expect(started).toEqual([2]);
    finish[2]!();
    await turns[2];
    expect(started).toEqual([2]);
    startupRead();
    await tick();
    expect(started).toEqual([2, 0]);
    finish[0]!();
    await tick();
    expect(started).toEqual([2, 0, 1]);
    finish[1]!();
    await Promise.all(turns);
  });

  it("runs refreshes several turns ask for at once one at a time, beside the queue", async () => {
    const firstRead = holdUntilFirstEngineRead(), startupRead = holdUntilStartupRead();
    const { started, finish, turns } = refreshes(3, true, 30_000);
    firstRead();
    await tick();
    turns[1]!.now();
    turns[2]!.now();
    await tick();
    expect(started).toEqual([1]);
    finish[1]!();
    await tick();
    expect(started).toEqual([1, 2]);
    finish[2]!();
    startupRead();
    await tick();
    expect(started).toEqual([1, 2, 0]);
    finish[0]!();
    await Promise.all(turns);
  });

  it("lets a turn's await jump the queue through the pending list it was given", async () => {
    seedBots();
    writeStartupModelCache("jumper", CACHED, STALE);
    const firstRead = holdUntilFirstEngineRead(), startupRead = holdUntilStartupRead();
    let refreshed = false;
    const opened = await openStartupModelCatalog({ instanceId: "jumper", use: () => {}, current: () => CACHED, refresh: async () => { refreshed = true; }, small: true });
    firstRead();
    await tick();
    expect(refreshed).toBe(false);
    await startupRefreshNow(opened!.pending);
    expect(refreshed).toBe(true);
    startupRead();
  });

  it("starts every refresh once the first engine is read above the small line, as before", async () => {
    const firstRead = holdUntilFirstEngineRead(), startupRead = holdUntilStartupRead();
    const { started, finish, turns } = refreshes(2, false);
    await tick();
    expect(started).toEqual([]);
    firstRead();
    await tick();
    expect(started).toEqual([0, 1]);
    for (const done of finish) done();
    startupRead();
    await Promise.all(turns);
  });
});
