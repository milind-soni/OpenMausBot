import { describe, expect, it } from "vitest";

import { parseMachineMemory, readHostMemory } from "./memory-pressure.ts";
import { requiredScope, serviceAllowed } from "./request-auth.ts";
import { CPU_GAP_MS, createSystemResources, vmStatFreeBytes, type SystemResources } from "./system-resources.ts";
import { createPerfDiagnosticsRoutes, SYSTEM_PATH } from "./routes/perf-diagnostics.ts";
import { PASS, type RouteContext } from "./routes/table.ts";

const GB = 1024 ** 3;
/** One core's time so far: `idle` ms idle, the rest split between user and system time. */
const core = (idle: number, busy: number) => ({ times: { user: busy * 0.75, nice: 0, sys: busy * 0.25, idle, irq: 0 } });
const twoCores = (idle: number, busy: number) => [core(idle, busy), core(idle, busy)];

describe("reading this machine's resources", () => {
  it("reads memory and disk as they are, and CPU as the busy share of the time between two reads a moment apart", async () => {
    let clock = 0, cores = twoCores(900, 100);
    const read = createSystemResources({ diskPath: "/data", now: () => clock, cpus: () => cores,
      memory: () => ({ totalBytes: 48 * GB, freeBytes: 4.4 * GB }), disk: () => ({ totalBytes: 994.6 * GB, freeBytes: 12.9 * GB }) });
    const memory = { totalBytes: 48 * GB, freeBytes: 4.4 * GB }, disk = { totalBytes: 994.6 * GB, freeBytes: 12.9 * GB };
    expect(await read(), "nothing to compare a first read with").toEqual({ memory, cpu: { cores: 2, usedPercent: null }, disk, at: 0 });

    clock = 100; cores = twoCores(925, 125);
    expect((await read()).cpu, `a read under ${CPU_GAP_MS} ms after the last one keeps the figure and the sample it compares with`).toEqual({ cores: 2, usedPercent: null });

    clock = CPU_GAP_MS; cores = twoCores(950, 150);
    expect((await read()).cpu.usedPercent, "measured from the read at 0: half of the time since was busy").toBe(50);

    clock = 10_000; cores = twoCores(1000, 300);
    expect((await read()).cpu.usedPercent).toBe(75);

    clock = 10_100; cores = twoCores(100, 10);
    expect((await read()).cpu, "counters that started over are not compared with the ones before").toEqual({ cores: 2, usedPercent: null });

    clock = 10_500; cores = twoCores(150, 40);
    expect((await read()).cpu.usedPercent, "rounded to a whole percent").toBe(38);
  });

  it("waits for two valid CPU samples after an empty read", async () => {
    let clock = 0, cores = twoCores(100, 900);
    const read = createSystemResources({ diskPath: "/data", now: () => clock, cpus: () => cores,
      memory: () => ({ totalBytes: GB, freeBytes: GB }), disk: () => null });
    await read();
    clock += CPU_GAP_MS; cores = [];
    expect((await read()).cpu).toEqual({ cores: 0, usedPercent: null });
    clock += CPU_GAP_MS; cores = twoCores(200, 900);
    expect((await read()).cpu).toEqual({ cores: 2, usedPercent: null });
    clock += CPU_GAP_MS; cores = twoCores(300, 900);
    expect((await read()).cpu.usedPercent).toBe(0);
  });

  it("keeps the first CPU reading empty even if a later reading completes first", async () => {
    let clock = 0;
    const memory = { totalBytes: 2 * GB, freeBytes: GB };
    let finish!: (value: typeof memory) => void;
    const pending = new Promise<typeof memory>((resolve) => { finish = resolve; });
    const read = createSystemResources({ diskPath: "/data", now: () => clock, cpus: () => twoCores(clock, 3 * clock),
      memory: () => clock ? memory : pending, disk: async () => memory });
    const first = read();
    clock = CPU_GAP_MS;
    expect(await read()).toMatchObject({ at: clock, cpu: { usedPercent: 75 }, disk: memory });
    finish(memory);
    expect(await first).toMatchObject({ at: 0, cpu: { usedPercent: null } });
  });

  it("reports Linux machine memory while pressure monitoring still observes the process limit", () => {
    const meminfo = "MemTotal: 16777216 kB\nMemAvailable: 12582912 kB\n";
    const files: Record<string, string> = { "/proc/meminfo": meminfo, "/sys/fs/cgroup/memory.max": String(4 * GB), "/sys/fs/cgroup/memory.current": String(3.5 * GB) };
    expect(parseMachineMemory(meminfo)).toMatchObject({ totalBytes: 16 * GB, availableBytes: 12 * GB });
    expect(parseMachineMemory("MemTotal: 1 kB")).toBeNull();
    expect(readHostMemory((path) => files[path] ?? "")).toMatchObject({ totalBytes: 4 * GB, availableBytes: 0.5 * GB });
  });

  it("keeps memory and CPU when the asynchronous volume check fails", async () => {
    const memory = { totalBytes: GB, freeBytes: 0 };
    const read = createSystemResources({ diskPath: "/gone", cpus: () => [core(1, 1)], memory: () => memory,
      disk: async () => { throw new Error("unmounted"); } });
    expect(await read()).toMatchObject({ memory, cpu: { cores: 1 }, disk: null });
  });

  it("counts a Mac's free, inactive and speculative pages as the memory it can hand out, by the page size vm_stat names", () => {
    const vmStat = ["Mach Virtual Memory Statistics: (page size of 16384 bytes)", "Pages free:                                    10160.", "Pages active:                                1046852.",
      "Pages purgeable:                                3702.", "Pages inactive:                              1041091.", "Pages speculative:                              3488.", "Pages wired down:                             273732."].join("\n");
    expect(vmStatFreeBytes(vmStat)).toBe((10160 + 1041091 + 3488) * 16384);
    expect(vmStatFreeBytes("Pages free: 4096.\nPages active: 10."), "a page count that is not there is no reading").toBeNull();
    expect(vmStatFreeBytes("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10160."), "the same page twice over").toBeNull();
  });

  it("says null for a CPU it cannot read and for a disk whose volume it cannot read", async () => {
    const read = createSystemResources({ diskPath: "/gone", cpus: () => [], disk: () => null, memory: () => ({ totalBytes: 2 * GB, freeBytes: GB }) });
    expect(await read()).toEqual({ memory: { totalBytes: 2 * GB, freeBytes: GB }, cpu: { cores: 0, usedPercent: null }, disk: null, at: expect.any(Number) });
  });
});

