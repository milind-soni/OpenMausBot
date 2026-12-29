// This machine's memory, CPU and disk for the window rail's ring (src/components/RailUsage.tsx): the whole machine's, never a
// cgroup's, because it is the computer the person is looking at. Memory counts as used what the OS cannot hand out at once:
// on macOS `os.freemem()` is only the pages nobody holds, a few hundred MB on any busy Mac, so `vm_stat`'s inactive and
// speculative pages count as free there, and Linux reads MemAvailable. CPU is the share of all cores' time that was busy between
// two reads at least CPU_GAP_MS apart, so the figure is an average since the last read far enough back, no timer runs while
// nobody looks, and it is null until there was a second read. The disk is the volume that holds `diskPath`.
import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";

import { readMachineMemory } from "./memory-pressure.ts";

/** Two reads closer together than this say nothing about the time between them: the second keeps the first's figure. */
export const CPU_GAP_MS = 250;

export interface SystemResources {
  memory: { totalBytes: number; freeBytes: number };
  cpu: { cores: number; usedPercent: number | null };
  /** Null where the volume could not be read. */
  disk: { totalBytes: number; freeBytes: number } | null;
  /** Epoch ms of the reading. */
  at: number;
}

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
  // Linux's MemFree leaves out the file cache the OS drops when an app asks; MemAvailable is what an app can get.
  const host = readMachineMemory();
  return host ? { totalBytes: host.totalBytes, freeBytes: host.availableBytes } : plain();
}

const volume = async (path: string): Promise<SystemResources["disk"]> => {
  try {
    const stats = await statfs(path);
    return { totalBytes: Number(stats.blocks) * Number(stats.bsize), freeBytes: Number(stats.bavail) * Number(stats.bsize) };
  } catch {
    return null;
  }
};

export function createSystemResources(deps: SystemResourcesDeps): () => Promise<SystemResources> {
  const readMemory = deps.memory ?? machineMemory, readCpus = deps.cpus ?? cpus, disk = deps.disk ?? volume, now = deps.now ?? Date.now;
  let previous: { at: number; busy: number; total: number } | null = null;
  let usedPercent: number | null = null;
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
    const [memory, storage] = await Promise.all([readMemory(), disk(deps.diskPath)]);
    return { memory, cpu, disk: storage, at };
  };
}
