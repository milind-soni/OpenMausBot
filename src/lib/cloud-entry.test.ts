import { afterEach, expect, it, vi } from "vitest";
import { track } from "./analytics";
import { cloudEntry } from "./cloud-entry";

vi.mock("./analytics", () => ({ track: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("counts a visible offer once and ignores callbacks after unmount", () => {
  let notify: (ratio: number) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
      notify = ratio => callback([{ isIntersecting: ratio > 0, intersectionRatio: ratio }]);
    }
    observe() {}
    disconnect() {}
  });
  const element = {} as HTMLElement;
  cloudEntry.pages(element);
  notify!(0.2);
  expect(track).not.toHaveBeenCalled();
  notify!(0.5);
  notify!(1);
  const cleanup = cloudEntry.routines(element);
  cleanup?.();
  notify!(1);
  expect(track).toHaveBeenCalledExactlyOnceWith("cloud_entry_shown", { source: "app_pages" });
});
