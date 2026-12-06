import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "./contracts.ts";
import { createEngineGate, withEngineGate } from "./engine-gate.ts";
import { createEngineUpdater, type EnginePlan } from "./engine-updates.ts";
import type { StagedNpmUpdate } from "./engine-npm-update.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("engine gate", () => {
  it("holds a start while the engine's copy switches, and lets it go once the switch is done", async () => {
    const gate = createEngineGate();
    const open = (await gate.shut("codex"))!;
    const started: string[] = [];
    const turn = gate.admit("codex", async () => { started.push("codex turn"); });
    const other = gate.admit("claudeAgent", async () => { started.push("claude turn"); });
    await settle();
    expect(started).toEqual(["claude turn"]);
    open();
    await turn;
    await other;
    expect(started).toEqual(["claude turn", "codex turn"]);
    expect(gate.shutNow("codex")).toBe(false);
  });

  it("shuts only once the starts already let in have settled", async () => {
    const gate = createEngineGate();
    let finishStart!: () => void;
    const starting = gate.admit("codex", () => new Promise<void>((resolve) => { finishStart = resolve; }));
    let shut = false;
    const shutting = gate.shut("codex").then((open) => { shut = true; return open; });
    await settle();
    expect(shut).toBe(false);
    finishStart();
    await starting;
    (await shutting)!();
    expect(shut).toBe(true);
  });

  it("gives up a switch whose starts never settle by the drain deadline, and lets new turns start again", async () => {
    vi.useFakeTimers();
    try {
      const gate = createEngineGate({ drainMs: 1_000 });
      void gate.admit("codex", () => new Promise<void>(() => {}));
      const shutting = gate.shut("codex");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await shutting).toBeNull();
      expect(gate.shutNow("codex")).toBe(false);
      await expect(gate.admit("codex", async () => "started")).resolves.toBe("started");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets two switches of one engine take turns, never overlap", async () => {
    const gate = createEngineGate();
    const first = (await gate.shut("codex"))!;
    let second = false;
    const next = gate.shut("codex").then((open) => { second = true; return open; });
    await settle();
    expect(second).toBe(false);
    first();
    first();
    (await next)!();
    expect(second).toBe(true);
  });

  it("puts every turn and early start of an instance through its driver's engine gate", async () => {
    const gate = createEngineGate();
    const calls: string[] = [];
    const instance = withEngineGate({
      driverKind: "codex",
      adapter: {
        sendTurn: async () => { calls.push("turn"); return { turnId: "t1" }; },
        prestart: { start: async () => { calls.push("prestart"); } },
      },
    } as unknown as Pick<ProviderInstance, "adapter" | "driverKind">, gate);
    const open = (await gate.shut("codex"))!;
    const turn = instance.adapter.sendTurn({ threadId: "th" } as never);
    const early = instance.adapter.prestart!.start({ threadId: "th" } as never, 1_000);
    await settle();
    expect(calls).toEqual([]);
    open();
    await Promise.all([turn, early]);
    expect(calls.sort()).toEqual(["prestart", "turn"]);
  });

  it("stops a turn the person stopped while it waited at the gate, as soon as it starts", async () => {
    const gate = createEngineGate();
    const calls: string[] = [];
    const instance = withEngineGate({
      driverKind: "codex",
      adapter: {
        sendTurn: async ({ threadId }: { threadId: string }) => { calls.push(`start ${threadId}`); return { turnId: `turn-${threadId}` }; },
        interruptTurn: async (threadId: string, turnId?: string) => { calls.push(`stop ${threadId} ${turnId ?? "-"}`); },
      },
    } as unknown as Pick<ProviderInstance, "adapter" | "driverKind">, gate);
    const open = (await gate.shut("codex"))!;
    const stoppedTurn = instance.adapter.sendTurn({ threadId: "a" } as never);
    const keptTurn = instance.adapter.sendTurn({ threadId: "b" } as never);
    await settle();
    await instance.adapter.interruptTurn("a" as never);
    open();
    await Promise.all([stoppedTurn, keptTurn]);
    expect(calls.filter((call) => call.endsWith(" a") || call.includes(" a "))).toEqual(["stop a -", "start a", "stop a turn-a"]);
    expect(calls.filter((call) => call.includes(" b"))).toEqual(["start b"]);
    await instance.adapter.sendTurn({ threadId: "a" } as never);
    expect(calls.at(-1)).toBe("start a");
  });
});

