// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { onRowGrown } from "@/lib/row-growth";
import { fitOpenClass, useFitGutter, useHoldReadingPlace } from "./FitPage";
import { createFitHeights, currentFitLook, fitHeightKey } from "./fit-heights";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("holding the reading place", () => {
  it("tells the transcript by how much the row grew or shrank, and never of its first size", () => {
    const scroller = document.body.appendChild(document.createElement("div"));
    scroller.className = "glass-scroller";
    const grown: Array<[Element, number]> = [];
    const stop = onRowGrown(scroller, (row, by) => grown.push([row, by]));
    const root = createRoot(scroller.appendChild(document.createElement("div")));
    function Row({ height }: { height: number | null }) {
      const row = useRef<HTMLDivElement | null>(null);
      useHoldReadingPlace(row, height);
      return createElement("div", { ref: row, "data-row": "" });
    }
    const render = (height: number | null) => act(() => root.render(createElement(Row, { height })));
    render(null);
    render(400);
    expect(grown).toEqual([]);
    render(500);
    render(500);
    render(450);
    const row = scroller.querySelector("[data-row]");
    expect(grown).toEqual([[row, 100], [row, -50]]);
    stop();
    render(600);
    expect(grown).toHaveLength(2);
    act(() => root.unmount());
    scroller.remove();
  });
});

describe("the button that opens a page", () => {
  it("shows to a mouse over the page, to the keyboard and on touch screens, at a size a finger can hit, with or without a gutter", () => {
    for (const gutter of [true, false]) {
      const classes = fitOpenClass(gutter).split(" ");
      expect(classes).toEqual(expect.arrayContaining(["opacity-0", "group-hover/fit:opacity-100", "focus-visible:opacity-100", "touch:opacity-100", "size-9", "touch:before:absolute", "touch:before:-inset-1"]));
      expect(classes.filter((name) => name.includes("pointer-events"))).toEqual([]);
    }
  });

  it("sits beside the page only when there is room at its own side of the reply, which is the left in a right-to-left language", () => {
    const scroller = document.body.appendChild(document.createElement("div"));
    scroller.className = "glass-scroller";
    const host = scroller.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const measured = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return (this === scroller ? { left: 0, right: 1_000 } : { left: 20, right: 900 }) as DOMRect;
    });
    function Row({ direction }: { direction: "ltr" | "rtl" }) {
      const row = useRef<HTMLDivElement | null>(null);
      return createElement("div", { ref: row, style: { direction }, "data-room": useFitGutter(row, true) });
    }
    for (const [direction, room] of [["ltr", "true"], ["rtl", "false"]] as const) {
      act(() => root.render(createElement(Row, { key: direction, direction })));
      expect(host.querySelector("[data-room]")?.getAttribute("data-room"), direction).toBe(room);
    }
    act(() => root.unmount());
    measured.mockRestore();
    scroller.remove();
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

  it("are kept apart by the theme worn over a skin and by the font it brings", () => {
    const page = document.body.appendChild(document.createElement("div"));
    page.setAttribute("data-skin", "midnight");
    const plain = currentFitLook(page);
    page.setAttribute("data-theme", "forest");
    const themed = currentFitLook(page);
    page.style.setProperty("--font-sans", '"Lora", serif');
    const lettered = currentFitLook(page);
    page.remove();
    expect(new Set([plain, themed, lettered].map((worn) => fitHeightKey("m1:d1:0", 760, worn))).size).toBe(3);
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
