// What this machine's memory looks like now, and the kernel's memory pressure, watched in report-only form.
// `MemAvailable` counts file cache the working set still needs, so a box can be stalling on memory while that number looks
// free. The kernel's pressure (`some` and `full` avg10, in percent of the last ten seconds) says so directly. Here it is
// only measured: what a gate on it would do (hold a new engine while it is high, let go once it has eased) is counted and
// logged, and nothing about when an engine starts changes (engine-memory.ts admits as before). GET
// /api/diagnostics/memory-pressure carries the numbers (routes/perf-diagnostics.ts).
import { readFileSync } from "node:fs";

import { readCgroupMemory } from "./process-limits.ts";

export interface HostMemory {
  totalBytes: number; availableBytes: number; swapFreeBytes: number; oomKills: number | null; fullStall10: number | null;
  /** `some avg10` from the same pressure file as `fullStall10`: some task waited on memory this much of ten seconds. */
  someStall10?: number | null;
  /** "host": the stall readings are the whole machine's, read for a cgroup that has no stall of its own (cgroup v1), not
   * this server's. Absent: its own. */
  stallScope?: "host";
}

const procText = (path: string) => readFileSync(path, "utf8");

/** /proc/meminfo, the kernel's OOM kill count and memory stall; null where there is no /proc (not Linux). /proc/meminfo is
 * the whole machine's even inside a container, so under a cgroup limit below the machine's memory the limit, what counts
 * against it and the cgroup's own OOM kills and stall are what is reported, and swap, which the limit may not allow, is not
 * counted on. */
export function readHostMemory(read: (path: string) => string = procText): HostMemory | null {
  const host = readMachineMemory(read);
  if (!host) return null;
  const cgroup = readCgroupMemory((path) => { try { return read(path); } catch { return null; } });
  if (!cgroup || cgroup.limitBytes >= host.totalBytes) return host;
  const own = cgroup.fullStall10 !== null;
  return { totalBytes: cgroup.limitBytes, availableBytes: Math.max(0, Math.min(host.availableBytes, cgroup.limitBytes - cgroup.usedBytes)), swapFreeBytes: 0,
    oomKills: cgroup.oomKills ?? host.oomKills, fullStall10: own ? cgroup.fullStall10 : host.fullStall10, someStall10: own ? cgroup.someStall10 : host.someStall10 ?? null,
    ...(!own && host.fullStall10 !== null ? { stallScope: "host" as const } : {}) };
}

/** Linux reports the machine's memory in /proc/meminfo even when a cgroup limits this process. */
export function parseMachineMemory(meminfo: string) {
  const field = (name: string) => { const found = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(meminfo); return found ? Number(found[1]) * 1024 : null; };
  const totalBytes = field("MemTotal"), availableBytes = field("MemAvailable");
  if (totalBytes === null || availableBytes === null) return null;
  return { totalBytes, availableBytes, swapFreeBytes: field("SwapFree") ?? 0 };
}

function readMachineMemory(read: (path: string) => string): HostMemory | null {
  let meminfo: string;
  try { meminfo = read("/proc/meminfo"); } catch { return null; }
  const memory = parseMachineMemory(meminfo);
  if (!memory) return null;
  const number = (path: string, pattern: RegExp) => { try { const found = pattern.exec(read(path)); return found ? Number(found[1]) : null; } catch { return null; } };
  return { ...memory, oomKills: number("/proc/vmstat", /^oom_kill (\d+)$/m),
    fullStall10: number("/proc/pressure/memory", /^full avg10=([\d.]+)/m), someStall10: number("/proc/pressure/memory", /^some avg10=([\d.]+)/m) };
}

/** `some avg10` at or above this would hold a new engine: a 2 GB Cloud home thrashing on its working set sits well above it. */
export const PRESSURE_SOME_PERCENT = 50;
/** `full avg10` at or above this would hold a new engine: the same line that counts a minute as stalled (engine-memory.ts). */
export const PRESSURE_FULL_PERCENT = 20;

/** Whether pressure holds: it takes hold when `some` or `full` avg10 reaches its line, and lets go only once both are below
 * half of it, so one quieter reading does not start another engine into the same stall. A reading of the whole machine
 * for a container with no pressure of its own never holds: a busy neighbour is not this server's stall. */
export function pressureHolds(held: boolean, memory: Pick<HostMemory, "someStall10" | "fullStall10" | "stallScope">): boolean {
  if (memory.stallScope === "host") return false;
  const some = memory.someStall10 ?? 0, full = memory.fullStall10 ?? 0;
  if (!held) return some >= PRESSURE_SOME_PERCENT || full >= PRESSURE_FULL_PERCENT;
  return some >= PRESSURE_SOME_PERCENT / 2 || full >= PRESSURE_FULL_PERCENT / 2;
}

/** Numbers only. `scope`: "own" for this server's (or its container's) pressure, "host" for the whole machine's, "none"
 * where it can't be read. `wouldWait`: new engines started while it held, beside other work, that a gate on it would have
 * made wait. Counts since start never fall. */
export interface MemoryPressureReport {
  some10: number | null; full10: number | null; scope: "own" | "host" | "none";
  held: boolean; heldForMs: number;
  since: { held: number; heldMs: number; wouldWait: number };
}

export class MemoryPressureWatch {
  private held = false;
  private heldAt = 0;
  private last: Pick<HostMemory, "someStall10" | "fullStall10" | "stallScope"> | null = null;
  private readonly since = { held: 0, heldMs: 0, wouldWait: 0 };
  private wouldWaitNow = 0;
  private readonly deps: { now(): number; log(line: string): void };

  constructor(deps: MemoryPressureWatch["deps"]) { this.deps = deps; }

  /** One reading; true while pressure holds. Logs one line when it takes hold and one when it lets go. */
  look(memory: HostMemory | null): boolean {
    if (!memory) return this.held;
    this.last = { someStall10: memory.someStall10 ?? null, fullStall10: memory.fullStall10, ...(memory.stallScope ? { stallScope: memory.stallScope } : {}) };
    const held = pressureHolds(this.held, memory), at = this.deps.now();
    if (held === this.held) return held;
    this.held = held;
    const readings = `some ${memory.someStall10 ?? 0}%, full ${memory.fullStall10 ?? 0}% of the last 10s`;
    if (held) {
      this.heldAt = at;
      this.since.held += 1;
      this.wouldWaitNow = 0;
      this.deps.log(`pressure high (${readings}); new engines still start (report only)`);
    } else {
      const ms = Math.max(0, at - this.heldAt);
      this.since.heldMs += ms;
      this.deps.log(`pressure eased after ${Math.round(ms / 1000)}s (${readings}); ${this.wouldWaitNow} new engines started meanwhile beside other work`);
    }
    return held;
  }

  /** Whether pressure held at the last reading. */
  holding(): boolean { return this.held; }

  /** A new engine started beside other work while pressure held: a gate on it would have made this one wait. */
  wouldHaveWaited(): void {
    this.since.wouldWait += 1;
    this.wouldWaitNow += 1;
  }

  report(): MemoryPressureReport {
    const heldForMs = this.held ? Math.max(0, this.deps.now() - this.heldAt) : 0;
    return {
      some10: this.last?.someStall10 ?? null, full10: this.last?.fullStall10 ?? null,
      scope: !this.last || (this.last.someStall10 === null && this.last.fullStall10 === null) ? "none" : this.last.stallScope === "host" ? "host" : "own",
      held: this.held, heldForMs, since: { ...this.since, heldMs: this.since.heldMs + heldForMs },
    };
  }
}
