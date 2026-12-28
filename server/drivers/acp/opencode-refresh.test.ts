import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { typedOpenCodeModel, typedOpenCodeModelId } from "../../../shared/opencode-model-id.ts";
import { DATA_DIR } from "../../config.ts";
import { registerPathDir, unregisterPathDir } from "../../env-path.ts";
import { readStartupModelCache } from "../../startup-model-catalog.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import type { ModelCatalog, ProviderInstance } from "../../contracts.ts";
import {
  canRunOpenCode,
  createOpenCodeDriver,
  discoverOpenCodeModels,
  openCodeLimitFacts,
  openCodeSpawnFingerprint,
  resetOpenCodeModelCache,
  type OpenCodeCatalogLoader,
  type OpenCodeRefreshSchedule,
} from "./opencode-go.ts";
import { declareLiveOpenCodeModels, refreshLiveModelLists, resetLiveModelLists } from "./opencode-model-refresh.ts";
import { declareTypedOpenCodeModel } from "./opencode-typed-model.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const STALE = "opencode/big-pickle\nvenice/deepseek-v4-flash";
const FRESH = `${STALE}\nvenice/deepseek-v4-1-flash-uncensored`;

const scratches: string[] = [];
const live: Array<{ instance: ProviderInstance; recorder: EventRecorder }> = [];
afterEach(async () => {
  for (const entry of live.splice(0)) {
    entry.recorder.stop();
    await entry.instance.dispose();
  }
  for (const scratch of scratches.splice(0)) await removeTempDir(scratch);
  resetOpenCodeModelCache();
});

function home(cached: string, offered: string) {
  const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-refresh-"));
  scratches.push(scratch);
  const cache = join(scratch, "models-cache");
  const upstream = join(scratch, "models-upstream");
  writeFileSync(cache, cached);
  writeFileSync(upstream, offered);
  return {
    scratch, upstream,
    env: {
      ...process.env, HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "fixture-key",
      FAKE_ACP_MODELS_FILE: cache, FAKE_ACP_MODELS_REFRESH_FROM: upstream,
    } as Record<string, string | undefined>,
  };
}

const ids = (catalog: ModelCatalog) => catalog.options.map((option) => option.id);

function provider(model: string) {
  const { env, scratch } = home(model, model);
  const failure = join(scratch, "failure.json");
  const rpc = join(scratch, "rpc.jsonl");
  delete env.FAKE_ACP_MODELS_REFRESH_FROM;
  Object.assign(env, {
    USERPROFILE: scratch, LOCALAPPDATA: scratch, OPENCODE_API_KEY: "", OPENCODE_AUTH_CONTENT: "", OPENCODE_CONFIG_CONTENT: "",
    FAKE_ACP_MODELS_LIST: "v2",
    FAKE_ACP_RPC_APPEND_FILE: rpc, FAKE_ACP_RPC_FAILURE_FILE: failure, FAKE_ACP_RPC_FAILURE_METHOD: "initialize",
  });
  const calls = () => existsSync(rpc) ? readFileSync(rpc, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; pid: number }) : [];
  return {
    env, calls,
    fail: () => writeFileSync(failure, JSON.stringify({ code: -32603, message: "fixture unavailable" })),
    recover: () => rmSync(failure),
  };
}

const probe: OpenCodeCatalogLoader = (env, cli, options) => discoverOpenCodeModels(env, cli, { ...options, settleMs: 0 });
const offline = { now: () => 0, liveLists: [] };

async function start(
  name: string,
  environment: Record<string, string | undefined>,
  loader: OpenCodeCatalogLoader = discoverOpenCodeModels,
  schedule: OpenCodeRefreshSchedule = {},
) {
  const input = {
    instanceId: name, displayName: "OpenCode", enabled: true,
    config: { cli: FAKE_CLI, fullAuto: false, workspace: environment.HOME },
    environment: Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  };
  const instance = await createOpenCodeDriver(loader, schedule).create(input);
  const recorder = recordEvents(instance.adapter);
  live.push({ instance, recorder });
  await instance.startupModelRefresh;
  const run = async (threadId: string, model: string) => {
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "hello", model });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId, 20_000);
    return { done, events: recorder.events.filter((event) => event.turnId === turnId) };
  };
  return { instance, run, environment: input.environment };
}

