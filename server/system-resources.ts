// On macOS os.freemem() omits inactive and speculative pages that can be reclaimed.
// Linux MemAvailable includes reclaimable cache, unlike MemFree.
import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";

import type { SystemResources } from "../shared/system-resources.ts";
import { parseMachineMemory } from "./memory-pressure.ts";

/** Two reads closer together than this say nothing about the time between them: the second keeps the first's figure. */
export const CPU_GAP_MS = 250;

export type { SystemResources } from "../shared/system-resources.ts";

export interface SystemResourcesDeps {
  diskPath: string;
  memory?: () => { totalBytes: number; freeBytes: number } | Promise<{ totalBytes: number; freeBytes: number }>;
  cpus?: () => { times: Record<string, number> }[];
  disk?: (path: string) => SystemResources["disk"] | Promise<SystemResources["disk"]>;
  now?: () => number;
}

/** macOS's `vm_stat`: its free, inactive and speculative pages as bytes, by the page size its first line names; null when one of them is missing. */
export function vmStatFreeBytes(text: string): number | null {
  const pages = (label: string) => Number(new RegExp(`^${label}:\\s+(\\d+)`, "m").exec(text)?.[1]);
  const free = pages("Pages free") + pages("Pages inactive") + pages("Pages speculative");
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  return Number.isFinite(free) && size > 0 ? free * size : null;
}

function commandOutput(command: string): Promise<string | null> {
  return new Promise((done) => execFile(command, [], { timeout: 2_000, windowsHide: true, encoding: "utf8" }, (error, stdout) => done(error ? null : String(stdout))));
}

async function machineMemory(): Promise<{ totalBytes: number; freeBytes: number }> {
  const plain = () => ({ totalBytes: totalmem(), freeBytes: freemem() });
  if (process.platform === "darwin") {
    const free = vmStatFreeBytes((await commandOutput("/usr/bin/vm_stat")) ?? "");
    return free === null ? plain() : { totalBytes: totalmem(), freeBytes: free };
  }
  if (process.platform === "linux") {
    const host = parseMachineMemory(await readFile("/proc/meminfo", "utf8").catch(() => ""));
    if (host) return { totalBytes: host.totalBytes, freeBytes: host.availableBytes };
  }
  return plain();
}

async function volume(path: string): Promise<SystemResources["disk"]> {
  const stats = await statfs(path);
  return { totalBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
}

export function createSystemResources(deps: SystemResourcesDeps): () => Promise<SystemResources> {
  const readMemory = deps.memory ?? machineMemory, readCpus = deps.cpus ?? cpus, disk = deps.disk ?? volume, now = deps.now ?? Date.now;
  let previous: { at: number; busy: number; total: number } | null = null;
  let usedPercent: number | null = null;
  const readDisk = async () => {
    try { return await disk(deps.diskPath); } catch { return null; }
  };
  return async () => {
    const at = now();
    const cores = readCpus();
    let busy = 0, total = 0;
    for (const core of cores) for (const [name, ms] of Object.entries(core.times)) {
      total += ms;
      if (name !== "idle") busy += ms;
    }
    const sample = { at, busy, total };
    if (!previous || total < previous.total) {
      // The first read, or counters that started over (the machine slept and lost them): nothing to compare yet.
      previous = sample;
      usedPercent = null;
    } else if (at - previous.at >= CPU_GAP_MS && total > previous.total) {
      usedPercent = Math.round(Math.min(100, Math.max(0, (100 * (busy - previous.busy)) / (total - previous.total))));
      previous = sample;
    }
    const cpu = { cores: cores.length, usedPercent };
    const [memory, diskReading] = await Promise.all([readMemory(), readDisk()]);
    return { memory, cpu, disk: diskReading, at };
  };
}
