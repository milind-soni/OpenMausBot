// How many turns a Cloud home runs at once, whatever started them. Memory alone let a home take on so many turns that it
// stopped answering, so each home gets a number sized from its memory and CPUs, held through the gate turns already wait
// at (engine-memory.ts). Three modes: "off"; "report", the default, which changes nothing about when a turn runs and
// counts what the limit would have held; "on", which holds turns to it. The Admin's signed plan message may say the mode
// and the number for one home, and that wins over OMB_CLOUD_TURN_CAP, except over "off" there. Never a desktop app or a
// self-hosted server: those keep their own rules (OMB_TURNS_MAX_RUNNING). The contract is in docs/cloud-turn-cap.md.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { boxCpus } from "../box-cpus.ts";
import { ENGINE_DEFAULT_BYTES, readHostMemory, type EngineCap, type EngineMemory } from "../engine-memory.ts";
import type { TurnWatch } from "../turn-watch.ts";

export const CLOUD_TURN_CAP_ENV = "OMB_CLOUD_TURN_CAP";
export const CLOUD_LIMITS_FILE = "cloud-limits.json";
/** The least a home runs at once: with one place, work that is not a person's own would have none. */
export const TURN_CAP_LEAST = 2;
/** The most a number given by hand may be. */
export const TURN_CAP_MOST = 64;
const HOUR_MS = 3_600_000, SIZE_FOR_MS = 60_000;
const MODES = ["off", "report", "on"] as const;

export type TurnCapMode = (typeof MODES)[number];
export interface TurnCapSetting { mode: TurnCapMode; max?: number }
export type TurnCapSource = "default" | "env" | "admin";

const isMode = (value: unknown): value is TurnCapMode => MODES.includes(value as TurnCapMode);
const held = (max: number) => Math.min(TURN_CAP_MOST, Math.max(TURN_CAP_LEAST, max));

/** OMB_CLOUD_TURN_CAP: `off`, `report`, `on`, or `report:<N>` and `on:<N>` to give the number instead of sizing it.
 * Undefined for unset or anything else: the default then stands. */
export function turnCapSetting(value: string | undefined): TurnCapSetting | undefined {
  const found = /^(off|report|on)(?::(\d{1,3}))?$/.exec(value?.trim().toLowerCase() ?? "");
  if (!found || !isMode(found[1])) return undefined;
  if (found[2] === undefined) return { mode: found[1] };
  return found[1] === "off" || Number(found[2]) < 1 ? undefined : { mode: found[1], max: held(Number(found[2])) };
}

/** The `turnCap` part of the Admin's limits: `{ mode, max? }`. Undefined when it is not one this version reads. */
export function turnCapSaid(value: unknown): TurnCapSetting | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { mode, max } = value as { mode?: unknown; max?: unknown };
  if (!isMode(mode)) return undefined;
  if (max === undefined || max === null) return { mode };
  return typeof max === "number" && Number.isInteger(max) && max >= 1 ? { mode, max: held(max) } : undefined;
}

/** Turns at once for a machine of this size: what its memory less a tenth holds at an engine's usual size, no more than
 * its CPUs, never under two. Two where the memory can't be read. */
export function turnCapSize(totalBytes: number | null, cpus: number): number {
  const fits = totalBytes === null ? TURN_CAP_LEAST : Math.floor((totalBytes * 0.9) / ENGINE_DEFAULT_BYTES);
  return Math.max(TURN_CAP_LEAST, Math.min(fits, Math.max(1, Math.floor(cpus))));
}

/** One hour's numbers: the most turns at once, the turns started, the ones the limit would have made wait and for how long
 * in all (a person's own, and the rest), and the ones only the place kept for people would have held back. */
export interface TurnCapHour { at: number; peak: number; turns: number; personWaits: number; personWaitMs: number; botWaits: number; botWaitMs: number; botHeld: number }
export type TurnCapTotals = Omit<TurnCapHour, "at" | "peak">;
/** What the health report carries: numbers only. `mode`: 0 off, 1 report, 2 on. `source`: 0 the default, 1 the
 * environment, 2 the Admin. `boot`: counts since this process started, which never fall. */
