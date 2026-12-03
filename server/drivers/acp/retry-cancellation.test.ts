import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as nextTick } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR, ensureDirs } from "../../config.ts";
import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";
import { EngineMemory, withEngineMemory } from "../../engine-memory.ts";
import { writeStartupModelCache } from "../../startup-model-catalog.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import { LiveSwitchRefused } from "./driver-hooks.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const instances: ProviderInstance[] = [];
const folders: string[] = [];
const releases: Array<() => void> = [];
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const SUPPORT: AcpSupport = {
  driverKind: "retryCancellationTest", displayName: "Retry fixture",
  models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] },
  defaultCli: FAKE_CLI, nativeSource: "fixture.acp", loginNote: "Sign in to fixture",
  spawnArgs: () => [], pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true,
};

async function fixture(kind: "tools" | "switch" | "models", boundary: "command" | "auth" | "admission" | "models" = "command") {
  ensureDirs();
  const folder = mkdtempSync(join(tmpdir(), "acp-retry-owner-")); folders.push(folder);
  const entered = deferred<void>(), gate = deferred<void>(), advanced = deferred<void>(), models = deferred<typeof SUPPORT.models>();
  releases.push(() => { gate.resolve(); models.resolve(SUPPORT.models); });
  const instanceId = randomUUID(), rpcFile = join(folder, "rpc.jsonl"), failureFile = join(folder, "failure.json");
  if (kind === "tools") writeFileSync(failureFile, JSON.stringify({ code: -32603, message: "Invalid value for 'tools': maximum number of items is 128." }));
  if (kind === "models") {
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "fixture" }]));
    writeStartupModelCache(instanceId, SUPPORT.models, { checkedAt: 0 });
  }
  let commands = 0, authChecks = 0, admissions = 0, configurations = 0, starts = 0, authenticated = true;
  const retryCall = kind === "switch" ? 3 : 2;
  const wait = async () => { entered.resolve(); try { await gate.promise; } finally { advanced.resolve(); } };
  const driver = createAcpDriver({ ...SUPPORT,
    requireAuthenticationBeforeSpawn: boundary === "auth",
    isAuthenticated: async () => { if (++authChecks === retryCall && boundary === "auth") await wait(); return authenticated; },
    resolveCommand: async (env) => {
      const call = ++commands;
      if (call === retryCall && boundary === "command") await wait();
      return { command: FAKE_CLI, env: boundary === "admission" ? { ...env, FIXTURE_ATTEMPT: String(call) } : env };
    },
    processStarted: () => { starts++; },
    ...(kind === "models" ? { resolveModels: () => models.promise, modelListStandsIn: true } : {}),
    configureSession: async () => {
      configurations++;
      if (kind === "switch" && configurations === 2) throw new LiveSwitchRefused("switch refused");
      if (kind === "models" && configurations === 1) throw new Error("model not found");
    },
  });
  const instance = await driver.create({ instanceId, displayName: "Retry fixture", enabled: true,
    config: driver.defaultConfig(), environment: {
      FAKE_ACP_TEXT_REPLY: "fixture reply", FAKE_ACP_RPC_APPEND_FILE: rpcFile,
      ...(kind === "tools" ? { FAKE_ACP_RPC_FAILURE_FILE: failureFile, FAKE_ACP_RPC_FAILURE_ONCE: "1" } : {}),
    } });
  instances.push(instance);
  const record = recordEvents(instance.adapter);
  const input: SendTurnInput = { threadId: "fixture-thread", text: "fixture turn", model: "fixture", cwd: folder,
    engineAdmission: async () => { if (++admissions === retryCall && boundary === "admission") await wait(); },
  };
  if (kind === "switch") {
    const warm = await instance.adapter.sendTurn(input);
    await record.until((event) => event.type === "turn.completed" && event.turnId === warm.turnId);
  }
  const running = await instance.adapter.sendTurn(input);
  if (kind === "models") {
    await vi.waitFor(() => expect(configurations).toBe(1));
    if (boundary === "models") {
      entered.resolve();
      void gate.promise.then(() => models.resolve(SUPPORT.models)).finally(() => advanced.resolve());
    } else models.resolve(SUPPORT.models);
  }
  await entered.promise;
  const methods = () => existsSync(rpcFile) ? readFileSync(rpcFile, "utf8").trim().split("\n").map((row) => JSON.parse(row).method as string) : [];
  return { instance, record, input, running, gate, advanced, methods, starts: () => starts, refuseAuth: () => { authenticated = false; },
    terminals: () => record.events.filter((event) => event.type === "turn.completed" && event.turnId === running.turnId) };
}

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const instance of instances.splice(0)) await instance.dispose();
  for (const folder of folders.splice(0)) removeTempDir(folder);
});

