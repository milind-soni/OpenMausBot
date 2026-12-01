import { afterEach, describe, expect, it, vi } from "vitest";

import { followBottomGrowth, haltBottomChase } from "./bottom-follow";

function installRafHarness() {
  let now = 1_000;
  let nextId = 1;
  const pending = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    pending.delete(id);
  });
  const step = (dtMs = 16) => {
    now += dtMs;
    const batch = Array.from(pending.entries());
    pending.clear();
    for (const [, cb] of batch) cb(now);
  };
  return { step, count: () => pending.size };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("followBottomGrowth", () => {
  it("scrolls resized content to its new bottom while following", () => {
    const calls: ScrollToOptions[] = [];
    const scroller = {
      scrollHeight: 1_240,
      scrollTo: (options: ScrollToOptions) => calls.push(options),
    };

    expect(followBottomGrowth(scroller, true)).toBe(true);
    expect(calls).toEqual([{ top: 1_240 }]);
  });

  it("falls back to smooth scrollTo when layout metrics are absent", () => {
    const calls: ScrollToOptions[] = [];
    const scroller = {
      scrollHeight: 1_240,
      scrollTo: (options: ScrollToOptions) => calls.push(options),
    };

    expect(followBottomGrowth(scroller, true, true)).toBe(true);
    expect(calls).toEqual([{ top: 1_240, behavior: "smooth" }]);
  });

  it("glides smoothly via rAF chase while streaming and settles at bottom", () => {
    const raf = installRafHarness();
    const scroller = {
      scrollHeight: 1_100,
      clientHeight: 500,
      scrollTop: 500,
      scrollTo: ({ top }: ScrollToOptions = {}) => {
        if (typeof top === "number") scroller.scrollTop = Math.min(top, scroller.scrollHeight - scroller.clientHeight);
      },
    };

    expect(followBottomGrowth(scroller, true, true)).toBe(true);
    raf.step(16);
    expect(scroller.scrollTop).toBeGreaterThan(500);
    expect(scroller.scrollTop).toBeLessThan(600);

    // Additional growth during the chase is picked up seamlessly without restarting.
    scroller.scrollHeight = 1_140;
    expect(followBottomGrowth(scroller, true, true)).toBe(true);
    for (let i = 0; i < 40 && raf.count() > 0; i++) raf.step(16);
    expect(scroller.scrollTop).toBe(640);
    expect(raf.count()).toBe(0);
  });

  it("yields immediately when halted or when the reader scrolls up", () => {
    const raf = installRafHarness();
    const scroller = {
      scrollHeight: 1_100,
      clientHeight: 500,
      scrollTop: 500,
      scrollTo: () => {},
    };

    followBottomGrowth(scroller, true, true);
    raf.step(16);
    const afterFirst = scroller.scrollTop;
    expect(afterFirst).toBeGreaterThan(500);

    // Simulate user pulling upward.
    scroller.scrollTop = afterFirst - 20;
    raf.step(16);
    expect(scroller.scrollTop).toBe(afterFirst - 20);
    expect(raf.count()).toBe(0);

    // Explicit halt stops a fresh chase immediately.
    followBottomGrowth(scroller, true, true);
    expect(raf.count()).toBe(1);
    haltBottomChase(scroller);
    expect(raf.count()).toBe(0);
    const haltedAt = scroller.scrollTop;
    raf.step(16);
    expect(scroller.scrollTop).toBe(haltedAt);
  });

  it("preserves scrollback when bottom-follow is detached", () => {
    const calls: ScrollToOptions[] = [];
    const scroller = {
      scrollHeight: 1_240,
      scrollTo: (options: ScrollToOptions) => calls.push(options),
    };

    expect(followBottomGrowth(scroller, false)).toBe(false);
    expect(calls).toEqual([]);
  });
});
