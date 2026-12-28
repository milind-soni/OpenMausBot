import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { keptValues } from "./kept";
import { fakeEdgeCache } from "./test-harness";

const env = { COMPOSIO_API_KEY: "ak_test" } as Env;
const HOUR = 60 * 60_000;
const IDS = ["trs_mine", "omb_me"];
const kept = keptValues("thing", HOUR, z.object({ word: z.string() }));

let cache: ReturnType<typeof fakeEdgeCache>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-26T12:00:00Z") });
  cache = fakeEdgeCache();
  vi.stubGlobal("caches", { default: cache });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Puts a body in the cache that this module did not write. */
const plant = (url: string, body: string) => cache.put(url, new Response(body, { headers: { "cache-control": "public, max-age=86400" } }));
const bodyAt = async (url: string) => (await cache.match(url))!.text();

describe("a value kept in the data center's cache", () => {
  it("comes back with the time it was true, under an address that says nothing about its ids", async () => {
    await kept.write(env, IDS, { word: "hello" }, Date.now() - 1_000);
    expect(cache.keys()).toEqual([expect.stringMatching(/^https:\/\/thing\.invalid\/[0-9a-f]{64}$/)]);
    await expect(kept.read(env, IDS)).resolves.toEqual({ at: Date.now() - 1_000, value: { word: "hello" } });
    for (const other of [[], ["trs_mine"], ["omb_me", "trs_mine"], ["trs_mine,omb_me"]]) await expect(kept.read(env, other)).resolves.toBeUndefined();

    await kept.drop(IDS);
    await expect(kept.read(env, IDS)).resolves.toBeUndefined();
  });

  it("is never older than it may be, whatever the cache still holds", async () => {
    await kept.write(env, IDS, { word: "hello" }, Date.now());
    const [url] = cache.keys();
    await plant(url!, await bodyAt(url!));
    vi.setSystemTime(Date.now() + HOUR - 1);
    await expect(kept.read(env, IDS)).resolves.toBeDefined();
    vi.setSystemTime(Date.now() + 1);
    await expect(cache.match(url!)).resolves.toBeDefined();
    await expect(kept.read(env, IDS)).resolves.toBeUndefined();
    vi.setSystemTime(Date.now() - HOUR - 1);
    await expect(kept.read(env, IDS)).resolves.toBeUndefined();
  });

  it("counts only when this Worker wrote it under these ids with this key", async () => {
    await kept.write(env, ["trs_theirs", "omb_them"], { word: "theirs" }, Date.now());
    const theirs = await bodyAt(cache.keys()[0]!);
    await kept.write(env, IDS, { word: "mine" }, Date.now());
    const url = cache.keys()[1]!;
    const mine = await bodyAt(url);
    const entry = mine.slice(43);

    for (const body of ["", "<html>", entry, theirs, mine.slice(0, -1), mine.replace("mine", "evil"), `${theirs.slice(0, 43)}${entry}`]) {
      await plant(url, body);
      await expect(kept.read(env, IDS), body).resolves.toBeUndefined();
    }
    await plant(url, mine);
    await expect(kept.read({ COMPOSIO_API_KEY: "ak_other" } as Env, IDS)).resolves.toBeUndefined();
    await expect(keptValues("thing", HOUR, z.string()).read(env, IDS)).resolves.toBeUndefined();
    await expect(kept.read(env, IDS)).resolves.toMatchObject({ value: { word: "mine" } });
  });

  it("is nothing outside Workers, and when the cache fails or keeps a request waiting", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const everything = async () => [await kept.read(env, IDS), await kept.drop(IDS), await kept.write(env, IDS, { word: "hello" }, Date.now())];
    vi.stubGlobal("caches", undefined);
    await expect(everything()).resolves.toEqual([undefined, undefined, undefined]);
    expect(warn).not.toHaveBeenCalled();

    const broken = async () => { throw new Error("cache down for trs_mine"); };
    vi.stubGlobal("caches", { default: { match: broken, put: broken, delete: broken } });
    await expect(everything()).resolves.toEqual([undefined, undefined, undefined]);
    expect(warn.mock.calls).toEqual([[JSON.stringify({ message: "value not kept in the data center's cache", kind: "thing" })]]);

    vi.useFakeTimers();
    vi.stubGlobal("caches", { default: { match: () => new Promise(() => {}) } });
    const waiting = kept.read(env, IDS);
    await vi.advanceTimersByTimeAsync(299);
    await expect(Promise.race([waiting, "still waiting"])).resolves.toBe("still waiting");
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toBeUndefined();
  });
});
