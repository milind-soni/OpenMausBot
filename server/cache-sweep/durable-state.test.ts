// The cache-sweep counters survive a power loss: a save goes through the same fsync'd atomic write every other
// small file in the app uses (atomic.ts). A bare write + rename leaves a window where the counters are lost, and
// that window is what this pins down.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "../atomic.ts";
import { CACHE_SWEEP_STATE, saveCacheSweepState } from "./sweeper.ts";

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const state = (reason: string) => ({ cleared: { count: 1, bytes: 2, entries: 3, at: 4, reason }, emergency: { count: 0, bytes: 0, at: null }, lastSweep: null }) as never;

describe("the cache-sweep state file", () => {
  it("is written through the durable atomic save", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-cache-sweep-durable-"));
    dirs.push(dir);
    const save = vi.spyOn(atomic, "writeFileAtomic");
    await saveCacheSweepState(dir, state("r"), () => {});
    expect(save).toHaveBeenCalledTimes(1);
    const [path, text, options] = save.mock.calls[0]!;
    expect(path).toBe(join(dir, CACHE_SWEEP_STATE));
    expect(String(text)).toContain('"count":1');
    expect(options?.mode).toBe(0o600);
    expect(readFileSync(join(dir, CACHE_SWEEP_STATE), "utf8")).toContain('"count":1');
  });

  it("logs a failed save and keeps going", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-cache-sweep-durable-"));
    dirs.push(dir);
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("disk gone"); });
    const lines: string[] = [];
    await expect(saveCacheSweepState(dir, state("r"), (line) => lines.push(line))).resolves.toBeUndefined();
    expect(lines.join("\n")).toContain("could not save");
  });
});