describe("ACP retry preparation retains its logical turn", () => {
  for (const kind of ["tools", "switch", "models"] as const) {
    it(`cancels ${kind} recovery during command resolution without another prompt`, async () => {
      const f = await fixture(kind), starts = f.starts(), prompts = f.methods().filter((method) => method === "session/prompt").length;
      await f.instance.adapter.interruptTurn(f.input.threadId, f.running.turnId);
      expect(f.terminals()).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
      f.gate.resolve(); await f.advanced.promise; await nextTick();
      expect(f.starts()).toBe(starts);
      expect(f.methods().filter((method) => method === "session/prompt")).toHaveLength(prompts);
      expect(f.instance.adapter.hasSession?.(f.input.threadId)).toBe(false);
      const next = await f.instance.adapter.sendTurn({ ...f.input, text: "next" });
      await f.record.until((event) => event.type === "turn.completed" && event.turnId === next.turnId);
      expect(f.terminals()).toHaveLength(1);
    });
  }

  it("can stop stale-model recovery before the catalog finishes", async () => {
    const f = await fixture("models", "models");
    await f.instance.adapter.interruptTurn(f.input.threadId, f.running.turnId);
    expect(f.terminals()).toEqual([expect.objectContaining({ stopReason: "cancelled" })]);
    f.gate.resolve(); await f.advanced.promise; await nextTick();
    expect(f.methods().filter((method) => method === "session/prompt")).toHaveLength(0);
    expect(f.starts()).toBe(1);
  });

  it("reports retry authentication refusal with one logical start and completion", async () => {
    const f = await fixture("tools", "auth");
    f.refuseAuth(); f.gate.resolve();
    await f.record.until((event) => event.type === "turn.completed" && event.turnId === f.running.turnId);
    expect(f.terminals()).toEqual([expect.objectContaining({ ok: false, stopReason: "auth_required", unsent: true })]);
    expect(f.record.events.filter((event) => event.type === "turn.started" && event.turnId === f.running.turnId)).toHaveLength(1);
    expect(f.instance.adapter.hasSession?.(f.input.threadId)).toBe(false);
  });

  for (const boundary of ["auth", "admission"] as const) {
    it(`cancels a tool-limit retry while ${boundary} is pending`, async () => {
      const f = await fixture("tools", boundary), starts = f.starts();
      await f.instance.adapter.interruptTurn(f.input.threadId, f.running.turnId);
      expect(f.terminals()).toEqual([expect.objectContaining({ stopReason: "cancelled" })]);
      f.gate.resolve(); await f.advanced.promise; await nextTick();
      expect(f.starts()).toBe(starts);
      expect(f.methods().filter((method) => method === "session/prompt")).toHaveLength(1);
    });
  }

  it("ignores an old ID while the current logical retry remains cancellable", async () => {
    const f = await fixture("tools");
    await f.instance.adapter.interruptTurn(f.input.threadId, "previous-turn");
    expect(f.terminals()).toHaveLength(0);
    expect(f.instance.adapter.hasSession?.(f.input.threadId)).toBe(true);
    f.gate.resolve();
    await f.record.until((event) => event.type === "turn.completed" && event.turnId === f.running.turnId);
    expect(f.terminals()).toEqual([expect.objectContaining({ ok: true, stopReason: null })]);
    expect(f.record.events.filter((event) => event.type === "turn.started" && event.turnId === f.running.turnId)).toHaveLength(1);
    expect(f.methods().filter((method) => method === "session/prompt")).toHaveLength(2);
  });

  for (const action of ["stopAll", "dispose"] as const) {
    it(`${action} completes a preparing retry once`, async () => {
      const f = await fixture("tools");
      if (action === "stopAll") await f.instance.adapter.stopAll(); else await f.instance.dispose();
      expect(f.terminals()).toEqual([expect.objectContaining({ stopReason: "cancelled" })]);
      f.gate.reject(new Error("late command failure")); await f.advanced.promise; await nextTick();
      expect(f.terminals()).toHaveLength(1);
      expect(f.record.events.filter((event) => event.type === "runtime.error")).toHaveLength(0);
    });
  }

  for (const late of ["resolve", "reject"] as const) {
    it(`keeps a turn started by its predecessor's completion when old preparation later ${late}s`, async () => {
      const f = await fixture("tools");
      let next!: Promise<{ turnId: string }>;
      f.instance.adapter.onEvent((event) => {
        if (event.type === "turn.completed" && event.turnId === f.running.turnId) {
          next = f.instance.adapter.sendTurn({ ...f.input, text: "from terminal event" });
        }
      });
      await f.instance.adapter.interruptTurn(f.input.threadId, f.running.turnId);
      expect(next).toBeDefined();
      const newer = await next;
      if (late === "resolve") f.gate.resolve(); else f.gate.reject(new Error("late failure"));
      await f.advanced.promise;
      await f.record.until((event) => event.type === "turn.completed" && event.turnId === newer.turnId);
      expect(f.terminals()).toHaveLength(1);
      expect(f.record.events.filter((event) => event.type === "runtime.error")).toHaveLength(0);
      expect(f.record.events.filter((event) => event.type === "turn.completed" && event.turnId === newer.turnId)).toEqual([expect.objectContaining({ ok: true })]);
      expect(f.methods().filter((method) => method === "session/prompt")).toHaveLength(2);
    });
  }

  it("reports retry command failure without starting the logical turn twice", async () => {
    const f = await fixture("tools");
    f.gate.reject(new Error("fixture setup unavailable"));
    await f.record.until((event) => event.type === "turn.completed" && event.turnId === f.running.turnId);
    expect(f.terminals()).toEqual([expect.objectContaining({ ok: false, stopReason: "setup_required" })]);
    expect(f.record.events.filter((event) => event.type === "turn.started" && event.turnId === f.running.turnId)).toHaveLength(1);
    expect(f.instance.adapter.hasSession?.(f.input.threadId)).toBe(false);
  });

  it("composes exact-ID Stop with real ACP retry admission and a successor started by its terminal event", async () => {
    ensureDirs();
    const folder = mkdtempSync(join(tmpdir(), "acp-wrapped-retry-")); folders.push(folder);
    const failureFile = join(folder, "failure.json"), rpcFile = join(folder, "rpc.jsonl");
    writeFileSync(failureFile, JSON.stringify({ code: -32603, message: "Invalid value for 'tools': maximum number of items is 128." }));
    const memory = new EngineMemory({ enabled: true, host: "cloud", tickMs: 5,
      read: () => ({ totalBytes: 16 * 1024 ** 3, availableBytes: 15 * 1024 ** 3, swapFreeBytes: 0, oomKills: 0, fullStall10: 0 }),
      groups: () => new Map(), log: () => {} });
    memory.useCap({ most: () => 1, waitsOnOthers: () => false });
    releases.push(() => memory.turnEnded("admission-blocker"));
    let commands = 0, starts = 0;
    const driver = createAcpDriver({ ...SUPPORT, driverKind: "opencodeGo",
      processStarted: () => { starts++; },
      resolveCommand: async (env) => {
        if (++commands === 2) memory.turnStarted("admission-blocker");
        return { command: FAKE_CLI, env: { ...env, FIXTURE_ATTEMPT: String(commands) } };
      },
    });
    const instance = withEngineMemory(await driver.create({ instanceId: randomUUID(), displayName: "Wrapped ACP", enabled: true,
      config: driver.defaultConfig(), environment: { FAKE_ACP_TEXT_REPLY: "fixture reply", FAKE_ACP_RPC_APPEND_FILE: rpcFile,
        FAKE_ACP_RPC_FAILURE_FILE: failureFile, FAKE_ACP_RPC_FAILURE_ONCE: "1" } }), memory);
    instances.push(instance);
    const record = recordEvents(instance.adapter), threadId = "wrapped-thread";
    const input: SendTurnInput = { threadId, model: "fixture", text: "first", cwd: folder };
    const running = await instance.adapter.sendTurn(input);
    await record.until(event => event.type === "runtime.notice" && event.threadId === threadId);
    const terminals = () => record.events.filter(event => event.type === "turn.completed" && event.turnId === running.turnId);
    await instance.adapter.interruptTurn(threadId, "previous-turn");
    await nextTick();
    expect(terminals()).toHaveLength(0);
    expect(instance.adapter.hasSession(threadId)).toBe(true);
    expect(starts).toBe(1);
    let successor!: Promise<{ turnId: string }>;
    instance.adapter.onEvent(event => {
      if (event.type === "turn.completed" && event.turnId === running.turnId) {
        successor = instance.adapter.sendTurn({ ...input, text: "successor" });
      }
    });
    await instance.adapter.interruptTurn(threadId, running.turnId);
    expect(terminals()).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
    expect(successor).toBeDefined();
    memory.turnEnded("admission-blocker");
    const next = await successor;
    const completed = await record.until(event => event.type === "turn.completed" && event.turnId === next.turnId);
    expect(completed).toMatchObject({ ok: true });
    expect(terminals()).toHaveLength(1);
    expect(record.events.filter(event => event.type === "runtime.error")).toHaveLength(0);
    expect(record.events.filter(event => event.type === "turn.started")).toHaveLength(2);
    expect(starts).toBe(2);
    const methods = readFileSync(rpcFile, "utf8").trim().split("\n").map(line => JSON.parse(line).method as string);
    expect(methods.filter(method => method === "session/prompt")).toHaveLength(2);
  });
});
