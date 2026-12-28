import { describe, expect, it } from "vitest";

import { requiredScope, serviceAllowed } from "./request-auth.ts";
import { MemoryPressureWatch, pressureHolds, readHostMemory } from "./memory-pressure.ts";
import { createPerfDiagnosticsRoutes, MEMORY_PRESSURE_PATH, type MemoryPressureView } from "./routes/perf-diagnostics.ts";
import { PASS, type RouteContext } from "./routes/table.ts";

const GB = 1024 ** 3;
const files = (map: Record<string, string>) => (path: string) => { if (path in map) return map[path]!; throw new Error("ENOENT"); };

describe("reading memory pressure", () => {
  it("reads some and full avg10, the container's own where it has them, else the machine's marked as such", () => {
    const host = { "/proc/meminfo": "MemTotal:       8388608 kB\nMemAvailable:   7340032 kB\n", "/proc/pressure/memory": "some avg10=90.00 avg60=0 avg300=0 total=1\nfull avg10=80.00 avg60=0 avg300=0 total=1\n" };
    expect(readHostMemory(files(host))).toMatchObject({ someStall10: 90, fullStall10: 80 });
    const container = { ...host, "/sys/fs/cgroup/memory.max": String(4 * GB), "/sys/fs/cgroup/memory.current": String(GB) };
    expect(readHostMemory(files(container))).toMatchObject({ someStall10: 90, fullStall10: 80, stallScope: "host" });
    const own = { ...container, "/sys/fs/cgroup/memory.pressure": "some avg10=4.00 avg60=0 avg300=0 total=1\nfull avg10=2.00 avg60=0 avg300=0 total=1\n" };
    const read = readHostMemory(files(own));
    expect(read).toMatchObject({ someStall10: 4, fullStall10: 2 });
    expect(read).not.toHaveProperty("stallScope");
  });

  it("holds at some 50 or full 20, and lets go only once both are under half of that", () => {
    expect(pressureHolds(false, { someStall10: 49, fullStall10: 19 })).toBe(false);
    expect(pressureHolds(false, { someStall10: 50, fullStall10: 0 })).toBe(true);
    expect(pressureHolds(false, { someStall10: 0, fullStall10: 20 })).toBe(true);
    expect(pressureHolds(true, { someStall10: 25, fullStall10: 0 })).toBe(true);
    expect(pressureHolds(true, { someStall10: 0, fullStall10: 10 })).toBe(true);
    expect(pressureHolds(true, { someStall10: 24, fullStall10: 9 })).toBe(false);
    expect(pressureHolds(false, { someStall10: 100, fullStall10: 100, stallScope: "host" })).toBe(false);
    expect(pressureHolds(false, { someStall10: null, fullStall10: null })).toBe(false);
  });
});

describe("the pressure watch", () => {
  it("logs once as it takes hold and once as it lets go, and keeps counts since start", () => {
    let clock = 0;
    const logs: string[] = [];
    const watch = new MemoryPressureWatch({ now: () => clock, log: (line) => logs.push(line) });
    const reading = (some: number, full: number) => ({ totalBytes: 2 * GB, availableBytes: GB, swapFreeBytes: 0, oomKills: 0, someStall10: some, fullStall10: full });
    expect(watch.report()).toEqual({ some10: null, full10: null, scope: "none", held: false, heldForMs: 0, since: { held: 0, heldMs: 0, wouldWait: 0 } });
    expect(watch.look(reading(60, 0))).toBe(true);
    expect(watch.look(reading(70, 5))).toBe(true);
    watch.wouldHaveWaited();
    watch.wouldHaveWaited();
    clock += 5_000;
    expect(watch.look(reading(10, 1))).toBe(false);
    expect(watch.look(null)).toBe(false);
    expect(logs).toEqual([
      "pressure high (some 60%, full 0% of the last 10s); new engines still start (report only)",
      "pressure eased after 5s (some 10%, full 1% of the last 10s); 2 new engines started meanwhile beside other work",
    ]);
    expect(watch.report()).toEqual({ some10: 10, full10: 1, scope: "own", held: false, heldForMs: 0, since: { held: 1, heldMs: 5_000, wouldWait: 2 } });
  });
});

describe("GET /api/diagnostics/memory-pressure", () => {
  const view: MemoryPressureView = {
    turns: { running: 3, queued: 1, longestWaitMs: 1500 },
    pressure: { some10: 55, full10: 12, scope: "own", held: true, heldForMs: 4000, idleEngines: 2, since: { held: 1, heldMs: 4000, wouldWait: 1 } },
  };
  const call = async (path: string, method: string, memoryPressure?: () => MemoryPressureView | null) => {
    const sent: Array<{ status: number; body: unknown }> = [];
    const headers: Record<string, string> = {};
    const context = { path, method, res: { setHeader: (name: string, value: string) => { headers[name] = value; } },
      json: (_res: unknown, status: number, body: unknown) => { sent.push({ status, body }); } } as unknown as RouteContext;
    const result = await createPerfDiagnosticsRoutes({ text: () => "", ...(memoryPressure ? { memoryPressure } : {}) })(context);
    return { result, sent, headers };
  };

  it("is for the owner or an admin only, never a bot's shell", () => {
    expect(requiredScope("GET", MEMORY_PRESSURE_PATH)).toBe("admin");
    expect(serviceAllowed("GET", MEMORY_PRESSURE_PATH)).toBe(false);
  });

  it("answers with the turns and the pressure, numbers only, and null where turns never wait for room", async () => {
    const extra = { ...view, turns: { ...view.turns, most: 4, secret: "x" } } as MemoryPressureView;
    const answered = await call(MEMORY_PRESSURE_PATH, "GET", () => extra);
    expect(answered.sent).toEqual([{ status: 200, body: view }]);
    expect(answered.headers["cache-control"]).toBe("no-store");
    expect((await call(MEMORY_PRESSURE_PATH, "GET", () => null)).sent).toEqual([{ status: 200, body: { turns: null, pressure: null } }]);
    expect((await call(MEMORY_PRESSURE_PATH, "GET")).sent).toEqual([{ status: 200, body: { turns: null, pressure: null } }]);
    expect((await call(MEMORY_PRESSURE_PATH, "POST", () => view)).result).toBe(PASS);
  });
});
