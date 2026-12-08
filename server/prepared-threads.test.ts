import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createPreparedThreads, PREPARED_TTL_MS } from "./prepared-threads.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function world(file?: string) {
  let clock = 1_000;
  const said = new Set<string>(), busy = new Set<string>(), removed: Array<[string, string[]]> = [];
  const threads = createPreparedThreads({ file, blank: (threadId) => !said.has(threadId), busy: (_bot, threadId) => busy.has(threadId), remove: (botId, ids) => { removed.push([botId, ids]); }, now: () => clock });
  return { threads, said, busy, removed, advance: (ms: number) => { clock += ms; } };
}

describe("conversations made ahead of a blank chat's first message", () => {
  it("are kept out of the lists until they have a message or their blank chat lands in them", () => {
    const w = world();
    w.threads.add("bot", "t1");
    w.threads.add("bot", "t2");
    expect(w.threads.hidden("t1")).toBe(true);
    w.said.add("t1");
    expect(w.threads.hidden("t1")).toBe(false);
    expect(w.threads.land("t2")).toBe(true);
    expect(w.threads.hidden("t2")).toBe(false);
    expect(w.threads.land("t2")).toBe(false);
    expect(w.threads.hidden("other")).toBe(false);
  });

  it("goes when its blank chat closes unused, but never once a message reached it or a turn runs there", () => {
    const w = world();
    w.threads.add("bot", "t1");
    w.threads.add("bot", "t2");
    w.threads.add("bot", "t3");
    expect(w.threads.discard("someone-else", "t1")).toBe(false);
    expect(w.threads.discard("bot", "t1")).toBe(true);
    w.said.add("t2");
    w.threads.discard("bot", "t2");
    w.busy.add("t3");
    w.threads.discard("bot", "t3");
    expect(w.removed).toEqual([["bot", ["t1"]]]);
    expect(w.threads.has("t2")).toBe(false);
  });

  it("goes once it waited too long, and keeps at most a few at once", () => {
    const w = world();
    w.threads.add("bot", "old");
    w.advance(PREPARED_TTL_MS + 1);
    w.threads.add("bot", "new");
    w.threads.sweep();
    expect(w.removed).toEqual([["bot", ["old"]]]);
    for (let index = 0; index < 8; index += 1) w.threads.add("bot", `t${index}`);
    expect(w.removed.at(-1)).toEqual(["bot", ["new"]]);
  });

  it("removes at start every one a previous run left waiting", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-prepared-"));
    dirs.push(dir);
    const file = join(dir, "prepared-threads.json");
    const before = world(file);
    before.threads.add("bot", "left");
    before.threads.add("bot", "landed");
    before.threads.land("landed");
    const after = world(file);
    after.threads.restore();
    expect(after.removed).toEqual([["bot", ["left"]]]);
    const again = world(file);
    again.threads.restore();
    expect(again.removed).toEqual([]);
  });
});
