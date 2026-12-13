import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";
import { ThreadStarters } from "./thread-starters.ts";

const PERSON = "p_aaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "p_bbbbbbbbbbbbbbbbbbbbbb";
const dirs: string[] = [];
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-starters-")); dirs.push(dir); return dir; };

afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

describe("ThreadStarters", () => {
  it("records an owner only once it is on disk, so a refused thread leaves no mapping behind", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tempDir(), file = join(dir, "later", "starters.json");
    const starters = new ThreadStarters(file);
    expect(starters.set("thread-1", PERSON)).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(starters.get("thread-1")).toBeUndefined();
    expect(starters.threadsOf(PERSON, 10)).toEqual([]);
    mkdirSync(join(dir, "later"));
    expect(starters.set("thread-2", PERSON)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ "thread-2": PERSON });
    expect(starters.get("thread-1")).toBeUndefined();
    expect(starters.threadsOf(PERSON, 10)).toEqual(["thread-2"]);
    warn.mockRestore();
  });

  it("keeps the person a thread was first opened for, and reads it back from disk", () => {
    const dir = tempDir(), file = join(dir, "starters.json");
    const starters = new ThreadStarters(file);
    expect(starters.set("thread-1", PERSON)).toBe(true);
    expect(starters.set("thread-1", OTHER)).toBe(true);
    expect(starters.set("thread-1", "nobody")).toBe(false);
    expect(starters.get("thread-1")).toBe(PERSON);
    expect(new ThreadStarters(file).get("thread-1")).toBe(PERSON);
  });
});
