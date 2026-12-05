// Keeps a turn from starting an engine while the copy it would run is being switched for a new one. Adapted from T3
// Code (MIT): apps/server/src/provider/ProviderInstallationGate.ts, whose turnstile shuts out new work before the update
// waits for the work already let in.
import type { ProviderInstance } from "./contracts.ts";

export interface EngineGate {
  /** Runs `start` once no switch of `engine`'s copy is under way; it counts as starting until it settles. */
  admit<T>(engine: string, start: () => Promise<T>): Promise<T>;
  /** Shuts `engine` to new starts and waits for those already let in; it stays shut until the returned `open()`. Two
   * switches of one engine take turns. Null when those starts have not settled within the drain deadline: the gate is
   * open again then, so no turn waits on a switch that cannot begin. */
  shut(engine: string): Promise<(() => void) | null>;
  shutNow(engine: string): boolean;
}

interface Turnstile {
  shut: Promise<void> | null;
  starting: number;
  drained: Array<() => void>;
}

export const ENGINE_GATE_DRAIN_MS = 60_000;

const drainedWithin = (gate: Turnstile, ms: number) => new Promise<boolean>((resolve) => {
  const timer = setTimeout(() => resolve(false), ms);
  timer.unref?.();
  gate.drained.push(() => {
    clearTimeout(timer);
    resolve(true);
  });
});

export function createEngineGate({ drainMs = ENGINE_GATE_DRAIN_MS }: { drainMs?: number } = {}): EngineGate {
  const gates = new Map<string, Turnstile>();
  const gateFor = (engine: string): Turnstile => {
    let gate = gates.get(engine);
    if (!gate) gates.set(engine, gate = { shut: null, starting: 0, drained: [] });
    return gate;
  };

  return {
    async admit(engine, start) {
      const gate = gateFor(engine);
      while (gate.shut) await gate.shut;
      gate.starting += 1;
      try {
        return await start();
      } finally {
        gate.starting -= 1;
        if (gate.starting === 0) for (const done of gate.drained.splice(0)) done();
      }
    },
    async shut(engine) {
      const gate = gateFor(engine);
      while (gate.shut) await gate.shut;
      let open!: () => void;
      gate.shut = new Promise<void>((resolve) => { open = resolve; });
      if (gate.starting > 0 && !(await drainedWithin(gate, drainMs))) {
        gate.shut = null;
        open();
        return null;
      }
      let opened = false;
      return () => {
        if (opened) return;
        opened = true;
        gate.shut = null;
        open();
      };
    },
    shutNow: (engine) => gateFor(engine).shut !== null,
  };
}

/** This server's gate: the engine updater shuts it, every instance's turns and early starts pass it. */
export const engineGate = createEngineGate();

/** Turns and early starts of this instance pass `gate` for its driver's engine. A Stop for a turn still waiting there
 * stops it as soon as it starts. */
export function withEngineGate<I extends Pick<ProviderInstance, "adapter" | "driverKind">>(instance: I, gate: EngineGate = engineGate): I {
  const adapter = instance.adapter;
  const engine = instance.driverKind;
  const waiting = new Set<string>();
  const stopped = new Set<string>();
  (instance as { adapter: ProviderInstance["adapter"] }).adapter = {
    ...adapter,
    sendTurn: async (input) => {
      waiting.add(input.threadId);
      try {
        const started = await gate.admit(engine, () => {
          waiting.delete(input.threadId);
          return adapter.sendTurn(input);
        });
        if (stopped.has(input.threadId)) await adapter.interruptTurn(input.threadId, started.turnId);
        return started;
      } finally {
        waiting.delete(input.threadId);
        stopped.delete(input.threadId);
      }
    },
    interruptTurn: (threadId, turnId) => {
      if (waiting.has(threadId)) stopped.add(threadId);
      return adapter.interruptTurn(threadId, turnId);
    },
    ...(adapter.prestart ? { prestart: { ...adapter.prestart, start: (input, waitMs) => gate.admit(engine, () => adapter.prestart!.start(input, waitMs)) } } : {}),
  };
  return instance;
}
