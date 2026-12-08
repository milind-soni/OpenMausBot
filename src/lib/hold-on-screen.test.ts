// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { holdOnScreen, slackFor } from "./hold-on-screen";

describe("slackFor", () => {
  it("is the stretch of the view that would fall past the end of the content", () => {
    expect(slackFor(1028, 350, 1102)).toBe(276);
    expect(slackFor(120, 350, 1270)).toBe(0);
    expect(slackFor(0, 1410, 1410)).toBe(0);
    expect(slackFor(10.2, 100, 100)).toBe(11);
  });
});

/** A scrolling list whose geometry the test drives: happy-dom lays nothing out. */
function list(contentHeight: number, clientHeight: number, scrollTop: number) {
  const scroller = document.createElement("div");
  scroller.style.overflowY = "auto";
  const header = document.createElement("div");
  scroller.append(header);
  document.body.append(scroller);
  const geometry = { content: contentHeight, top: scrollTop, headerAt: 400 };
  const pad = () => parseFloat(scroller.style.paddingBottom) || 0;
  const max = () => Math.max(0, geometry.content + pad() - clientHeight);
  Object.defineProperty(scroller, "clientHeight", { get: () => clientHeight });
  Object.defineProperty(scroller, "scrollHeight", { get: () => geometry.content + pad() });
  Object.defineProperty(scroller, "scrollTop", {
    get: () => geometry.top,
    set: (value: number) => {
      const next = Math.min(max(), Math.max(0, value));
      const moved = next !== geometry.top;
      geometry.top = next;
      if (moved) scroller.dispatchEvent(new Event("scroll"));
    },
  });
  // The header's offset in the content stays put; its place on screen follows the scroll position.
  const offset = geometry.headerAt + scrollTop;
  header.getBoundingClientRect = () => ({ top: offset - geometry.top } as DOMRect);
  /** Rows below the header go away (negative) or come back; the browser clamps the scroll position. */
  const change = (by: number) => {
    geometry.content += by;
    geometry.top = Math.min(geometry.top, max());
  };
  return { scroller, header, change, pad, geometry };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const observers: Array<() => void> = [];
const resize = () => { for (const resized of observers) resized(); };
beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { observers.push(callback); }
    observe() {}
    disconnect() {}
  });
});

describe("holdOnScreen", () => {
  it("keeps a heading where it was when a collapse near the end would pull the list down, then gives the room back on scroll up", () => {
    const { scroller, header, change, pad } = list(1438, 350, 1028);
    const restore = holdOnScreen(header)!;
    change(-336);
    expect(scroller.scrollTop).toBe(752);
    restore();
    expect(header.getBoundingClientRect().top).toBe(400);
    expect(scroller.scrollTop).toBe(1028);
    expect(pad()).toBe(276);

    resize();
    scroller.scrollTop = 968;
    resize();
    expect(pad()).toBe(216);
    expect(scroller.scrollTop).toBe(968);
    scroller.scrollTop = 600;
    expect(pad()).toBe(0);
    expect(scroller.style.paddingBottom).toBe("");
    expect(scroller.scrollHeight).toBe(1102);
  });

  it("drops the room once the rows come back, keeping the heading in place", () => {
    const { scroller, header, change, pad } = list(1438, 350, 1028);
    const fold = holdOnScreen(header)!;
    change(-336);
    fold();
    const unfold = holdOnScreen(header)!;
    change(336);
    unfold();
    expect(header.getBoundingClientRect().top).toBe(400);
    expect(scroller.scrollTop).toBe(1028);
    expect(pad()).toBe(0);
  });

  it("gives the room back when the list changes size for another reason, such as a search", () => {
    const { scroller, header, change, pad, geometry } = list(1438, 350, 1028);
    const restore = holdOnScreen(header)!;
    change(-336);
    restore();
    resize();
    expect(pad()).toBe(276);

    geometry.content = 160;
    resize();
    expect(pad()).toBe(0);
    expect(scroller.style.paddingBottom).toBe("");
  });

  it("leaves a list with room to spare alone", () => {
    const { scroller, header, change, pad } = list(1438, 350, 120);
    const restore = holdOnScreen(header)!;
    change(-168);
    restore();
    expect(scroller.scrollTop).toBe(120);
    expect(pad()).toBe(0);
  });

  it("does nothing outside a scrolling list", () => {
    const header = document.createElement("div");
    document.body.append(header);
    expect(holdOnScreen(header)).toBeNull();
  });
});
