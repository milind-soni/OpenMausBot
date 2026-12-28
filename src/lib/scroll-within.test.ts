import { afterEach, describe, expect, it, vi } from "vitest";
import { scrollToCenter } from "./scroll-within";

afterEach(() => { vi.unstubAllGlobals(); });

function setup(padding: { scrollPaddingTop?: string; scrollPaddingBottom?: string } = {}) {
  const scroller = { parentElement: null, scrollTop: 1000, scrollHeight: 4000, clientHeight: 800, getBoundingClientRect: () => ({ top: 100 }), scrollTo: vi.fn() };
  const target = { parentElement: scroller, offsetHeight: 40, getBoundingClientRect: () => ({ top: 300 }), scrollIntoView: vi.fn() };
  vi.stubGlobal("getComputedStyle", (node: unknown) => (node === scroller ? { overflowY: "auto", ...padding } : { overflowY: "visible" }));
  const again = () => scrollToCenter(target as unknown as HTMLElement, "smooth");
  return { scroller, target, moved: again(), again };
}

describe("scrollToCenter", () => {
  it("moves only the nearest scroller, never the page", () => {
    const { scroller, target } = setup();
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 820, behavior: "smooth" });
    expect(target.scrollIntoView).not.toHaveBeenCalled();
  });

  it("centres in the room the scroll-padding leaves above the docked composer", () => {
    const { scroller } = setup({ scrollPaddingTop: "auto", scrollPaddingBottom: "160px" });
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 900, behavior: "smooth" });
  });

  it("says whether anything moves: not at the end already, and not in a list that fits", () => {
    const { scroller, target, moved, again } = setup();
    expect(moved).toBe(true);
    scroller.scrollTo.mockClear();
    scroller.scrollTop = 3200;
    target.getBoundingClientRect = () => ({ top: 860 });
    expect(again()).toBe(false);
    scroller.scrollHeight = 800;
    expect(again()).toBe(false);
    expect(scroller.scrollTo).not.toHaveBeenCalled();
  });
});