describe("OpenCode Refresh", () => {
  it("keeps the confirmed catalog when the Claude SDK initializes before a status read", async () => {
    const { env } = provider("fixture/context");
    delete env.CLAUDE_AGENT_SDK_VERSION;
    delete env.NoDefaultCurrentDirectoryInExePath;
    const { instance } = await start("catalog-sdk", env, probe, offline);
    expect(ids(instance.models)).toEqual(["fixture/context"]);
    try {
      vi.stubEnv("CLAUDE_AGENT_SDK_VERSION", "0.3.321");
      vi.stubEnv("NoDefaultCurrentDirectoryInExePath", "1");
      await instance.snapshot();
      expect(ids(instance.models)).toEqual(["fixture/context"]);
      expect(readStartupModelCache(instance.instanceId)).toEqual(instance.models);
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps the models when another engine's install changes PATH", async () => {
    const { env } = provider("fixture/path");
    delete env.PATH;
    const { instance } = await start("catalog-path", env, probe, offline);
    const folder = mkdtempSync(join(tmpdir(), "omb-other-engine-"));
    scratches.push(folder);
    registerPathDir(folder);
    try {
      expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
      expect(ids(instance.models)).toEqual(["fixture/path"]);
      expect(readStartupModelCache(instance.instanceId)).toEqual(instance.models);
    } finally { unregisterPathDir(folder); }
  });

  it("tries an empty list again at the next check, hours before a listed one is due", async () => {
    const f = provider("fixture/late");
    f.fail();
    const { instance } = await start("catalog-empty", f.env, probe, { ...offline, checkMs: 50 });
    expect(instance.models.options).toEqual([]);
    f.recover();
    await expect.poll(() => ids(instance.models), { timeout: 10_000 }).toEqual(["fixture/late"]);
  });

  it("keeps B's models and saved default when B fails after A refreshed the same CLI", async () => {
    const a = provider("provider-a/model-a");
    const b = provider("provider-b/model-b");
    b.env.FAKE_ACP_VARIANTS = JSON.stringify({
      "provider-b/model-b": { currentValue: "default", options: [{ value: "high", name: "High" }, { value: "default", name: "Default" }] },
    });
    const { instance: first } = await start("catalog-a", a.env, probe, offline);
    const { instance: second } = await start("catalog-b", b.env, probe, offline);
    await second.refreshModels!();
    const expected = {
      default: "provider-b/model-b",
      options: [{
        id: "provider-b/model-b", label: "Provider B · model-b",
        variants: [{ id: "high", label: "High" }, { id: "default", label: "Default" }],
      }],
    };
    expect(second.models).toEqual(expected);
    await first.refreshModels!();
    b.fail();
    await second.refreshModels!();
    expect(b.calls().filter((call) => call.method === "initialize.error")).toHaveLength(2);
    expect(second.models).toEqual(expected);
    expect(readStartupModelCache(second.instanceId)).toEqual(expected);
    expect(ids(first.models)).toEqual(["provider-a/model-a"]);
  });

  it("keeps a new instance cold even when its CLI and environment match a working instance", async () => {
    const f = provider("provider/first");
    const { instance: first } = await start("catalog-owner", f.env, probe, offline);
    expect(ids(first.models)).toEqual(["provider/first"]);
    f.fail();
    const { instance: cold } = await start("catalog-cold", f.env, probe, offline);
    expect(cold.models).toEqual({ default: "", options: [] });
    expect(await cold.snapshot()).toMatchObject({ state: "available", authenticated: false });
    expect(await first.snapshot()).toMatchObject({ state: "available", authenticated: true });
    expect(readStartupModelCache(cold.instanceId)).toBeNull();
  });

  it("does not restore the previous provider after a key change on the same instance", async () => {
    const f = provider("provider/old");
    const environment = { ...f.env, NANO_GPT_API_KEY: "fixture-old" };
    const { instance } = await start("catalog-keys", environment, probe, offline);
    expect(ids(instance.models)).toEqual(["provider/old"]);
    await instance.dispose();
    f.fail();
    const { instance: changed } = await start(instance.instanceId, { ...environment, NANO_GPT_API_KEY: "fixture-new" }, probe, offline);
    expect(changed.models).toEqual({ default: "", options: [] });
    expect(await changed.snapshot()).toMatchObject({ authenticated: false });
    expect(readStartupModelCache(instance.instanceId)).toBeNull();
  });

  it("drops the previous listing when a live instance changes config and accepts the next successful read", async () => {
    const f = provider("provider/old");
    const { instance, environment } = await start("catalog-live-config", f.env, probe, offline);
    expect(ids(instance.models)).toEqual(["provider/old"]);
    f.fail();
    environment.OPENCODE_CONFIG_CONTENT = '{"model":"provider/new"}';
    await instance.refreshModels!();
    expect(instance.models).toEqual({ default: "", options: [] });
    expect(readStartupModelCache(instance.instanceId)).toBeNull();
    f.recover();
    writeFileSync(environment.FAKE_ACP_MODELS_FILE, "provider/new");
    environment.OPENCODE_CONFIG_CONTENT = '{"model":"provider/new","provider":{}}';
    await instance.refreshModels!();
    expect(ids(instance.models)).toEqual(["provider/new"]);
  });

  it("does not borrow a catalog or readiness when only a custom provider key differs", async () => {
    const f = provider("provider/owned");
    const env = { ...f.env, CUSTOM_API_KEY: "fixture-a" };
    const own = await probe(env, FAKE_CLI);
    expect(own.default).toBe("provider/owned");
    f.fail();
    env.CUSTOM_API_KEY = "fixture-b";
    expect(await canRunOpenCode(env, FAKE_CLI)).toBe(false);
    expect(await probe(env, FAKE_CLI)).toEqual({ default: "", options: [] });
    expect(await probe({ ...env, CUSTOM_API_KEY: "fixture-a" }, FAKE_CLI)).toEqual(own);
  });

  it.each([0, 1])("keeps concurrent catalogs separate when instance %i finishes first", async (first) => {
    const providers = [provider("provider/a"), provider("provider/b")];
    const gates = providers.map(({ env }) => join(env.HOME!, "release"));
    providers.forEach(({ env }, i) => { env.FAKE_ACP_RPC_FAILURE_GATE = gates[i]; });
    const previous = await Promise.all(providers.map(({ env }) => probe(env, FAKE_CLI)));
    expect(previous.map(ids)).toEqual([["provider/a"], ["provider/b"]]);
    const counts = providers.map((f) => f.calls().length);
    const pending = providers.map((f) => {
      f.fail();
      return probe(f.env, FAKE_CLI, { refresh: true });
    });
    try {
      await expect.poll(() => providers.map((f, i) => f.calls()[counts[i]]?.method), { timeout: 10_000 }).toEqual(["initialize", "initialize"]);
      writeFileSync(gates[first], "release");
      await pending[first];
    } finally {
      for (const gate of gates) writeFileSync(gate, "release");
      await Promise.all(pending);
    }
    expect(await Promise.all(pending)).toEqual(previous);
  });

  it("holds only this account's models of a limited provider", async () => {
    const a = provider("provider/one\nprovider/two\nother/three");
    const b = provider("provider/four\nopencode-go/another");
    const own = await probe(a.env, FAKE_CLI);
    await probe(b.env, FAKE_CLI);
    expect(openCodeLimitFacts("Monthly usage limit reached", "provider/one", own))
      .toEqual({ limit: "model", limitModels: ["provider/one", "provider/two"] });
    expect(openCodeLimitFacts("GoUsageLimitError", "other/three", own)).toEqual({ limit: "engine" });
  });

  it("compares each refresh with its own IDs even when they now match the other catalog", async () => {
    const a = provider("provider/a");
    const b = provider("provider/b");
    await probe(a.env, FAKE_CLI);
    await probe(b.env, FAKE_CLI);
    const beforeA = openCodeSpawnFingerprint(a.env, FAKE_CLI);
    const beforeB = openCodeSpawnFingerprint(b.env, FAKE_CLI);
    writeFileSync(a.env.FAKE_ACP_MODELS_FILE!, "provider/b");
    expect(ids(await probe(a.env, FAKE_CLI, { refresh: true }))).toEqual(["provider/b"]);
    expect(openCodeSpawnFingerprint(a.env, FAKE_CLI)).not.toBe(beforeA);
    expect(openCodeSpawnFingerprint(b.env, FAKE_CLI)).toBe(beforeB);
    const changed = openCodeSpawnFingerprint(a.env, FAKE_CLI);
    a.fail();
    await probe(a.env, FAKE_CLI, { refresh: true });
    expect(openCodeSpawnFingerprint(a.env, FAKE_CLI)).toBe(changed);
  });

  it("reuses a running process across another instance's refresh and replaces it after its own", async () => {
    const a = provider("provider/a");
    const b = provider("provider/b");
    const first = await start("catalog-process-a", a.env, probe, offline);
    const second = await start("catalog-process-b", b.env, probe, offline);
    const prompt = async () => {
      expect((await first.run("catalog-thread", "provider/a")).done).toMatchObject({ ok: true });
      return a.calls().filter((call) => call.method === "session/prompt").at(-1)!.pid;
    };
    const original = await prompt();
    writeFileSync(b.env.FAKE_ACP_MODELS_FILE!, "provider/b\nprovider/extra");
    await second.instance.refreshModels!();
    expect(await prompt()).toBe(original);
    writeFileSync(a.env.FAKE_ACP_MODELS_FILE!, "provider/a\nprovider/new");
    await first.instance.refreshModels!();
    expect(await prompt()).not.toBe(original);
  });

  it("re-reads the provider's models past OpenCode's own models cache", async () => {
    const { env } = home(STALE, FRESH);
    expect(ids(await discoverOpenCodeModels(env, FAKE_CLI))).not.toContain("venice/deepseek-v4-1-flash-uncensored");
    expect(ids(await discoverOpenCodeModels(env, FAKE_CLI, { refresh: true }))).toContain("venice/deepseek-v4-1-flash-uncensored");
  });

  it("is what the picker's refresh runs; a start within hours of the last one reads OpenCode's cache", async () => {
    const asked: Array<boolean | undefined> = [];
    const { env } = home(STALE, STALE);
    const { instance } = await start("opencode-refresh-asks", env, async (_environment, _cli, options) => {
      asked.push(options?.refresh);
      return { default: "opencode/big-pickle", options: [{ id: "opencode/big-pickle", label: "Zen · Big Pickle" }] };
    }, { now: () => 0 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asked.every((refresh) => refresh === false)).toBe(true);
    await instance.refreshModels?.();
    expect(asked.at(-1)).toBe(true);
  });

  it("reads the models past every cache on its own at start and once they are hours old", async () => {
    let clock = 10_000;
    const asked: Array<boolean | undefined> = [];
    const { env } = home(STALE, STALE);
    await start("opencode-refresh-schedule", env, async (_environment, _cli, options) => {
      asked.push(options?.refresh);
      return { default: "opencode/big-pickle", options: [{ id: "opencode/big-pickle", label: "Zen · Big Pickle" }] };
    }, { now: () => clock, everyMs: 1_000, checkMs: 20 });
    const refreshes = () => asked.filter(Boolean).length;
    await expect.poll(refreshes).toBe(1);
    clock += 500;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(refreshes()).toBe(1);
    clock += 1_000;
    await expect.poll(refreshes).toBe(2);
  });

  it("tries again at the next check when the read past every cache failed or found no model", async () => {
    const asked: Array<boolean | undefined> = [];
    const { env } = home(STALE, STALE);
    await start("opencode-refresh-retry", env, async (_environment, _cli, options) => {
      asked.push(options?.refresh);
      const refreshes = asked.filter(Boolean).length;
      if (refreshes === 1) throw new Error("no network");
      if (refreshes === 2) return { default: "", options: [] };
      return { default: "opencode/big-pickle", options: [{ id: "opencode/big-pickle", label: "Zen · Big Pickle" }] };
    }, { now: () => 10_000, everyMs: 1_000, checkMs: 20 });
    const refreshes = () => asked.filter(Boolean).length;
    await expect.poll(refreshes).toBe(3);
  });

  it("leaves OpenCode 1's catalog lock free, so a refresh right after a read gets past it", async () => {
    const { env, scratch } = home(STALE, FRESH);
    env.FAKE_ACP_MODELS_LOCK = join(scratch, "models.lock");
    expect(ids(await discoverOpenCodeModels(env, FAKE_CLI))).not.toContain("venice/deepseek-v4-1-flash-uncensored");
    expect(ids(await discoverOpenCodeModels(env, FAKE_CLI, { refresh: true, settleMs: 0 }))).toContain("venice/deepseek-v4-1-flash-uncensored");
  });

  it("discovers newly refreshed OpenCode 2 models and their efforts on the first refresh", async () => {
    const { env } = home(STALE, FRESH);
    const added = "venice/deepseek-v4-1-flash-uncensored";
    env.FAKE_ACP_MODELS_LIST = "v2";
    env.FAKE_ACP_VARIANTS = JSON.stringify({
      [added]: { currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    });
    expect(ids(await discoverOpenCodeModels(env, FAKE_CLI))).not.toContain(added);
    const rpc = join(env.HOME!, "rpc.jsonl");
    env.FAKE_ACP_RPC_APPEND_FILE = rpc;
    env.FAKE_ACP_SESSION_DELETE = "1";
    const refreshed = await discoverOpenCodeModels(env, FAKE_CLI, { refresh: true, settleMs: 1_500 });
    const model = refreshed.options.find(({ id }) => id === added);
    expect(model).toBeDefined();
    expect(model?.variants).toEqual([{ id: "low", label: "Low" }, { id: "high", label: "High" }]);
    const calls = readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; sessionId?: string });
    expect(calls.filter((call) => call.method === "session/delete").map((call) => call.sessionId).sort())
      .toEqual(["fake-acp-session", "fake-acp-session-2"]);
  });

  it("starts a fresh OpenCode for the next turn only when the refresh changed the models", async () => {
    const { env, upstream } = home(STALE, STALE);
    await discoverOpenCodeModels(env, FAKE_CLI);
    const before = openCodeSpawnFingerprint(env, FAKE_CLI);
    await discoverOpenCodeModels(env, FAKE_CLI, { refresh: true });
    expect(openCodeSpawnFingerprint(env, FAKE_CLI)).toBe(before);
    writeFileSync(upstream, FRESH);
    await discoverOpenCodeModels(env, FAKE_CLI, { refresh: true });
    expect(openCodeSpawnFingerprint(env, FAKE_CLI)).not.toBe(before);
  });

  it("runs a newly offered model on the turn right after the refresh", async () => {
    const { env, upstream } = home(STALE, STALE);
    const { instance, run } = await start("opencode-refresh-turn", env, discoverOpenCodeModels, { now: () => 0 });
    expect((await run("t-before", "opencode/big-pickle")).done).toMatchObject({ ok: true });
    writeFileSync(upstream, FRESH);
    await instance.refreshModels?.();
    expect(ids(instance.models)).toContain("venice/deepseek-v4-1-flash-uncensored");
    const after = await run("t-after", "venice/deepseek-v4-1-flash-uncensored");
    expect(after.done).toMatchObject({ ok: true });
    expect(after.events.find((event) => event.type === "session.started")).toMatchObject({ model: "venice/deepseek-v4-1-flash-uncensored" });
  });
});

describe("OpenCode provider's own model list", () => {
  const listing = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
  const liveEnv = (key: string) => ({ ...home("opencode/big-pickle", "opencode/big-pickle").env, VENICE_API_KEY: key });
  const declared = (key: string) => {
    const env: Record<string, string> = { VENICE_API_KEY: key };
    declareLiveOpenCodeModels(env);
    return Object.keys(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}").provider?.venice?.models ?? {});
  };
  function pendingListing(id: string) {
    let enter!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { enter = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetch = async () => { enter(); await gate; return Response.json({ data: [{ id }] }); };
    return { started, release, fetch };
  }

  it.each(["B", "A"])("keeps live provider lists isolated when %s completes first", async (first) => {
    const a = pendingListing("a-model"), b = pendingListing("b-model");
    const left = start("live-a", liveEnv("key-a"), probe, { now: () => 0, fetch: a.fetch });
    await a.started;
    const right = start("live-b", liveEnv("key-b"), probe, { now: () => 0, fetch: b.fetch });
    await b.started;
    try {
      if (first === "B") { b.release(); await right; }
      else { a.release(); await left; }
    } finally { a.release(); b.release(); await Promise.all([left, right]); }
    expect(ids((await left).instance.models)).toEqual(["opencode/big-pickle", "venice/a-model"]);
    expect(ids((await right).instance.models)).toEqual(["opencode/big-pickle", "venice/b-model"]);
    expect(declared("key-a")).toEqual(["a-model"]);
    expect(declared("key-b")).toEqual(["b-model"]);
    resetLiveModelLists();
    expect(declared("key-a")).toEqual(["a-model"]);
    expect(declared("key-b")).toEqual(["b-model"]);
  });

  it.each(["rotation", "replacement", "reset", "sibling refresh"])("discards a late provider response after %s", async (action) => {
    const id = `pending-live-${action.replace(" ", "-")}`;
    const key = `${id}-old`;
    const next = action === "rotation" ? `${id}-new` : key;
    const currentId = action === "sibling refresh" ? "live-sibling" : id;
    const request = pendingListing("late");
    const env = liveEnv(key);
    const old = start(id, env, probe, { now: () => 0, fetch: request.fetch });
    await request.started;
    try {
      if (action === "reset") resetOpenCodeModelCache();
      const current = await start(currentId, { ...env, VENICE_API_KEY: next }, probe, { now: () => 0, fetch: listing({ data: [{ id: "current" }] }) });
      request.release();
      await old;
      expect(declared(next)).toEqual(["current"]);
      resetLiveModelLists();
      expect(declared(next)).toEqual(["current"]);
      if (key !== next) expect(declared(key)).toEqual([]);
      expect((await current.run("live-turn", "venice/current")).done).toMatchObject({ ok: true });
    } finally { request.release(); await old; }
  });

  it("keeps only recent credential listings and ignores unowned provider-only data", async () => {
    const file = join(DATA_DIR, "providers", "opencode", "live-models.json");
    await refreshLiveModelLists({ VENICE_API_KEY: "initial" }, { fetch: listing({ data: [{ id: "initial" }] }) });
    writeFileSync(file, JSON.stringify({ providers: { venice: { checkedAt: 0, models: ["unowned"] } } }));
    resetLiveModelLists();
    expect(declared("fixture-0")).toEqual([]);
    for (let i = 0; i < 33; i++) {
      await refreshLiveModelLists({ VENICE_API_KEY: `fixture-${i}` }, { fetch: listing({ data: [{ id: `model-${i}` }] }) });
    }
    expect(declared("fixture-0")).toEqual([]);
    resetLiveModelLists();
    expect(declared("fixture-0")).toEqual([]);
    expect(declared("fixture-32")).toEqual(["model-32"]);
  });

  it("shares a saved list only with the same credential when the provider fails", async () => {
    const key = "fixture-live-credential";
    await refreshLiveModelLists({ VENICE_API_KEY: key }, { fetch: listing({ data: [{ id: "mine" }] }) });
    const file = join(DATA_DIR, "providers", "opencode", "live-models.json");
    expect(readFileSync(file, "utf8")).not.toContain(key);
    resetLiveModelLists();
    const down = { now: () => 0, fetch: listing({}, 503) };
    const same = await start("live-same", liveEnv(` ${key} `), probe, down);
    const other = await start("live-other", liveEnv("fixture-new-credential"), probe, down);
    expect(ids(same.instance.models)).toEqual(["opencode/big-pickle", "venice/mine"]);
    expect(ids(other.instance.models)).toEqual(["opencode/big-pickle"]);
  });

  it("replaces old live declarations on refresh while keeping the person's models", async () => {
    const env = { ...liveEnv("fixture-changing"), OPENCODE_CONFIG_CONTENT: '{"provider":{"venice":{"models":{"mine":{}}}}}' };
    let id = "before";
    const { instance } = await start("changing", env, probe, { now: () => 0, fetch: async () => Response.json({ data: [{ id }] }) });
    expect(ids(instance.models)).toContain("venice/before");
    id = "after";
    await instance.refreshModels!();
    expect(ids(instance.models).sort()).toEqual(["opencode/big-pickle", "venice/after", "venice/mine"]);
  });

  const venice = {
    data: [
      { id: "deepseek-v9-flash", model_spec: { capabilities: { supportsE2EE: false } } },
      { id: "e2ee-deepseek-v9-flash", model_spec: { capabilities: { supportsE2EE: true } } },
      { id: "bad id" },
    ],
  };

  it("offers a model the provider lists before OpenCode's catalog has it, runs it, and keeps it when the list fails", async () => {
    const { env } = home(STALE, STALE);
    env.VENICE_API_KEY = "venice-fixture-key";
    const asked: Array<{ url: string; authorization: string | null }> = [];
    let answer = listing(venice);
    const { instance, run } = await start("opencode-live", env, discoverOpenCodeModels, {
      now: () => 0,
      fetch: (async (url: string, init?: RequestInit) => {
        asked.push({ url, authorization: new Headers(init?.headers).get("authorization") });
        return answer();
      }) as typeof fetch,
    });
    expect(asked[0]).toEqual({ url: "https://api.venice.ai/api/v1/models?type=text", authorization: "Bearer venice-fixture-key" });
    expect(ids(instance.models)).toContain("venice/deepseek-v9-flash");
    expect(ids(instance.models)).not.toContain("venice/e2ee-deepseek-v9-flash");
    const turn = await run("t-live", "venice/deepseek-v9-flash");
    expect(turn.done).toMatchObject({ ok: true });
    expect(turn.events.find((event) => event.type === "session.started")).toMatchObject({ model: "venice/deepseek-v9-flash" });
    answer = listing({ error: "down" }, 503);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await instance.refreshModels?.();
      expect(ids(instance.models)).toContain("venice/deepseek-v9-flash");
    }
  });

  it("asks no provider whose key OpenCode was not given", async () => {
    const { env } = home(STALE, STALE);
    delete env.VENICE_API_KEY;
    let asked = 0;
    const { instance } = await start("opencode-live-none", env, discoverOpenCodeModels, {
      fetch: (async () => { asked += 1; return new Response("{}"); }) as typeof fetch,
    });
    expect(asked).toBe(0);
    expect(ids(instance.models)).toEqual(["opencode/big-pickle", "venice/deepseek-v4-flash"]);
  });
});

describe("OpenCode model typed by hand", () => {
  const listed: ModelCatalog = { default: "opencode/big-pickle", options: [
    { id: "opencode/big-pickle", label: "Zen · Big Pickle" }, { id: "venice/deepseek-v4-flash", label: "Venice · DeepSeek V4 Flash" },
  ] };
  const typed = "typed::venice/deepseek-v4-1-flash-uncensored";

  it("is saved apart from listed ids, and only as a provider/model id", () => {
    expect(typedOpenCodeModelId(" venice/deepseek-v4-1-flash-uncensored ")).toBe(typed);
    expect(typedOpenCodeModel(typed)).toBe("venice/deepseek-v4-1-flash-uncensored");
    expect(typedOpenCodeModelId("openrouter/meta-llama/llama-3.3-70b:free")).toBe("typed::openrouter/meta-llama/llama-3.3-70b:free");
    for (const bad of ["deepseek", "/model", "venice/", "venice/a b", "ven ice/model", "venice/x\u0000", `venice/${"x".repeat(201)}`, "typed::venice/x"]) {
      expect(typedOpenCodeModelId(bad)).toBeNull();
    }
    for (const other of ["venice/deepseek-v4-1-flash-uncensored", "omlx::qwen", "typed::venice/a b", undefined]) expect(typedOpenCodeModel(other)).toBeNull();
  });

  it("is declared to OpenCode beside the person's own config, and no other id is", () => {
    const env: Record<string, string | undefined> = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark", provider: { venice: { options: { timeout: 1 }, models: { mine: { name: "Mine" } } } } }),
    };
    expect(declareTypedOpenCodeModel(env, typed, listed.options)).toBe("venice/deepseek-v4-1-flash-uncensored");
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({
      theme: "dark",
      provider: { venice: { options: { timeout: 1 }, models: { "deepseek-v4-1-flash-uncensored": {}, mine: { name: "Mine" } } } },
    });
    for (const model of ["venice/deepseek-v4-1-flash-uncensored", "opencode/big-pickle", "not a model"]) {
      const untouched: Record<string, string | undefined> = {};
      expect(declareTypedOpenCodeModel(untouched, model, listed.options)).toBeUndefined();
      expect(untouched).toEqual({});
    }
  });

  it("is never declared under a provider OpenCode lists no model of, which OpenCode 2.2.5 has no package for", () => {
    for (const model of ["chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017", "deepseek-ai/DeepSeek-V4.1-Flash-1017"]) {
      const untouched: Record<string, string | undefined> = {};
      expect(declareTypedOpenCodeModel(untouched, `typed::${model}`, listed.options)).toBe(model);
      expect(untouched).toEqual({});
    }
    const unlisted: Record<string, string | undefined> = {};
    expect(declareTypedOpenCodeModel(unlisted, typed, [])).toBe("venice/deepseek-v4-1-flash-uncensored");
    expect(unlisted).toEqual({});
  });

  it("neither runs a model under a provider OpenCode lists none of, nor another in its place", async () => {
    const { env, scratch } = home("opencode/big-pickle\nvenice/deepseek-v4-flash", "opencode/big-pickle\nvenice/deepseek-v4-flash");
    const dump = join(scratch, "dump.json");
    const { run } = await start("opencode-typed-unroutable", { ...env, FAKE_ACP_DUMP: dump }, async () => listed);
    const turn = await run("t-unroutable", "typed::chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017");
    expect(turn.done).toMatchObject({ ok: false });
    expect(turn.events.some((event) => event.type === "runtime.notice")).toBe(false);
    expect(turn.events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: "OpenCode can't use the model chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017 here, so choose another model for this bot.", unsent: true,
    });
    expect(String(JSON.parse(readFileSync(dump, "utf8")).env.OPENCODE_CONFIG_CONTENT ?? "")).not.toContain("chutes");
  });

  it("runs on OpenCode instead of being swapped for the default", async () => {
    const { env } = home("opencode/big-pickle", "opencode/big-pickle");
    const { run } = await start("opencode-typed", env, async () => listed);
    const turn = await run("t-typed", typed);
    expect(turn.done).toMatchObject({ ok: true });
    expect(turn.events.find((event) => event.type === "session.started")).toMatchObject({ model: "venice/deepseek-v4-1-flash-uncensored" });
    expect(turn.events.some((event) => event.type === "runtime.notice")).toBe(false);
  });
});