export interface TurnCapReport { mode: 0 | 1 | 2; max: number; source: 0 | 1 | 2; running: number; hour: TurnCapHour; last: TurnCapHour | null; boot: TurnCapTotals }
/** What the plan message is answered with when it carried limits: what is in force now, and whether its `turnCap` was read.
 * `kept: false`: it is in force but could not be saved, so a restart loses it. */
export interface TurnCapReply { turnCap: { mode: TurnCapMode; max: number; source: TurnCapSource; taken: boolean; kept?: false } }

const noTotals = (): TurnCapTotals => ({ turns: 0, personWaits: 0, personWaitMs: 0, botWaits: 0, botWaitMs: 0, botHeld: 0 });

/** Counts what a limit of `max()` turns at once would have done to the turns that ran, without holding any. Each turn that
 * starts takes a place in a line kept only here: a place when one is free (and, for work that is not a person's own, when
 * such work holds fewer than all but one), otherwise it "would have waited" until a turn with a place ends, a person's own
 * first. The wait is an estimate: a turn held back would also have ended later than it did. */
export class TurnCapLedger {
  /** Every turn running, and whether it is a person's own. */
  private readonly running = new Map<string, boolean>();
  /** The ones that have a place in the line kept here. */
  private readonly placed = new Set<string>();
  private readonly pending: Array<{ threadId: string; since: number; person: boolean }> = [];
  private readonly boot = noTotals();
  private hour: TurnCapHour;
  private last: TurnCapHour | null = null;
  private logged = false;

  private readonly deps: { max(): number; idle(threadId: string): boolean; now(): number; log(line: string): void };

  constructor(deps: TurnCapLedger["deps"]) {
    this.deps = deps;
    this.hour = this.fresh(deps.now());
  }

  started(threadId: string, person: boolean): void {
    this.roll();
    if (this.running.has(threadId)) return;
    this.running.set(threadId, person);
    this.hour.turns += 1; this.boot.turns += 1;
    const max = this.deps.max();
    const idle = this.asker();
    // Fewer turns than places, and nothing in the line: it has a place whoever waits on others. Only the hour's most
    // may still ask who does, and only when more turns run than it has counted.
    if (!this.pending.length && this.running.size < max) { this.placed.add(threadId); this.peak(max, idle); return; }
    this.seat(max, idle);
    const taken = this.taken(max, idle);
    if (taken.all < max && (person || taken.bots < max - 1)) this.placed.add(threadId);
    else {
      this.pending.push({ threadId, since: this.deps.now(), person });
      const kind = person ? "personWaits" : taken.all < max ? "botHeld" : "botWaits";
      this.hour[kind] += 1; this.boot[kind] += 1;
    }
    this.peak(max, idle);
  }

  ended(threadId: string): void {
    this.roll();
    if (!this.running.delete(threadId)) return;
    this.placed.delete(threadId);
    const index = this.pending.findIndex((turn) => turn.threadId === threadId);
    if (index >= 0) this.waited(this.pending.splice(index, 1)[0]!);
    if (this.pending.length) this.seat(this.deps.max(), this.asker());
  }

  read(): Pick<TurnCapReport, "running" | "hour" | "last" | "boot"> {
    this.roll();
    const max = this.deps.max(), idle = this.asker();
    this.seat(max, idle);
    this.peak(max, idle);
    return { running: this.occupied(idle), hour: { ...this.hour }, last: this.last ? { ...this.last } : null, boot: { ...this.boot } };
  }

  /** Nothing is counted while the limit is off: what was running is forgotten, the hours kept. */
  clear(): void { this.running.clear(); this.placed.clear(); this.pending.length = 0; }

  /** Whether a turn waits on work it handed out, and so holds no place: each turn is asked at most once in one look. */
  private asker(): (threadId: string) => boolean {
    const known = new Map<string, boolean>();
    return (threadId) => {
      let idle = known.get(threadId);
      if (idle === undefined) { idle = this.deps.idle(threadId); known.set(threadId, idle); }
      return idle;
    };
  }

  /** Turns running now that hold a place or would. */
  private occupied(idle: (threadId: string) => boolean): number {
    let all = 0;
    for (const threadId of this.running.keys()) if (!idle(threadId)) all += 1;
    return all;
  }