describe("GET /api/diagnostics/system", () => {
  const reading: SystemResources = { memory: { totalBytes: 48 * GB, freeBytes: 4.4 * GB }, cpu: { cores: 18, usedPercent: 5 }, disk: { totalBytes: 994.6 * GB, freeBytes: 12.9 * GB }, at: 1_769_000_000_000 };
  const call = async (path: string, method: string, system?: () => SystemResources) => {
    const sent: Array<{ status: number; body: unknown }> = [];
    const headers: Record<string, string> = {};
    const context = { path, method, res: { setHeader: (name: string, value: string) => { headers[name] = value; } },
      json: (_res: unknown, status: number, body: unknown) => { sent.push({ status, body }); } } as unknown as RouteContext;
    const result = await createPerfDiagnosticsRoutes({ text: () => "", ...(system ? { system } : {}) })(context);
    return { result, sent, headers };
  };

  it("is for the owner or an admin only, never a bot's shell", () => {
    expect(requiredScope("GET", SYSTEM_PATH)).toBe("admin");
    expect(serviceAllowed("GET", SYSTEM_PATH)).toBe(false);
  });

  it("answers with the reading's numbers only, null where the server reads none, and passes on what is not its own", async () => {
    const extra = { ...reading, note: "x", memory: { ...reading.memory, swap: 1 }, disk: { ...reading.disk!, files: 9 } } as SystemResources;
    const answered = await call(SYSTEM_PATH, "GET", () => extra);
    expect(answered.sent).toEqual([{ status: 200, body: reading }]);
    expect(answered.headers["cache-control"]).toBe("no-store");
    expect((await call(SYSTEM_PATH, "GET")).sent).toEqual([{ status: 200, body: null }]);
    expect((await call(SYSTEM_PATH, "POST", () => reading)).result).toBe(PASS);
    expect((await call("/api/diagnostics/other", "GET", () => reading)).result).toBe(PASS);
  });
});
