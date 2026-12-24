import { mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { MAX_UNTRACKED_FILE_BYTES } from "./checkpoints-excludes.ts";
import { CHECKPOINTS_DIR, diffWorkingTree, prime, release, snapshot } from "./checkpoints.ts";
import { isKept, keep, putBack } from "./checkpoints-keep.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const hooks = vi.hoisted(() => ({ mode: "large", target: "untracked", checked: 0, listings: 0, onListing: null as null | (() => void), onStat: null as null | ((path: string) => Promise<void>), active: 0, peak: 0, scanSpawned: false, scanTimeout: null as null | (() => void) }));
const paddingPath = Array.from({ length: 12 }, () => "x".repeat(249)).join("/");

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    if (String(args[0]).endsWith("x".repeat(249))) hooks.checked += 1;
    hooks.active += 1;
    hooks.peak = Math.max(hooks.peak, hooks.active);
    try {
      await hooks.onStat?.(String(args[0]));
      return await actual.lstat(...args);
    } finally { hooks.active -= 1; }
  }) as typeof actual.lstat;
  return { ...actual, lstat };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawn = ((...args: Parameters<typeof actual.spawn>) => {
    const command = args[1] as string[];
    const matches = hooks.target === "untracked" ? command.length === 4 && command.includes("--others") : command.length === 3 && command.includes("--cached");
    if (args[0] !== "git" || command[0] !== "ls-files" || !matches) return actual.spawn(...args);
    if (hooks.mode === "real") return actual.spawn(...args);
    hooks.listings += 1;
    hooks.scanSpawned = true;
    const script = hooks.mode === "large" ? `
      const { once } = require("node:events");
      const { execFileSync } = require("node:child_process");
      (async () => {
        const path = Array.from({ length: 12 }, () => "x".repeat(249)).join("/") + "\\0";
        for (let i = 0; i < 6000; i++) if (!process.stdout.write(path)) await once(process.stdout, "drain");
        const listing = execFileSync("git", process.argv.slice(1));
        for (let offset = 0; offset < listing.length; offset += 3) {
          if (!process.stdout.write(listing.subarray(offset, offset + 3))) await once(process.stdout, "drain");
        }
      })().catch(() => { process.exitCode = 1; });
    ` : hooks.mode === "metadata" ? 'process.stdout.write("source.txt\\0".repeat(20))' : hooks.mode === "held" ? "setInterval(() => {}, 1000)" : hooks.mode === "truncated" ? 'process.stdout.write("unfinished")'
      : 'process.stdout.write("source.txt\\0"); process.exitCode = 1';
    const child = actual.spawn(process.execPath, ["-e", script, ...command], args[2]);
    if (hooks.onListing) queueMicrotask(hooks.onListing);
    return child;
  }) as typeof actual.spawn;
  return { ...actual, spawn };
});

const scratch: string[] = [];
afterAll(async () => { for (const cwd of scratch) await removeTempDir(cwd); });
afterEach(() => { hooks.mode = "large"; hooks.target = "untracked"; hooks.checked = 0; hooks.listings = 0; hooks.onListing = null; hooks.onStat = null; hooks.active = 0; hooks.peak = 0; hooks.scanSpawned = false; hooks.scanTimeout = null; vi.restoreAllMocks(); });

function workspace() {
  const cwd = mkdtempSync(join(tmpdir(), "omb-listing-"));
  scratch.push(cwd);
  writeFileSync(join(cwd, "source.txt"), "source");
  const sparse = (name: string) => {
    writeFileSync(join(cwd, name), "");
    truncateSync(join(cwd, name), MAX_UNTRACKED_FILE_BYTES + 1);
  };
  return { cwd, bot: `listing-${scratch.length}`, sparse };
}