  /** The places held in the line kept here. It stops asking once every place is found held: nothing can be given then,
   * so on a home at its number a look asks about as many turns as there are places, not as many as run. */
  private taken(max: number, idle: (threadId: string) => boolean): { all: number; bots: number } {
    let all = 0, bots = 0;
    for (const threadId of this.placed) {
      if (idle(threadId)) continue;
      all += 1;
      if (!this.running.get(threadId)) bots += 1;
      if (all >= max) break;
    }
    return { all, bots };
  }

  /** Gives free places to the turns in the line, a person's own first, then by arrival. */
  private seat(max: number, idle: (threadId: string) => boolean): void {
    if (!this.pending.length) return;
    const taken = this.taken(max, idle);
    for (const person of [true, false]) {
      for (let index = 0; index < this.pending.length && taken.all < max;) {
        const turn = this.pending[index]!;
        if (turn.person !== person) { index += 1; continue; }
        if (!person && taken.bots >= max - 1) break;
        this.pending.splice(index, 1);
        this.placed.add(turn.threadId);
        taken.all += 1;
        if (!person) taken.bots += 1;
        this.waited(turn);
      }
    }
  }

  private waited(turn: { since: number; person: boolean }): void {
    const ms = Math.max(0, this.deps.now() - turn.since), key = turn.person ? "personWaitMs" : "botWaitMs";
    this.hour[key] += ms; this.boot[key] += ms;
  }

  /** The hour's most turns at once. No more can hold a place than are running, so nobody is asked until that passes it. */
  private peak(max: number, idle: (threadId: string) => boolean): void {
    if (this.running.size <= this.hour.peak) return;
    const now = this.occupied(idle);
    if (now <= this.hour.peak) return;
    this.hour.peak = now;
    if (now <= max || this.logged) return;
    this.logged = true;
    this.deps.log(`${now} turns at once this hour, more than the ${max} this Cloud's limit is for`);
  }

  private fresh(at: number): TurnCapHour { return { at: Math.floor(at / HOUR_MS) * HOUR_MS, peak: 0, ...noTotals() }; }

  private roll(): void {
    const at = Math.floor(this.deps.now() / HOUR_MS) * HOUR_MS;
    if (at === this.hour.at) return;
    this.last = at - this.hour.at === HOUR_MS ? this.hour : null;
    this.hour = this.fresh(at);
    this.logged = false;
  }
}

export interface CloudTurnCap {
  /** The limit the gate holds turns to: the plan's own, and in "on" the lower of it and this Cloud's. */
  engine: EngineCap;
  watch: TurnWatch;
  state(): { mode: TurnCapMode; max: number; source: TurnCapSource };
  /** The `limits` part of the Admin's signed plan message: kept across restarts, and in force at once (unless the
   * environment says "off"). A `turnCap` this version can't read changes nothing; limits without one go back to the
   * environment's word or the default. */
  limits(said: unknown): TurnCapReply;
  /** For the health report; undefined where there is no such limit (not a Cloud home). */
  report(): TurnCapReport | undefined;
}

export interface CloudTurnCapDeps {
  /** A Cloud home whose turns wait at the gate: nothing here is in force anywhere else. */
  cloudHome: boolean;
  dataDir: string;
  /** The plan's own limit and the gate's questions about a thread. */
  plan: EngineCap;
  env?: string | undefined;
  memoryBytes?: () => number | null;
  cpus?: () => number;
  now?: () => number;
  log?: (line: string) => void;
  /** The mode or the number changed: turns waiting for a place look again. */
  changed?: () => void;
}

const fileTurnCap = (file: string): TurnCapSetting | undefined => {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; turnCap?: unknown } | null;
    return parsed?.v === 1 ? turnCapSaid(parsed.turnCap) : undefined;
  } catch {
    return undefined; // none yet, or unreadable: the environment's word or the default
  }
};

