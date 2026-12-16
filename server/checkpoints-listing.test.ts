import { mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { MAX_UNTRACKED_FILE_BYTES } from "./checkpoints-excludes.ts";
import { CHECKPOINTS_DIR, release, snapshot } from "./checkpoints.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const hooks = vi.hoisted(() => ({ mode: "large", checked: 0, listings: 0, onListing: null as null | (() => void) }));
const paddingPath = Array.from({ length: 12 }, () => "x".repeat(249)).join("/");

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const lstatSync: typeof actual.lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    if (String(args[0]).endsWith("x".repeat(249))) hooks.checked += 1;
    return actual.lstatSync(...args);
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawn = ((...args: Parameters<typeof actual.spawn>) => {
    const command = args[1] as string[];
    if (args[0] !== "git" || command.length !== 4 || command[0] !== "ls-files" || !command.includes("--others")) return actual.spawn(...args);
    hooks.listings += 1;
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
    ` : hooks.mode === "held" ? "setInterval(() => {}, 1000)" : hooks.mode === "truncated" ? 'process.stdout.write("unfinished")'
      : 'process.stdout.write("source.txt\\0"); process.exitCode = 1';
    const child = actual.spawn(process.execPath, ["-e", script, ...command], args[2]);
    if (hooks.onListing) queueMicrotask(hooks.onListing);
    return child;
  }) as typeof actual.spawn;
  return { ...actual, spawn };
});

const scratch: string[] = [];
afterAll(async () => { for (const cwd of scratch) await removeTempDir(cwd); });
afterEach(() => { hooks.mode = "large"; hooks.checked = 0; hooks.listings = 0; hooks.onListing = null; });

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
    expect(await snapshot(bot, cwd, "later")).toBe(first);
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
