import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { personKey } from "./person-key.ts";
import { closedKey, entriesLost, ThreadStarters } from "./thread-starters.ts";

const ana = personKey({ id: "", email: "ana@acme.test" });
const bob = personKey({ id: "", email: "bob@acme.test" });
let dir = "";

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "thread-starters-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it("keeps the oldest conversation's person however many there are, also after a restart", () => {
  const file = join(dir, "thread-starters.json");
  writeFileSync(file, JSON.stringify(Object.fromEntries(Array.from({ length: 50_000 }, (_, n) => [`t${n}`, ana]))));
  const starters = new ThreadStarters(file);
  starters.set("newest", bob);
  for (const kept of [starters, new ThreadStarters(file)]) {
    expect(kept.get("t0")).toBe(ana);
    expect(kept.get("newest")).toBe(bob);
    expect(kept.threadsOf(ana, Infinity)).toHaveLength(50_000);
  }
});

describe("what is opened while a start waits", () => {
  const COMPLETE = { "owners-complete": closedKey("owners-complete") };
  let file = "", kept = "";
  beforeEach(() => { file = join(dir, "thread-starters.json"); kept = `${file}.waiting`; });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  const wait = (opened: Record<string, string>) => {
    const starters = new ThreadStarters(file, { hold: true });
    for (const [threadId, person] of Object.entries(opened)) starters.set(threadId, person);
    return starters;
  };

  it.each([
    ["is put back", JSON.stringify({ old: ana })],
    ["is put back, complete", JSON.stringify({ ...COMPLETE, old: ana })],
    ["still can't be read", "{ broken"],
    ["is gone", null],
  ])("is kept beside the file, and taken in when the file %s", (_how, then) => {
    writeFileSync(file, "{ broken");
    wait({ since: bob });
    expect(readFileSync(file, "utf8"), "as it was found").toBe("{ broken");
    if (process.platform !== "win32") expect(statSync(kept).mode & 0o777).toBe(0o600);
    if (then === null) rmSync(file); else writeFileSync(file, then);
    const next = new ThreadStarters(file, { hold: true });
    expect(next.get("since")).toBe(bob);
    expect(existsSync(kept), "until the file has it").toBe(true);
    expect(next.settle([])).toBe(true);
    expect(read(file)).toMatchObject({ ...COMPLETE, since: bob });
    expect(existsSync(kept)).toBe(false);
  });

  it("is kept through several waits", () => {
    writeFileSync(file, "{ broken");
    wait({ first: ana });
    wait({ second: bob });
    expect(read(kept)).toEqual({ first: ana, second: bob });
    json(file, { old: ana });
    expect(new ThreadStarters(file, { hold: true }).settle([])).toBe(true);
    expect(read(file)).toEqual({ ...COMPLETE, old: ana, first: ana, second: bob });
  });

  it("changes nothing when it is read again after a stop before it was removed, and gives way to a real owner on record", () => {
    json(file, { ...COMPLETE, moved: ana, closed: closedKey("closed"), since: bob });
    json(kept, { moved: bob, closed: bob, since: bob });
    expect(new ThreadStarters(file, { hold: true }).settle([])).toBe(true);
    expect(read(file)).toEqual({ ...COMPLETE, moved: ana, closed: bob, since: bob });
    expect(existsSync(kept)).toBe(false);
  });

  it("stays on disk while the file can't be saved", () => {
    json(kept, { since: bob });
    mkdirSync(file);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(new ThreadStarters(file, { hold: true }).settle([])).toBe(false);
    expect(read(kept)).toEqual({ since: bob });
  });

  it("counts as entries lost when it can't be read, and is not written over before a start has decided", () => {
    json(file, { ...COMPLETE, old: ana });
    writeFileSync(kept, "{ broken");
    const next = wait({ later: bob });
    expect(entriesLost(next.read, true)).toBe(true);
    expect(next.uncopied).toBe(false);
    expect(readFileSync(kept, "utf8")).toBe("{ broken");
    expect(next.settle([["since", closedKey("since")]])).toBe(true);
    expect(read(file)).toEqual({ ...COMPLETE, old: ana, later: bob, since: closedKey("since") });
    expect(readdirSync(dir).filter((name) => name.startsWith("thread-starters.json.waiting"))).toEqual([expect.stringContaining(".waiting.unreadable-")]);
  });

  it("is saved a little later when it can't be saved at once, and the log says so", () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(file, "{ broken");
    const starters = new ThreadStarters(file, { hold: true });
    mkdirSync(kept);
    starters.set("since", bob);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(kept));
    rmSync(kept, { recursive: true });
    vi.advanceTimersByTime(5_000);
    expect(read(kept)).toEqual({ since: bob });
  });
});
