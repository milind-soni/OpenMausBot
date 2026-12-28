import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { diagnoseWalk } from "./diagnose-walk.ts";
import { MOVE_NUL_MAX_FILES, MOVE_NUL_MAX_FILE_BYTES, MOVE_WINDOW_MAX_AGE_MS, MOVE_WINDOW_MAX_MS, MOVE_WINDOW_MIN_MS, moveDamageTally, moveKind, nodeReadHeadNul, parseMoveWindow } from "./move-damage.ts";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-move-damage-")); folders.push(dir); return dir; };
const NOW = 1_800_000_000_000, HOUR = 3_600_000;
const allFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? allFiles(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : []));

describe("the move window", () => {
  it("takes only a window in the past, a minute to a day long and at most 400 days old; none when neither end is given", () => {
    expect(parseMoveWindow(null, null, NOW)).toBeNull();
    expect(parseMoveWindow(String(NOW - 2 * HOUR), String(NOW - HOUR), NOW)).toEqual({ since: NOW - 2 * HOUR, until: NOW - HOUR });
    for (const [since, until] of [
      [String(NOW - HOUR), null], [null, String(NOW - HOUR)],
      [String(NOW - HOUR), String(NOW - 2 * HOUR)], [String(NOW - HOUR), String(NOW - HOUR)],
      [String(NOW - HOUR), String(NOW + 1)],
      // Narrower than a minute: counts that would describe one file.
      [String(NOW - HOUR), String(NOW - HOUR + MOVE_WINDOW_MIN_MS - 1)], [String(NOW - HOUR), String(NOW - HOUR + 1)],
      [String(NOW - MOVE_WINDOW_MAX_MS - HOUR - 1), String(NOW - HOUR)],
      [String(NOW - MOVE_WINDOW_MAX_AGE_MS - 1), String(NOW - MOVE_WINDOW_MAX_AGE_MS + HOUR)],
      ["-1", String(NOW)], ["1e12", String(NOW)], [`${NOW - HOUR}.5`, String(NOW)], ["9".repeat(16), String(NOW)], ["", String(NOW)],
    ] as const) expect(parseMoveWindow(since, until, NOW), `${since}..${until}`).toBe("invalid");
  });

  it("knows a file's kind by its name's ending alone", () => {
    // A database's -wal, -shm and -journal are often empty by design, so they are `other`, never `sqlite`.
    expect(["data-format.json", "messages.db", "runtime.db-wal", "runtime.db-shm", "x.sqlite3", "thread.jsonl", "server.log", "notes.md", "a.CSV", "photo.png", "Makefile"].map(moveKind))
      .toEqual(["json", "sqlite", "other", "other", "sqlite", "log", "log", "text", "text", "other", "other"]);
  });

  it("reads at most its caps' worth of files for the NUL check, and never one the walk's budget no longer allows", async () => {
    let reads = 0;
    const tally = moveDamageTally({ since: 0, until: 10 }, async () => { reads += 1; return true; });
    for (let i = 0; i < MOVE_NUL_MAX_FILES + 10; i++) await tally.note(`/x/${i}`, `${i}.json`, { size: 100, ctimeMs: 5 }, () => true);
    await tally.note("/x/late", "late.json", { size: 100, ctimeMs: 11 }, () => true);
    await tally.note("/x/big", "big.json", { size: MOVE_NUL_MAX_FILE_BYTES + 1, ctimeMs: 5 }, () => true);
    expect(reads).toBe(MOVE_NUL_MAX_FILES);
    // The large one is past the cap too: counted as not read, never as clean.
    expect(tally.result(false)).toMatchObject({ inWindow: MOVE_NUL_MAX_FILES + 11, nulChecked: MOVE_NUL_MAX_FILES, nulSkipped: 11, nulFilled: { json: MOVE_NUL_MAX_FILES } });
    const spent = moveDamageTally({ since: 0, until: 10 }, async () => { reads += 1; return true; });
    await spent.note("/x/y", "y.db", { size: 10, ctimeMs: 1 }, () => false);
    expect(spent.result(true)).toMatchObject({ partial: true, inWindow: 1, nulChecked: 0, nulSkipped: 1 });
  });

  it("reads a large file's first 64 KB, counts an all-NUL head apart, and counts a file it could not read as not read, never as clean", async () => {
    const asked: number[] = [];
    const tally = moveDamageTally({ since: 0, until: 10 }, async (path, length) => { asked.push(length); return path === "/x/unreadable" ? null : path !== "/x/clean.db"; });
    await tally.note("/x/head.db", "head.db", { size: 10 * MOVE_NUL_MAX_FILE_BYTES, ctimeMs: 5 }, () => true);
    await tally.note("/x/clean.db", "clean.db", { size: 10 * MOVE_NUL_MAX_FILE_BYTES, ctimeMs: 5 }, () => true);
    await tally.note("/x/small.json", "small.json", { size: 50, ctimeMs: 5 }, () => true);
    await tally.note("/x/unreadable", "u.json", { size: 50, ctimeMs: 5 }, () => true);
    expect(asked).toEqual([MOVE_NUL_MAX_FILE_BYTES, MOVE_NUL_MAX_FILE_BYTES, 50, 50]);
    expect(tally.result(false)).toMatchObject({ inWindow: 4, nulChecked: 3, nulUnread: 1, nulSkipped: 0,
      nulHead: { json: 0, sqlite: 1, log: 0, text: 0, other: 0 }, nulFilled: { json: 1, sqlite: 0, log: 0, text: 0, other: 0 } });
  });

  it.skipIf(process.platform === "win32")("never waits on a FIFO or reads through a link, and says not read for a file it may not open", async () => {
    const dir = tempDir(), buffer = Buffer.alloc(MOVE_NUL_MAX_FILE_BYTES);
    expect(spawnSync("mkfifo", [join(dir, "pipe.json")]).status).toBe(0);
    expect(await nodeReadHeadNul(join(dir, "pipe.json"), 10, buffer)).toBeNull();
    writeFileSync(join(dir, "zeros.db"), Buffer.alloc(100));
    symlinkSync("zeros.db", join(dir, "link.db"));
    expect(await nodeReadHeadNul(join(dir, "link.db"), 100, buffer)).toBeNull();
    expect(await nodeReadHeadNul(join(dir, "zeros.db"), 100, buffer)).toBe(true);
    // Shorter now than the walk saw it: not read.
    expect(await nodeReadHeadNul(join(dir, "zeros.db"), 200, buffer)).toBeNull();
    writeFileSync(join(dir, "closed.json"), Buffer.alloc(100));
    chmodSync(join(dir, "closed.json"), 0o000);
    if (process.getuid?.() !== 0) expect(await nodeReadHeadNul(join(dir, "closed.json"), 100, buffer)).toBeNull();
  });
});