describe("streamed untracked paths", () => {
  it("checks entries beyond 16 MiB on first and later captures without disabling checkpoints", async () => {
    expect(Buffer.byteLength(paddingPath + "\0") * 6000).toBeGreaterThan(16 * 1024 * 1024);
    const { cwd, bot, sparse } = workspace();
    sparse("large-模型");
    const first = await snapshot(bot, cwd, "first");
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(hooks.checked).toBe(6000);
    sparse("later-模型");
    expect(await snapshot(bot, cwd, "later")).toMatch(/^[0-9a-f]{40}$/);
    expect(hooks.checked).toBeGreaterThanOrEqual(12000);
    expect(hooks.listings).toBeGreaterThanOrEqual(2);
    const entries = await import("node:fs/promises").then(({ readdir }) => readdir(join(CHECKPOINTS_DIR, bot)));
    const excludes = readFileSync(join(CHECKPOINTS_DIR, bot, entries[0]!, ".git/info/exclude"), "utf8");
    expect(excludes).toContain("/large-模型\n");
    expect(excludes).toContain("/later-模型\n");
    await release(bot, cwd, "drain");
  });

  it("cancels an active listing without disabling the next capture", async () => {
    const { cwd, bot } = workspace();
    const controller = new AbortController();
    hooks.mode = "held";
    hooks.onListing = () => controller.abort();
    expect(await snapshot(bot, cwd, "cancelled", controller.signal)).toBeNull();
    hooks.mode = "large";
    hooks.onListing = null;
    expect(await snapshot(bot, cwd, "after cancellation")).toMatch(/^[0-9a-f]{40}$/);
    await release(bot, cwd, "drain");
  });

  it.each(["snapshot", "prime", "diff", "putBack"])("keeps history usable after a scan timeout during %s", async (operation) => {
    const { cwd, bot } = workspace();
    hooks.mode = "large";
    const hash = await snapshot(bot, cwd, "saved");
    expect(await keep(bot, cwd, "saved", hash!)).toBe(true);
    const realTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
      if (hooks.scanSpawned && delay === 120_000) {
        hooks.scanSpawned = false;
        hooks.scanTimeout = callback;
      }
      return realTimeout(callback, delay);
    }) as typeof setTimeout);
    hooks.mode = "held";
    hooks.onListing = () => hooks.scanTimeout!();
    if (operation === "snapshot") for (let attempt = 0; attempt < 4; attempt++) expect(await snapshot(bot, cwd, "timeout")).toBeNull();
    if (operation === "prime") expect(await prime(bot, cwd)).toBe(false);
    if (operation === "diff") expect(await diffWorkingTree(bot, cwd, hash!)).toBeNull();
    if (operation === "putBack") expect(await putBack(bot, "saved", "undo", ["source.txt"])).toEqual({ ok: false, reason: "failed" });
    expect(await isKept(bot, "saved")).toBe(true);
    hooks.mode = "large";
    hooks.onListing = null;
    writeFileSync(join(cwd, "source.txt"), "edited");
    expect(await putBack(bot, "saved", "after-timeout", ["source.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("source");
    expect(await snapshot(bot, cwd, "recovered")).toMatch(/^[0-9a-f]{40}$/);
    await release(bot, cwd, "drain");
  });

  it.each(["abort", "timeout"])("responds to %s while async metadata is stalled, with at most four checks active", async (mode) => {
    const { cwd, bot } = workspace();
    const controller = new AbortController();
    let enter!: () => void, unblock!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const metadata = new Promise<void>((resolve) => { unblock = resolve; });
    const realTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
      if (hooks.scanSpawned && delay === 120_000) {
        hooks.scanSpawned = false;
        hooks.scanTimeout = callback;
      }
      return realTimeout(callback, delay);
    }) as typeof setTimeout);
    hooks.onStat = () => { enter(); return metadata; };
    hooks.mode = "metadata";
    const capture = snapshot(bot, cwd, "stalled", controller.signal);
    await entered;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(hooks.peak).toBe(4);
    if (mode === "abort") controller.abort();
    else hooks.scanTimeout!();
    expect(await capture).toBeNull();
    expect(hooks.active).toBe(4);
    hooks.onStat = null;
    unblock();
    expect(await snapshot(bot, cwd, "recovered")).toMatch(/^[0-9a-f]{40}$/);
    await release(bot, cwd, "drain");
  });

  it.each(["truncated", "failed"])("rejects a %s listing instead of skipping size checks", async (mode) => {
    const { cwd, bot, sparse } = workspace();
    sparse("large");
    hooks.mode = mode;
    expect(await snapshot(bot, cwd, mode)).toBeNull();
    hooks.mode = "large";
    expect(await snapshot(bot, cwd, "retry")).toMatch(/^[0-9a-f]{40}$/);
    await release(bot, cwd, "drain");
  });
});


