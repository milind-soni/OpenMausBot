// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { fitOpenClass, useHoldReadingPlace } from "./FitPage";
import { createFitHeights, fitHeightKey } from "./fit-heights";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 760, width: 760, height, x: 0, y: top, toJSON() {} }) as DOMRect;

/** A transcript scrolled to 1000 of 5000, its view 0..800 on screen, with one row whose top sits at `top`. */
function transcript(top: number) {
  const scroller = document.createElement("div");
  scroller.className = "glass-scroller";
  document.body.appendChild(scroller);
  Object.defineProperties(scroller, { scrollHeight: { value: 5000 }, clientHeight: { value: 800 } });
  scroller.scrollTop = 1000;
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0, 800));
  const host = document.createElement("div");
  scroller.appendChild(host);
  const root = createRoot(host);
  let rowHeight = 0;
  function Row({ height }: { height: number | null }) {
    const row = useRef<HTMLDivElement | null>(null);
    useHoldReadingPlace(row, height);
    return createElement("div", { ref: (el: HTMLDivElement | null) => {
      row.current = el;
      if (el) el.getBoundingClientRect = () => rect(top, rowHeight);
    } });
  }
  const render = (height: number | null) => act(() => { rowHeight = height ?? 0; root.render(createElement(Row, { height })); });
  return { scroller, render, done: () => { act(() => root.unmount()); scroller.remove(); } };
}

describe("holding the reading place", () => {
  it("moves the transcript by a row's growth only when the row was wholly above the view before it grew", () => {
    // Ended at -200 before it grew by 300: wholly above, so what is read moves down by 300 unless the transcript follows.
    const above = transcript(-300);
    above.render(100);
    above.render(400);
    expect(above.scroller.scrollTop).toBe(1300);
    above.done();
    // Reaches into the view: the person may be reading it, so it grows downward where it is.
    const straddling = transcript(-50);
    straddling.render(100);
    straddling.render(400);
    expect(straddling.scroller.scrollTop).toBe(1000);
    straddling.done();
  });

  it("holds nothing until the row's size is settled (its width read), so the first size is never a change", () => {
    const above = transcript(-900);
    above.render(null);
    above.render(400);
    expect(above.scroller.scrollTop).toBe(1000);
    above.render(500);
    expect(above.scroller.scrollTop).toBe(1100);
    above.done();
  });
});

describe("the open button over a page with no gutter", () => {
  it("is shown and can be tapped on a touch screen, and stays for the keyboard elsewhere", () => {
    expect(fitOpenClass(false)).toContain("pointer-coarse:opacity-100");
    expect(fitOpenClass(false)).toContain("pointer-coarse:pointer-events-auto");
    expect(fitOpenClass(false)).toContain("focus-visible:pointer-events-auto");
    expect(fitOpenClass(false)).toContain("h-9 w-9");
  });
});

describe("the heights a page said in this browser", () => {
  const look = { theme: "stock:dark", fontPx: 16 };
  const memory = () => {
    let saved: string | null = null;
    return { getItem: vi.fn(() => saved), setItem: vi.fn((_key: string, value: string) => { saved = value; }) };
  };

  it("hold for one document at one width, theme and text size", () => {
    const heights = createFitHeights({ storage: () => null });
    heights.set(fitHeightKey("m1:d1:0", 760, look), 240);
    expect(heights.get(fitHeightKey("m1:d1:0", 760, look))).toBe(240);
    expect(heights.get(fitHeightKey("m1:d1:0", 759, look))).toBeUndefined();
    expect(heights.get(fitHeightKey("m1:d1:0", 760, { ...look, theme: "stock:light" }))).toBeUndefined();
    expect(heights.get(fitHeightKey("m1:d1:0", 760, { ...look, fontPx: 18 }))).toBeUndefined();
    expect(heights.get(fitHeightKey("m1:d2:1", 760, look))).toBeUndefined();
  });

  it("survive a reload through this browser's storage, keep the most recently used, and live on in memory when storage refuses", async () => {
    const store = memory();
    const first = createFitHeights({ storage: () => store, kept: 2, saveDelayMs: 0 });
    first.set("a", 100);
    first.set("b", 200);
    first.get("a");
    first.set("c", 300);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const reloaded = createFitHeights({ storage: () => store, kept: 2 });
    expect(reloaded.get("a")).toBe(100);
    expect(reloaded.get("b")).toBeUndefined();
    expect(reloaded.get("c")).toBe(300);
    const refusing = createFitHeights({ storage: () => ({ getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } }), saveDelayMs: 0 });
    refusing.set("a", 120);
    expect(refusing.get("a")).toBe(120);
  });

  it("take no nonsense: nothing at 0, past the frame's limit, or from a damaged store", () => {
    const store = memory();
    store.setItem("omb.fitHeights.v1", "[[\"a\",-4],[\"b\",\"x\"],[\"c\",90000],[\"d\",50]]");
    const heights = createFitHeights({ storage: () => store });
    expect([heights.get("a"), heights.get("b"), heights.get("c"), heights.get("d")]).toEqual([undefined, undefined, undefined, 50]);
    heights.set("e", 0);
    heights.set("f", 30_000);
    expect([heights.get("e"), heights.get("f")]).toEqual([undefined, undefined]);
  });
});