// The files a move unpacks keep their own times (tar restores each one's mtime), so only their ctime says when they reached this
// disk. Cloud homes are Linux; this needs a tar that restores times and a file system with ctime, as Linux and macOS have.
describe.skipIf(process.platform === "win32")("the diagnose walk with a move window, on a disk a tar restored", () => {
  it("counts the move's own files left empty or all NUL by kind, nothing else, and says no name", async () => {
    const source = tempDir(), home = tempDir(), data = join(home, ".openmausbot");
    mkdirSync(join(source, ".openmausbot", "bots", "Project Jane"), { recursive: true });
    const files: Array<[string, string | Buffer]> = [
      [".openmausbot/data-format.json", ""], // empty: a json file never is
      [".openmausbot/messages.db", Buffer.alloc(4096)], // the right length and all NUL
      [".openmausbot/bots.json", "{\"bots\":[]}\n"],
      [".openmausbot/bots/Project Jane/Tax return 2026 (final).md", "# notes\n"],
      [".openmausbot/bots/Project Jane/big.bin", Buffer.alloc(MOVE_NUL_MAX_FILE_BYTES + 1)], // larger than a read: its first 64 KB, all NUL
      [".omb-cloud-home.json", "{\"version\":1}\n"],
      ["jane.doe@example.com.txt", ""],
    ];
    for (const [path, body] of files) writeFileSync(join(source, path), body);
    const old = new Date(NOW - 400 * 24 * HOUR - HOUR);
    for (const path of allFiles(source)) utimesSync(path, old, old);
    symlinkSync("bots.json", join(source, ".openmausbot", "link.json"));
    const archive = join(tempDir(), "copy.tar");
    expect(spawnSync("tar", ["-C", source, "-cf", archive, "."]).status).toBe(0);
    const before = Date.now() - 1000;
    expect(spawnSync("tar", ["-C", home, "-xpf", archive]).status).toBe(0);
    const unpacked = allFiles(home);
    // tar restored each file's own old time; only its ctime is the move's.
    for (const path of unpacked) expect(lstatSync(path).mtimeMs).toBeLessThan(before - 300 * 24 * HOUR);
    const until = Math.max(...unpacked.map((path) => lstatSync(path).ctimeMs));
    // After the window: a file the home made, and one it changed (its ctime moves on), are not the move's.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    writeFileSync(join(data, "made-later.json"), "");
    chmodSync(join(home, "jane.doe@example.com.txt"), 0o600);
    const walk = await diagnoseWalk([{ path: home, scope: "home" }, { path: data, scope: "data" }], { moveWindow: { since: before, until } });
    expect(walk.moveDamage).toEqual({
      since: before, until, partial: false, inWindow: 6,
      empty: { json: 1, sqlite: 0, log: 0, text: 0, other: 0 },
      nulFilled: { json: 0, sqlite: 1, log: 0, text: 0, other: 0 },
      nulHead: { json: 0, sqlite: 0, log: 0, text: 0, other: 1 },
      nulChecked: 5, nulUnread: 0, nulSkipped: 0,
    });
    const text = JSON.stringify(walk);
    for (const name of ["Jane", "Tax return", "jane.doe", "data-format", "messages", "bots.json", "made-later"]) expect(text).not.toContain(name);
    // No window: the walk's answer is as it always was, with no move section at all.
    const plain = await diagnoseWalk([{ path: home, scope: "home" }, { path: data, scope: "data" }]);
    expect(plain).not.toHaveProperty("moveDamage");
    expect(Object.keys(plain).sort()).toEqual(["buckets", "entries", "incomplete", "stoppedBy", "tooDeep", "tookMs", "unreadable"]);
  });

  it("walks the data folder first with a window, so a budget spent on the rest still counts it, and says partial", async () => {
    const home = tempDir(), data = join(home, ".openmausbot"), before = Date.now() - 2000;
    mkdirSync(join(home, "node_modules", "pkg"), { recursive: true });
    for (let i = 0; i < 60; i++) writeFileSync(join(home, "node_modules", "pkg", `f${i}.js`), "x");
    mkdirSync(data);
    writeFileSync(join(data, "data-format.json"), "");
    const roots = [{ path: home, scope: "home" as const }, { path: data, scope: "data" as const }];
    const walk = await diagnoseWalk(roots, { maxEntries: 10, moveWindow: { since: before, until: Date.now() + 60_000 } });
    expect(walk).toMatchObject({ incomplete: true, stoppedBy: "entries", moveDamage: { partial: true, empty: { json: 1 } } });
    expect(await diagnoseWalk(roots, { maxEntries: 10 })).not.toHaveProperty("moveDamage");
  });
});