describe("the engine updater and the gate", () => {
  let scratch = "";
  beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "omb-engine-gate-")); });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));
  const plan: EnginePlan = { driverKind: "fakeEngine", name: "Fake Engine", cli: "fakebin", npm: "fake-engine", pin: { target: "2.0.0", minimum: "1.0.0" } };

  it("a turn that arrives after the engine was found free waits for the switch, then runs on the new copy", async () => {
    const gate = createEngineGate();
    let version = "1.0.0";
    const seen: string[] = [];
    const updateNpm = async (options: StagedNpmUpdate) => {
      expect(await options.beforeSwitch?.("staged/fakebin")).toBeNull();
      const late = gate.admit("fakeEngine", async () => { seen.push(`turn on ${version}`); });
      await settle();
      expect(seen).toEqual([]);
      version = "2.0.0";
      seen.push("switched");
      return void late;
    };
    const engines = createEngineUpdater({
      plans: [plan], baseDir: scratch, statePath: join(scratch, "state.json"),
      turnRunning: () => false, liveCommands: () => [], log: () => {}, gate,
      switchWait: { forMs: 0, everyMs: 1 },
      steps: { sweep: async () => {}, npmVersion: () => version, standaloneVersion: () => null, imageVersion: () => null, orderPath: () => {}, updateNpm },
    });
    await engines.check();
    await settle();
    expect(seen).toEqual(["switched", "turn on 2.0.0"]);
    expect(gate.shutNow("fakeEngine")).toBe(false);
  });

  it("opens the gate again when the new copy fails to switch in, and when the engine stays in use", async () => {
    const gate = createEngineGate();
    let turn = false;
    const engines = createEngineUpdater({
      plans: [plan], baseDir: scratch, statePath: join(scratch, "state.json"),
      turnRunning: () => turn, liveCommands: () => [], log: () => {}, gate,
      switchWait: { forMs: 0, everyMs: 1 },
      steps: {
        sweep: async () => {}, npmVersion: () => "1.0.0", standaloneVersion: () => null, imageVersion: () => null, orderPath: () => {},
        updateNpm: async (options) => {
          const refused = await options.beforeSwitch?.("staged/fakebin");
          if (refused) throw new Error(refused);
          expect(gate.shutNow("fakeEngine")).toBe(true);
          throw new Error("the rename failed");
        },
      },
    });
    await engines.check({ force: true });
    expect(gate.shutNow("fakeEngine")).toBe(false);
    expect((await engines.engines())[0]).toMatchObject({ state: "failed", reason: "the rename failed" });

    turn = true;
    const busyAtSwitch = createEngineUpdater({
      plans: [plan], baseDir: scratch, statePath: join(scratch, "state2.json"),
      turnRunning: () => turn, liveCommands: () => [], log: () => {}, gate,
      switchWait: { forMs: 0, everyMs: 1 },
      steps: {
        sweep: async () => {}, npmVersion: () => "1.0.0", standaloneVersion: () => null, imageVersion: () => null, orderPath: () => {},
        updateNpm: async (options) => { turn = true; const refused = await options.beforeSwitch?.("staged/fakebin"); if (refused) throw new Error(refused); },
      },
    });
    turn = false;
    await busyAtSwitch.check({ force: true });
    expect(gate.shutNow("fakeEngine")).toBe(false);
    expect((await busyAtSwitch.engines())[0]?.state).toBe("waiting");
  });
});