export function createCloudTurnCap(deps: CloudTurnCapDeps): CloudTurnCap {
  const now = deps.now ?? Date.now, log = deps.log ?? ((line: string) => console.warn(`turn cap: ${line}`));
  const memoryBytes = deps.memoryBytes ?? (() => readHostMemory()?.totalBytes ?? null), cpus = deps.cpus ?? boxCpus;
  const file = join(deps.dataDir, CLOUD_LIMITS_FILE);
  const fromEnv = deps.cloudHome ? turnCapSetting(deps.env) : undefined;
  let fromAdmin = deps.cloudHome ? fileTurnCap(file) : undefined;
  let sized: { at: number; max: number } | null = null;
  // "off" in the environment is the operator's switch on the machine itself: it wins over a word the Admin gave, which
  // may be a saved one no Admin can be reached to take back.
  const setting = (): TurnCapSetting & { source: TurnCapSource } =>
    fromEnv?.mode === "off" ? { mode: "off", source: "env" }
      : fromAdmin ? { ...fromAdmin, source: "admin" } : fromEnv ? { ...fromEnv, source: "env" } : { mode: deps.cloudHome ? "report" : "off", source: "default" };
  const size = () => {
    const at = now();
    if (!sized || at - sized.at >= SIZE_FOR_MS || at < sized.at) sized = { at, max: turnCapSize(memoryBytes(), cpus()) };
    return sized.max;
  };
  const max = () => setting().max ?? size();
  const state = () => { const { mode, source } = setting(); return { mode, max: max(), source }; };
  const on = () => setting().mode === "on";
  const ledger = new TurnCapLedger({ max, idle: (threadId) => deps.plan.waitsOnOthers(threadId), now, log });
  const line = () => { const { mode, max: most, source } = state(); return `${mode}, ${most} at once (${source})`; };
  if (deps.cloudHome) log(line());
  return {
    engine: {
      most: () => { const plan = deps.plan.most(); return on() ? Math.min(plan ?? Infinity, max()) : plan; },
      waitsOnOthers: (threadId) => deps.plan.waitsOnOthers(threadId),
      ...(deps.plan.laneOwned ? { laneOwned: (threadId: string) => deps.plan.laneOwned!(threadId) } : {}),
      strict: on,
    },
    watch: {
      started(threadId, person) { if (setting().mode !== "off") ledger.started(threadId, person); },
      ended(threadId) { ledger.ended(threadId); },
    },
    state,
    limits(said) {
      const before = line();
      const part = typeof said === "object" && said !== null ? (said as { turnCap?: unknown }).turnCap : undefined;
      const read = part === undefined || part === null ? null : turnCapSaid(part);
      const taken = deps.cloudHome && read !== undefined;
      let kept = true;
      if (taken) {
        fromAdmin = read ?? undefined;
        try {
          writeFileAtomic(file, `${JSON.stringify({ v: 1, ...(fromAdmin ? { turnCap: fromAdmin } : {}) })}\n`, { mode: 0o600 });
        } catch (error) {
          kept = false;
          log(`could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (line() !== before) {
          if (setting().mode === "off") ledger.clear();
          log(`${line()}, was ${before}`);
          deps.changed?.();
        }
      }
      return { turnCap: { ...state(), taken, ...(kept ? {} : { kept: false as const }) } };
    },
    report() {
      if (!deps.cloudHome) return undefined;
      const { mode, source } = setting();
      return { mode: MODES.indexOf(mode) as 0 | 1 | 2, max: max(), source: source === "admin" ? 2 : source === "env" ? 1 : 0, ...ledger.read() };
    },
  };
}

/** Puts a Cloud home's limit on turns between the plan's own and the gate, and has the gate tell it of every turn. On a
 * desktop app or a self-hosted server the gate gets the plan's limit as it is. */
export function useCloudTurnCap(memory: EngineMemory, deps: Omit<CloudTurnCapDeps, "cloudHome" | "changed" | "env">, env: NodeJS.ProcessEnv = process.env): CloudTurnCap {
  const cloudHome = memory.enabled && !memory.selfHosted();
  const cap = createCloudTurnCap({ ...deps, cloudHome, env: env[CLOUD_TURN_CAP_ENV], changed: () => memory.wake() });
  memory.useCap(cloudHome ? cap.engine : deps.plan);
  if (cloudHome) memory.useTurnWatch(cap.watch);
  return cap;
}
