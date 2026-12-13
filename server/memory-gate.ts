import { readFileSync } from "node:fs";
import { readCgroupMemory } from "./process-limits.ts";

/** What `readHostMemory` reports. `fullStall10` and `someStall10` are the kernel's `avg10` percents. */
export interface HostMemory {
  totalBytes: number; availableBytes: number; swapFreeBytes: number; oomKills: number | null; fullStall10: number | null;
  /** `some avg10` from the same pressure file as `fullStall10`, in percent. */
  someStall10?: number | null;
  /** "host": the stall readings are from the whole machine for a limited cgroup without its own PSI. Absent: local PSI. */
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
  const localStall = cgroup.fullStall10 !== null || cgroup.someStall10 !== null;
  const { fullStall10, someStall10 = null } = localStall ? cgroup : host;
  return { totalBytes: cgroup.limitBytes, availableBytes: Math.max(0, Math.min(host.availableBytes, cgroup.limitBytes - cgroup.usedBytes)), swapFreeBytes: 0,
    oomKills: cgroup.oomKills ?? host.oomKills, fullStall10, someStall10,
    ...(!localStall && (fullStall10 !== null || someStall10 !== null) ? { stallScope: "host" as const } : {}) };
}

function readMachineMemory(read: (path: string) => string): HostMemory | null {
  let meminfo: string;
  try { meminfo = read("/proc/meminfo"); } catch { return null; }
  const field = (name: string) => { const found = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(meminfo); return found ? Number(found[1]) * 1024 : null; };
  const totalBytes = field("MemTotal"), availableBytes = field("MemAvailable");
  if (totalBytes === null || availableBytes === null) return null;
  const number = (path: string, pattern: RegExp) => { try { const found = pattern.exec(read(path)); return found ? Number(found[1]) : null; } catch { return null; } };
  return { totalBytes, availableBytes, swapFreeBytes: field("SwapFree") ?? 0,
    oomKills: number("/proc/vmstat", /^oom_kill (\d+)$/m), fullStall10: number("/proc/pressure/memory", /^full avg10=([\d.]+)/m),
    someStall10: number("/proc/pressure/memory", /^some avg10=([\d.]+)/m) };
}

/** Lines the memory gate uses. A self-hosted operator sets the floor, the engine size and the stall
 * lines (docs/self-hosting.md, "Turns wait for room"). */
export interface MemoryGateLines {
  /** Bytes kept back, at least this much. */
  floorBytes: number;
  /** And at least this share of the total (0.1 is a tenth). */
  floorShare: number;
  /** Bytes one new engine is planned to take. Null: the measured average, clamped, else 700 MB. */
  engineBytes: number | null;
  /** `full avg10` at or above this percent is a stall: the ledger, a shortage, and admission. 0 turns that signal off. */
  stallPercent: number;
  /** `some avg10` at or above this percent holds admission. 0 turns that signal off. */
  somePercent: number;
  /** `full avg10` at or above this percent, with memory below the floor, is thrashing. */
  thrashPercent: number;
}

const MB = 1024 * 1024;

function setting(env: NodeJS.ProcessEnv, name: string): number | null {
  const text = env[name]?.trim();
  if (!text || !/^\d+(?:\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

export function memoryGateLines(env: NodeJS.ProcessEnv = process.env): MemoryGateLines {
  const floorMb = setting(env, "OMB_MEMORY_FLOOR_MB");
  const floorPct = setting(env, "OMB_MEMORY_FLOOR_PERCENT");
  const engineMb = setting(env, "OMB_MEMORY_ENGINE_MB");
  return {
    floorBytes: (floorMb ?? 320) * MB,
    floorShare: (floorPct ?? 10) / 100,
    engineBytes: engineMb !== null && engineMb > 0 ? engineMb * MB : null,
    stallPercent: setting(env, "OMB_MEMORY_STALL_PERCENT") ?? 20,
    somePercent: setting(env, "OMB_MEMORY_SOME_PERCENT") ?? 50,
    thrashPercent: setting(env, "OMB_MEMORY_THRASH_PERCENT") ?? 40,
  };
}

/** True when an `avg10` percent is at or above `line`. A line of 0 is off. */
export const pressureAt = (avg10: number | null, line: number): boolean => line > 0 && (avg10 ?? 0) >= line;

/** Whether admission stays held. It takes hold when `some avg10` or `full avg10` reaches its line, and it lets go only
 * once both have fallen below half that line: one reading under the line does not start another engine into the same stall. */
export function pressureHolds(held: boolean, memory: Pick<HostMemory, "someStall10" | "fullStall10" | "stallScope">, lines: MemoryGateLines): boolean {
  if (memory.stallScope === "host") return false;
  const some = memory.someStall10 ?? 0, full = memory.fullStall10 ?? 0;
  const hot = pressureAt(some, lines.somePercent) || pressureAt(full, lines.stallPercent);
  const cool = (lines.somePercent <= 0 || some < lines.somePercent / 2) && (lines.stallPercent <= 0 || full < lines.stallPercent / 2);
  return held ? !cool : hot;
}
