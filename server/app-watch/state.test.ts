import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createWatchState, seenKey, type WatchData } from "./state.ts";
import type { Followed, Watch } from "./types.ts";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const empty: WatchData = { version: 1, watches: [], followed: [], items: [], checks: [], cards: [], offers: [], sent: [], botSent: [], lost: [], seen: [], gone: [], arriving: [], took: [], counts: {} };
const watch = (id: string, more: Partial<Watch> = {}): Watch => ({ id, botId: "a", threadId: "a1", app: "gmail", accountId: "ca_1", state: "on", rules: [], ...more });
const followed = (id: string, more: Partial<Followed> = {}): Followed => ({ id, botId: "a", threadId: "a1", app: "gmail", accountId: "ca_1", subjectId: id, to: ["ana@x.com"], title: "Offer", startedAt: NOW, ...more });

const item = (itemId: string, more: Partial<{ app: string; accountId: string }> = {}) => ({ app: "gmail", accountId: "ca_1", itemId, ...more });

describe("watch state", () => {
  let dir: string;
  let file: string;
  const open = () => createWatchState(file, () => NOW);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "app-watch-"));
    file = join(dir, "app-watch.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("survives a restart", () => {
    const state = open();
    expect(state.get()).toEqual(empty);
    state.set({ ...empty, watches: [watch("w1")], followed: [followed("f1")] });
    state.set({ ...state.get(), seen: [seenKey(item("m1"))] });
    state.count("a", "decide", "2026-12-28");
    const again = open();
    expect(again.get()).toEqual({ ...empty, watches: [watch("w1")], followed: [followed("f1")], seen: [seenKey(item("m1"))], counts: { a: { day: "2026-12-28", decide: 1, write: 0 } } });
    expect(again.seen(item("m1"))).toBe(true);
    expect(again.seen(item("m2"))).toBe(false);
  });

  it("opens a file from before offers had a list of their own: such a watch is off", () => {
    writeFileSync(file, JSON.stringify({ ...empty, watches: [{ ...watch("w1"), state: "offered" }, watch("w2")] }));
    expect(open().get().watches).toEqual([watch("w1", { state: "stopped" }), watch("w2")]);
  });

  it("keeps what waits, how far each account was checked and an unfinished delivery over a restart", () => {
    const more: Partial<WatchData> = {
      items: [{ happening: { eventId: "e1", app: "gmail", accountId: "ca_1", itemId: "m1", subjectId: "t1", from: "Ana", title: "Offer", preview: "Hi", at: NOW, bulk: false }, stage: "held", since: NOW, due: NOW + DAY, tries: 1, failedAt: NOW, busy: true }],
      checks: [{ app: "gmail", accountId: "ca_1", began: 1, good: 2, page: { until: 3, startedAt: 4 } }],
      sending: { id: "d1", botId: "b1", threadId: "a1", title: "T", urgent: true, items: ["k"], answered: ["f1"], offered: ["f2"] },
    };
    open().set({ ...empty, ...more });
    expect(open().get()).toEqual({ ...empty, ...more });
  });

  it("keeps an unreadable file aside instead of overwriting it", () => {
    writeFileSync(file, "{broken");
    const state = open();
    expect(state.get()).toEqual(empty);
    state.set({ ...state.get(), seen: ["m1"] });
    const aside = readdirSync(dir).filter((name) => name !== "app-watch.json");
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, aside[0]!), "utf8")).toBe("{broken");
  });

  it("keeps one unreadable copy at most, and never logs what is in it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(file, "Offer for Dana");
    open();
    writeFileSync(file, "Van price");
    open();
    const aside = readdirSync(dir);
    expect(aside.map((name) => readFileSync(join(dir, name), "utf8"))).toEqual(["Van price"]);
    expect(warn.mock.calls.join()).toContain("SyntaxError");
    expect(warn.mock.calls.join()).not.toMatch(/Offer|Dana|Van/);
    warn.mockRestore();
  });

  it("keeps the newest thousand emails bots sent, for 30 days", () => {
    const state = open();
    state.set({ ...empty, botSent: [{ key: "old", at: NOW - 31 * DAY }, ...Array.from({ length: 1_001 }, (_, i) => ({ key: `m${i}`, at: NOW }))] });
    expect([state.get().botSent.length, state.get().botSent[0]!.key]).toEqual([1_000, "m1"]);
  });

  it("keeps a file that has a field from a newer version", () => {
    writeFileSync(file, JSON.stringify({ ...empty, watches: [{ ...watch("w1"), pace: "slow" }], later: {} }));
    expect(open().get().watches).toEqual([watch("w1")]);
    expect(readdirSync(dir)).toEqual(["app-watch.json"]);
  });

  it("drops the rows of a deleted bot or chat", () => {
    const state = open();
    state.set({
      ...empty,
      watches: [watch("w1"), watch("w2", { botId: "b", threadId: "b1", accountId: "ca_2" })],
      followed: [followed("f1"), followed("f2", { botId: "b", threadId: "b1" }), followed("f3", { botId: "b", threadId: "b2" })],
    });
    state.count("a", "write", "2026-12-28");
    state.forgetBot("a");
    expect(state.get().watches.map((row) => row.id)).toEqual(["w2"]);
    expect(state.get().followed.map((row) => row.id)).toEqual(["f2", "f3"]);
    expect(state.get().counts).toEqual({});
    state.forgetThread("b1");
    // A watch goes on in another chat.
    expect(state.get().watches.map((row) => row.id)).toEqual(["w2"]);
    expect(state.get().followed.map((row) => row.id)).toEqual(["f3"]);
  });

  it("holds 2,000 message ids", () => {
    const state = open();
    state.set({ ...empty, seen: Array.from({ length: 2001 }, (_, index) => seenKey(item(`m${index}`))) });
    expect(state.get().seen).toHaveLength(2000);
    expect(state.seen(item("m1"))).toBe(true);
    expect(state.seen(item("m0"))).toBe(false);
  });

  it("asking whether an item was seen does not mark it, and apps have their own ids; an account that is connected again does not", () => {
    const state = open();
    expect(state.seen(item("1"))).toBe(false);
    expect(state.seen(item("1"))).toBe(false);
    state.set({ ...empty, seen: [seenKey(item("1"))] });
    expect(state.seen(item("1"))).toBe(true);
    expect(state.seen(item("1", { app: "github" }))).toBe(false);
    expect(state.seen(item("1", { accountId: "ca_2" }))).toBe(true);
  });

  it("a failed write throws and leaves memory as the file is", () => {
    const state = open();
    state.set({ ...empty, watches: [watch("w1")] });
    rmSync(dir, { recursive: true });
    expect(() => state.set({ ...state.get(), seen: [seenKey(item("m1"))] })).toThrow();
    expect(() => state.count("a", "decide", "2026-12-28")).toThrow();
    expect(state.get()).toEqual({ ...empty, watches: [watch("w1")] });
    expect(state.seen(item("m1"))).toBe(false);
    mkdirSync(dir);
    state.set({ ...state.get(), seen: [seenKey(item("m1"))] });
    expect(open().seen(item("m1"))).toBe(true);
  });

  it("counts per bot, kind and day", () => {
    const state = open();
    expect(state.count("a", "decide", "2026-12-28")).toBe(1);
    expect(state.count("a", "decide", "2026-12-28")).toBe(2);
    expect(state.count("a", "write", "2026-12-28")).toBe(1);
    expect(state.count("b", "decide", "2026-12-28")).toBe(1);
    expect(state.count("a", "decide", "2026-12-29")).toBe(1);
  });

  it("one bot per account", () => {
    const state = open();
    expect(state.set({ ...empty, watches: [watch("w1")] })).toBeUndefined();
    const second = watch("w2", { botId: "b", threadId: "b1" });
    expect(state.set({ ...empty, watches: [watch("w1"), second] })).toBe("a");
    expect(state.set({ ...empty, watches: [second, watch("w1")] })).toBe("a");
    expect(state.get().watches).toEqual([watch("w1")]);
    expect(state.set({ ...empty, watches: [watch("w1", { state: "stopped" }), second] })).toBeUndefined();
    expect(state.set({ ...empty, watches: [watch("w1"), watch("w3", { botId: "b", accountId: "ca_2" })] })).toBeUndefined();
  });

  it("closes a conversation after 30 days", () => {
    const state = open();
    state.set({ ...empty, followed: [followed("old", { startedAt: NOW - 30 * DAY - 1 }), followed("new", { startedAt: NOW - 29 * DAY })] });
    expect(state.get().followed.map((row) => row.id)).toEqual(["new"]);
  });

  it("keeps at most 200 open conversations per account, closing answered ones first, then the oldest", () => {
    const state = open();
    const many = Array.from({ length: 200 }, (_, index) => followed(`f${index}`, { botId: index % 2 ? "a" : "b", startedAt: NOW - 1000 + index }));
    many[5]!.answeredAt = NOW;
    const other = followed("other", { accountId: "ca_2", startedAt: NOW - 2000 });
    const closed = () => state.get().followed.filter((row) => row.closed).map((row) => row.id);
    state.set({ ...empty, followed: [...many, other] });
    expect(closed()).toEqual([]);
    state.set({ ...state.get(), followed: [...state.get().followed, followed("g1")] });
    expect(closed()).toEqual(["f5"]);
    state.set({ ...state.get(), followed: [...state.get().followed, followed("g2")] });
    expect(closed()).toEqual(["f0", "f5"]);
  });
});
