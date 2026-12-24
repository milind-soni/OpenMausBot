import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BUNDLED_THREAD_ROWS_FLAG, parseThreadRowsFlag, threadRowsFlagCachePath, ThreadRowsFlagStore } from "./thread-rows/flag.ts";
import { threadRowsEnvOff, threadRowsSwitch } from "./thread-rows-switch.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("the thread rows switch", () => {
  it("defaults to shadow in this stage, with no read mode", () => {
    expect(threadRowsSwitch({ env: {}, version: "0.1.197", remoteRowsOff: () => false })).toEqual({ mode: "shadow", source: "release default" });
    expect(threadRowsSwitch({ env: { OMB_THREAD_ROWS: "read" }, version: "0.1.197", remoteRowsOff: () => false }).mode).toBe("shadow");
  });
  it("the remote flag can only lower: it turns rows off for the versions it names, never on", () => {
    expect(threadRowsSwitch({ env: {}, version: "0.1.197", remoteRowsOff: (v) => v === "0.1.197" })).toEqual({ mode: "off", source: "remote flag" });
    expect(threadRowsSwitch({ env: {}, version: "0.1.198", remoteRowsOff: (v) => v === "0.1.197" }).mode).toBe("shadow");
    expect(threadRowsSwitch({ env: {}, version: "0.1.197", remoteRowsOff: () => { throw new Error("unreadable"); } }).mode, "a broken flag is no flag").toBe("shadow");
  });
  it("the environment is the local override, both ways", () => {
    expect(threadRowsSwitch({ env: { OMB_THREAD_ROWS: "off" }, version: "0.1.197", remoteRowsOff: () => false })).toEqual({ mode: "off", source: "environment" });
    expect(threadRowsSwitch({ env: { OMB_THREAD_ROWS: "shadow" }, version: "0.1.197", remoteRowsOff: () => true })).toEqual({ mode: "shadow", source: "environment" });
    // Off in the environment: the remote flag decides nothing, so a page's ask does not fetch it (routes/announcements.ts).
    expect([threadRowsEnvOff({ OMB_THREAD_ROWS: " OFF " }), threadRowsEnvOff({ OMB_THREAD_ROWS: "shadow" }), threadRowsEnvOff({})]).toEqual([true, false, false]);
  });
  it("reads the flag from its disk cache at start, without the network, and refuses a malformed copy", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-rows-flag-")); dirs.push(dataDir);
    const store = () => new ThreadRowsFlagStore({ dataDir, env: {}, fetch: (() => { throw new Error("no network in this test"); }) as never, log: () => {} });
    expect(store().rowsOff("0.1.197")).toBe(false);
    mkdirSync(join(dataDir, "providers", "announcements"), { recursive: true });
    writeFileSync(threadRowsFlagCachePath(dataDir), JSON.stringify({ fetchedAtMs: 1, feed: { updatedAt: "2026-12-06T00:00:00Z", rowsOff: ["0.1.197", "not a version", 5], flipHold: true } }));
    expect(store().rowsOff("0.1.197")).toBe(true);
    expect(store().rowsOff("0.1.198")).toBe(false);
    expect(parseThreadRowsFlag({ updatedAt: "x", rowsOff: [] })).toMatchObject({ ok: false });
    expect(parseThreadRowsFlag({ updatedAt: "2026-12-06T00:00:00Z", rowsOff: ["0.1.197", 5] })).toMatchObject({ ok: true, value: { rowsOff: ["0.1.197"], flipHold: false }, skipped: ["rowsOff entry 5"] });
    expect(BUNDLED_THREAD_ROWS_FLAG.rowsOff).toEqual([]);
  });
});

describe("the remote flag's own refresh", () => {
  it("asks within the first minute and then hourly, keeps the copy it has when an ask fails, and never holds the process", async () => {
    const { vi } = await import("vitest");
    const { startThreadRowsFlagRefresh, stopThreadRowsFlagRefresh } = await import("./thread-rows/flag.ts");
    vi.useFakeTimers();
    try {
      let asks = 0;
      const flag = { refresh: () => { asks++; return asks === 2 ? Promise.reject(new Error("offline")) : Promise.resolve(BUNDLED_THREAD_ROWS_FLAG); } } as unknown as ThreadRowsFlagStore;
      startThreadRowsFlagRefresh(() => flag, () => 0.5);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(asks).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(asks).toBe(1);
      await vi.advanceTimersByTimeAsync(55 * 60_000);
      expect(asks).toBe(1);
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(asks, "the second ask fails").toBe(2);
      await vi.advanceTimersByTimeAsync(61 * 60_000);
      expect(asks, "and the timer goes on after a failed ask").toBe(3);
      stopThreadRowsFlagRefresh();
      await vi.advanceTimersByTimeAsync(120 * 60_000);
      expect(asks).toBe(3);
    } finally {
      stopThreadRowsFlagRefresh();
      vi.useRealTimers();
    }
  });
});