describe("scan failure isolation", () => {
  it.each(["snapshot", "prime", "diff", "putBack"].map((operation) => ({ operation, failure: "abort" })))("recovers from $failure in $operation without losing kept history", async ({ operation, failure }) => {
    hooks.mode = "real";
    const { cwd, bot, sparse } = workspace();
    const hash = await snapshot(bot, cwd, "saved");
    expect(await keep(bot, cwd, "saved", hash!)).toBe(true);
    sparse("new-large");
    const controller = new AbortController();
    hooks.onStat = async () => {
      if (failure === "abort") controller.abort();
      throw Object.assign(new Error("metadata unavailable"), { code: "EACCES" });
    };
    if (operation === "snapshot") for (let attempt = 0; attempt < 4; attempt++) expect(await snapshot(bot, cwd, "failed", controller.signal)).toBeNull();
    if (operation === "prime") expect(await prime(bot, cwd, controller.signal)).toBe(false);
    if (operation === "diff") expect(await diffWorkingTree(bot, cwd, hash!, controller.signal)).toBeNull();
    if (operation === "putBack") expect(await putBack(bot, "saved", "undo", ["source.txt"], { signal: controller.signal })).toEqual({ ok: false, reason: "failed" });
    hooks.onStat = null;
    expect(await isKept(bot, "saved")).toBe(true);
    writeFileSync(join(cwd, "source.txt"), "edited");
    expect(await putBack(bot, "saved", "recovered", ["source.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("source");
    expect(await snapshot(bot, cwd, "recovered")).toMatch(/^[0-9a-f]{40}$/);
    await release(bot, cwd, "drain");
  });

  it("takes the checkpoint when one path's size cannot be read", async () => {
    hooks.mode = "real";
    const { cwd, bot, sparse } = workspace();
    const hash = await snapshot(bot, cwd, "saved");
    expect(await keep(bot, cwd, "saved", hash!)).toBe(true);
    sparse("new-large");
    writeFileSync(join(cwd, "unreadable.txt"), "kept anyway");
    hooks.onStat = async (path) => {
      if (path.endsWith("unreadable.txt")) throw Object.assign(new Error("metadata unavailable"), { code: "EACCES" });
    };
    const next = await snapshot(bot, cwd, "one unreadable path");
    expect(next).toMatch(/^[0-9a-f]{40}$/);
    expect(next).not.toBe(hash);
    writeFileSync(join(cwd, "source.txt"), "edited");
    expect(await diffWorkingTree(bot, cwd, hash!)).toEqual({ changed: ["source.txt"], added: ["unreadable.txt"], deleted: [], truncated: 1 });
    expect(await putBack(bot, "saved", "undo", ["source.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("source");
    hooks.onStat = null;
    await release(bot, cwd, "drain");
  });

  it("handles rejected metadata after cancellation without an unhandled rejection", async () => {
    hooks.mode = "metadata";
    const { cwd, bot } = workspace();
    const controller = new AbortController();
    let enter!: () => void, reject!: (error: Error) => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const metadata = new Promise<void>((_, rejectPromise) => { reject = rejectPromise; });
    hooks.onStat = () => { enter(); return metadata; };
    const capture = snapshot(bot, cwd, "cancelled metadata", controller.signal);
    await entered;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(hooks.active).toBe(4);
    controller.abort();
    expect(await capture).toBeNull();
    hooks.onStat = null;
    reject(new Error("late metadata rejection"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    hooks.mode = "real";
    expect(await snapshot(bot, cwd, "after late rejection")).toMatch(/^[0-9a-f]{40}$/);
    await release(bot, cwd, "drain");
  });
});


it.each(["snapshot", "prime", "diff", "putBack"])("keeps history usable when staged omission verification times out during %s", async (operation) => {
  hooks.mode = "real";
  const { cwd, bot, sparse } = workspace();
  sparse("omitted");
  const hash = await snapshot(bot, cwd, "saved");
  expect(await keep(bot, cwd, "saved", hash!)).toBe(true);
  const realTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
    if (hooks.scanSpawned && delay === 120_000) {
      hooks.scanSpawned = false;
      hooks.scanTimeout = callback;
    }
    return realTimeout(callback, delay);
  }) as typeof setTimeout);
  hooks.target = "staged";
  hooks.mode = "held";
  hooks.onListing = () => hooks.scanTimeout!();
  if (operation === "snapshot") for (let attempt = 0; attempt < 4; attempt++) expect(await snapshot(bot, cwd, "timeout")).toBeNull();
  if (operation === "prime") expect(await prime(bot, cwd)).toBe(false);
  if (operation === "diff") expect(await diffWorkingTree(bot, cwd, hash!)).toBeNull();
  if (operation === "putBack") expect(await putBack(bot, "saved", "undo", ["source.txt"])).toEqual({ ok: false, reason: "failed" });
  hooks.mode = "real";
  hooks.onListing = null;
  expect(await isKept(bot, "saved")).toBe(true);
  writeFileSync(join(cwd, "source.txt"), "edited");
  expect(await putBack(bot, "saved", "recovered", ["source.txt"])).toEqual({ ok: true });
  expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("source");
  expect(await snapshot(bot, cwd, "recovered")).toMatch(/^[0-9a-f]{40}$/);
  await release(bot, cwd, "drain");
});
