// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppPool, useAppPoolSlot, type AppPool, type AppPoolMember } from "./app-pool";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A member whose teardown finishes when the test says so. */
function member(log: string[], key: string) {
  let finish: () => void = () => {};
  const evict = vi.fn(() => new Promise<void>((resolve) => {
    log.push(`teardown ${key}`);
    finish = () => { log.push(`gone ${key}`); resolve(); };
  }));
  return { member: { evict } satisfies AppPoolMember, finish: () => finish(), evict };
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe("the pool", () => {
  let clock = 0;
  const now = () => clock;
  beforeEach(() => { clock = 1_000; });

  it("grants up to the limit at once", async () => {
    const pool = createAppPool({ limit: 3, now });
    const log: string[] = [];
    const granted = await Promise.all(["a", "b", "c"].map((key) => pool.acquire(key, member(log, key).member)));
    expect(granted).toEqual([true, true, true]);
    expect(pool.live()).toEqual(["a", "b", "c"]);
    expect(log).toEqual([]);
  });

  it("tears down the frame seen least recently, and mounts the fourth only once it is gone", async () => {
    const pool = createAppPool({ limit: 3, now });
    const log: string[] = [];
    const members = Object.fromEntries(["a", "b", "c", "d"].map((key) => [key, member(log, key)]));
    for (const key of ["a", "b", "c"]) {
      pool.seen(key, true);
      await pool.acquire(key, members[key]!.member);
      clock += 10;
    }
    // b left the view first, then a; c is still in view
    pool.seen("b", false); clock += 10;
    pool.seen("a", false); clock += 10;
    let fourth = false;
    pool.seen("d", true);
    const asked = pool.acquire("d", members.d!.member).then((granted) => { fourth = granted; });
    await Promise.resolve();
    expect(log).toEqual(["teardown b"]);
    // still three: b holds its slot until its teardown is done
    expect(pool.live()).toEqual(["a", "b", "c"]);
    expect(fourth).toBe(false);
    members.b!.finish();
    await asked;
    expect(fourth).toBe(true);
    expect(pool.live().sort()).toEqual(["a", "c", "d"]);
    expect(members.a!.evict).not.toHaveBeenCalled();
    expect(members.c!.evict).not.toHaveBeenCalled();
  });

  it("when every frame is in view, gives up the one that came into view first", async () => {
    const pool = createAppPool({ limit: 2, now });
    const log: string[] = [];
    const a = member(log, "a"), b = member(log, "b"), c = member(log, "c");
    pool.seen("a", true); await pool.acquire("a", a.member); clock += 5;
    pool.seen("b", true); await pool.acquire("b", b.member); clock += 5;
    pool.seen("c", true);
    const asked = pool.acquire("c", c.member);
    await Promise.resolve();
    expect(log).toEqual(["teardown a"]);
    a.finish();
    expect(await asked).toBe(true);
    expect(pool.live().sort()).toEqual(["b", "c"]);
  });

  it("that keeps what is in view draws another row in view beside a full screen, and one drawn ahead only once a row leaves", async () => {
    const pool = createAppPool({ limit: 2, now, keepInView: true });
    const log: string[] = [];
    const rows = Object.fromEntries(["a", "b", "c", "ahead"].map((key) => [key, member(log, key)]));
    for (const key of ["a", "b", "c"]) {
      pool.seen(key, true);
      expect(await pool.acquire(key, rows[key]!.member)).toBe(true);
      clock += 5;
    }
    let drawn = false;
    pool.seen("ahead", false);
    void pool.acquire("ahead", rows.ahead!.member).then((granted) => { drawn = granted; });
    await flush();
    expect(log).toEqual([]);
    expect(pool.live()).toEqual(["a", "b", "c"]);
    // One leaves: the pool is back at its size. The next one's slot is free for the row ahead.
    pool.seen("b", false);
    rows.b!.finish();
    await flush();
    expect([pool.live(), drawn]).toEqual([["a", "c"], false]);
    pool.seen("a", false);
    rows.a!.finish();
    await flush();
    expect([pool.live(), drawn]).toEqual([["c", "ahead"], true]);
    expect(log).toEqual(["teardown b", "gone b", "teardown a", "gone a"]);
  });

  it("gives a row that asks again while its frame is being torn down a new frame only once the old one is gone", async () => {
    const pool = createAppPool({ limit: 2, now });
    const log: string[] = [];
    const [a, b, c] = ["a", "b", "c"].map((key) => member(log, key));
    await pool.acquire("a", a!.member); clock += 5;
    await pool.acquire("b", b!.member);
    const withdrawn = pool.acquire("c", c!.member);
    pool.release("c");
    expect(await withdrawn).toBe(false);
    pool.release("b");
    let again = false;
    void pool.acquire("a", a!.member).then((granted) => { again = granted; });
    await flush();
    expect([log, again]).toEqual([["teardown a"], false]);
    a!.finish();
    await flush();
    expect([pool.live(), again]).toEqual([["a"], true]);
  });

  it("frees a slot on release, and a withdrawn request resolves false", async () => {
    const pool = createAppPool({ limit: 1, now });
    const log: string[] = [];
    const a = member(log, "a"), b = member(log, "b");
    await pool.acquire("a", a.member);
    const waiting = pool.acquire("b", b.member);
    await Promise.resolve();
    expect(log).toEqual(["teardown a"]);
    pool.release("b");
    expect(await waiting).toBe(false);
    a.finish();
    await flush();
    expect(pool.live()).toEqual([]);
    expect(await pool.acquire("b", b.member)).toBe(true);
    pool.release("b");
    expect(pool.live()).toEqual([]);
  });

  it("asks a live frame for nothing when it asks again", async () => {
    const pool = createAppPool({ limit: 1, now });
    const log: string[] = [];
    const a = member(log, "a");
    await pool.acquire("a", a.member);
    expect(await pool.acquire("a", a.member)).toBe(true);
    expect(log).toEqual([]);
  });
});

describe("a row's slot", () => {
  let host: HTMLDivElement;
  let root: Root;
  let observers: Array<{ callback: IntersectionObserverCallback; element?: Element; options?: IntersectionObserverInit }>;

  beforeEach(() => {
    observers = [];
    vi.stubGlobal("IntersectionObserver", class {
      readonly entry: { callback: IntersectionObserverCallback; element?: Element; options?: IntersectionObserverInit };
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.entry = { callback, options };
        observers.push(this.entry);
      }
      observe(element: Element) { this.entry.element = element; }
      disconnect() {}
      unobserve() {}
      takeRecords() { return []; }
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function Row({ id, pool, auto, onState, evict, scrollerMarginPx }: { id: string; pool: AppPool; auto: boolean; onState(live: boolean, open: () => void): void; evict(): Promise<void>; scrollerMarginPx?: number }) {
    const target = useRef<HTMLDivElement | null>(null);
    const slot = useAppPoolSlot({ key: id, target, auto, evict, pool, ...(scrollerMarginPx === undefined ? {} : { scrollerMarginPx }) });
    onState(slot.live, slot.open);
    return createElement("div", { ref: target, "data-row": id });
  }

  const intersect = (index: number, visible: boolean) => act(async () => {
    const entry = observers[index]!;
    entry.callback([{ isIntersecting: visible, target: entry.element! } as IntersectionObserverEntry], {} as IntersectionObserver);
    await Promise.resolve();
  });

  it("mounts when the row comes within 300px of the view, and keeps to the budget", async () => {
    const pool = createAppPool({ limit: 2 });
    const states: Record<string, boolean> = {};
    const evicted: string[] = [];
    act(() => root.render(createElement("div", null, ["r1", "r2", "r3"].map((id) => createElement(Row, {
      key: id, id, pool, auto: true,
      onState: (live: boolean) => { states[id] = live; },
      evict: async () => { evicted.push(id); },
    })))));
    expect(observers.map((entry) => entry.options?.rootMargin)).toEqual(["300px 0px", "300px 0px", "300px 0px"]);
    expect(states).toEqual({ r1: false, r2: false, r3: false });
    await intersect(0, true);
    await intersect(1, true);
    expect(states).toEqual({ r1: true, r2: true, r3: false });
    await intersect(0, false);
    await intersect(2, true);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(evicted).toEqual(["r1"]);
    expect(states).toEqual({ r1: false, r2: true, r3: true });
    expect(pool.live().sort()).toEqual(["r2", "r3"]);
  });

  it("a page in the reply watches the transcript's scroller, a screen ahead, so the scroller cannot clip its margin away", () => {
    const pool = createAppPool({ limit: 8 });
    const scroller = document.createElement("div");
    scroller.className = "glass-scroller";
    host.appendChild(scroller);
    const inner = createRoot(scroller);
    act(() => inner.render(createElement(Row, { id: "fit", pool, auto: true, onState: () => {}, evict: async () => {}, scrollerMarginPx: 900 })));
    expect(observers.at(-2)!.options).toEqual({ root: scroller, rootMargin: "900px 0px" });
    expect(observers.at(-1)!.options).toEqual({ root: scroller });
    act(() => inner.unmount());
  });

  it("drawn a screen ahead, a page out of view is the first the pool gives up, before one the person can see", async () => {
    const pool = createAppPool({ limit: 2 });
    const scroller = document.createElement("div");
    scroller.className = "glass-scroller";
    host.appendChild(scroller);
    const inner = createRoot(scroller);
    const evicted: string[] = [];
    const fitRow = (id: string) => createElement(Row, { key: id, id, pool, auto: true, onState: () => {}, evict: async () => { evicted.push(id); }, scrollerMarginPx: 900 });
    act(() => inner.render(createElement("div", null, [fitRow("seen"), fitRow("ahead"), fitRow("next")])));
    // Observers in pairs per row: [ahead band, view].
    const band = (row: number) => 2 * row, view = (row: number) => 2 * row + 1;
    await intersect(view(0), true);
    await intersect(band(0), true);
    await intersect(band(1), true);
    await intersect(view(1), false);
    // Both are drawn; "seen" came first, but it is in view and "ahead" is not.
    expect(pool.live().sort()).toEqual(["ahead", "seen"]);
    await intersect(band(2), true);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(evicted).toEqual(["ahead"]);
    expect(pool.live().sort()).toEqual(["next", "seen"]);
    act(() => inner.unmount());
  });

  it("asks again on its way into view for a frame the pool took back while it was still ahead", async () => {
    const pool = createAppPool({ limit: 2 });
    const scroller = document.createElement("div");
    scroller.className = "glass-scroller";
    host.appendChild(scroller);
    const inner = createRoot(scroller);
    const states: Record<string, boolean> = {};
    const fitRow = (id: string) => createElement(Row, { key: id, id, pool, auto: true, onState: (live: boolean) => { states[id] = live; }, evict: async () => {}, scrollerMarginPx: 900 });
    act(() => inner.render(createElement("div", null, [fitRow("seen"), fitRow("ahead"), fitRow("next")])));
    const band = (row: number) => 2 * row, view = (row: number) => 2 * row + 1;
    const settled = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await intersect(view(0), true);
    await intersect(band(0), true);
    await intersect(band(1), true);
    await intersect(view(1), false);
    await intersect(band(2), true);
    await intersect(view(2), false);
    await settled();
    expect(states).toEqual({ seen: true, ahead: false, next: true });
    // Scrolled to without ever leaving the band ahead of the view.
    await intersect(view(1), true);
    await settled();
    expect(states).toEqual({ seen: true, ahead: true, next: false });
    act(() => inner.unmount());
  });

  it("an older row waits for Open app", async () => {
    const pool = createAppPool({ limit: 3 });
    let live = false;
    let open: () => void = () => {};
    act(() => root.render(createElement(Row, { id: "old", pool, auto: false, onState: (state: boolean, opener: () => void) => { live = state; open = opener; }, evict: async () => {} })));
    await intersect(0, true);
    expect(live).toBe(false);
    await act(async () => { open(); await Promise.resolve(); });
    expect(live).toBe(true);
    expect(pool.live()).toEqual(["old"]);
  });

  it("gives its slot back when the row goes", async () => {
    const pool = createAppPool({ limit: 3 });
    act(() => root.render(createElement(Row, { id: "gone", pool, auto: true, onState: () => {}, evict: async () => {} })));
    await intersect(0, true);
    expect(pool.live()).toEqual(["gone"]);
    act(() => root.render(createElement("div")));
    expect(pool.live()).toEqual([]);
  });
});
