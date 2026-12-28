import type { EffectCallback } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ effect: null as EffectCallback | null, text: "", dispatch: vi.fn() }));
vi.mock("react", () => ({ useEffect: (effect: EffectCallback) => { fixture.effect = effect; } }));
vi.mock("@/state/store-select", async () => (await import("@/testing/plain-store-select")).plainStoreSelect());
vi.mock("@/state/store", () => ({
  api: vi.fn(),
  useStore: () => ({ state: { focusMessage: { threadId: "thread", messageId: "message", matchText: fixture.text, nonce: 1, consumed: false } }, dispatch: fixture.dispatch }),
}));

import { useFocusMessage } from "./focus-message";

let cleanup: (() => void) | undefined;
let ranges: Array<{ start: number; end: number }>;
let highlights: Map<string, unknown>;
let scroller: { parentElement: null; scrollTop: number; scrollHeight: number; clientHeight: number; getBoundingClientRect: () => { top: number }; scrollTo: ReturnType<typeof vi.fn> };
let target: { parentElement: typeof scroller; offsetHeight: number; getBoundingClientRect: () => { top: number }; scrollIntoView: ReturnType<typeof vi.fn>; classList: { add: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }; querySelector: () => unknown; querySelectorAll: () => { item: () => unknown; length: number } };
beforeEach(() => {
  vi.useFakeTimers();
  fixture.dispatch.mockClear();
  ranges = [];
  highlights = new Map();
  const node = { data: "alpha\nbeta a.b", length: 14 };
  scroller = { parentElement: null, scrollTop: 1000, scrollHeight: 4000, clientHeight: 800, getBoundingClientRect: () => ({ top: 100 }), scrollTo: vi.fn() };
  target = { parentElement: scroller, offsetHeight: 40, getBoundingClientRect: () => ({ top: 300 }), scrollIntoView: vi.fn(), classList: { add: vi.fn(), remove: vi.fn() }, querySelector: () => target, querySelectorAll: () => ({ item: () => target, length: 1 }) };
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
  vi.stubGlobal("getComputedStyle", (node: unknown) => ({ overflowY: node === scroller ? "auto" : "visible" }));
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.stubGlobal("CSS", { escape: (value: string) => value, highlights });
  vi.stubGlobal("Highlight", class { constructor(readonly range: unknown) {} });
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("document", {
    querySelector: () => ({ lastElementChild: target }),
    createTreeWalker: () => {
      let available = true;
      return { currentNode: node, nextNode: () => { const result = available; available = false; return result; } };
    },
    createRange: () => {
      const range = { start: -1, end: -1, setStart: (_node: unknown, offset: number) => { range.start = offset; }, setEnd: (_node: unknown, offset: number) => { range.end = offset; } };
      ranges.push(range);
      return range;
    },
  });
});
afterEach(() => { cleanup?.(); cleanup = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

function focus(text: string, onStayed?: () => void) {
  fixture.text = text;
  useFocusMessage("thread", true, undefined, onStayed);
  cleanup = fixture.effect!() as () => void;
}

describe("search match highlighting", () => {
  it("locates a copied message inside the viewed transcript", () => {
    const scoped = { querySelector: vi.fn(() => ({ lastElementChild: target })) };
    fixture.text = "";
    useFocusMessage("thread", true, { current: scoped as unknown as HTMLElement });
    cleanup = fixture.effect!() as () => void;
    expect(scoped.querySelector).toHaveBeenCalledWith('[data-mid="message"]');
    expect(scroller.scrollTo).toHaveBeenCalledOnce();
  });

  it("rings the message it landed on, and nothing where the message has no height of its own", () => {
    focus("");
    expect(target.classList.add).toHaveBeenCalledOnce();
    cleanup?.();
    target.classList.add.mockClear();
    target.offsetHeight = 0;
    focus("");
    expect(target.classList.add).not.toHaveBeenCalled();
    expect(scroller.scrollTo).toHaveBeenCalledTimes(2);
  });

  it("reports a message it reached without scrolling, a found word's own scroll included", () => {
    const stayed = vi.fn();
    focus("", stayed);
    expect(stayed).not.toHaveBeenCalled();
    cleanup?.();
    scroller.scrollHeight = scroller.clientHeight;
    focus("", stayed);
    expect(stayed).toHaveBeenCalledOnce();
    cleanup?.();
    stayed.mockClear();
    focus("a.b", stayed);
    expect(stayed).not.toHaveBeenCalled();
    const box = { top: 480, height: 40 };
    Object.assign(target, { closest: () => ({ scrollTop: 0, getBoundingClientRect: () => ({ top: 100, height: 800 }) }) });
    Object.assign(ranges[0]!, { getBoundingClientRect: () => box });
    const settle = vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0];
    settle(0);
    expect(stayed).toHaveBeenCalledOnce();
    box.top = 900;
    settle(0);
    expect(stayed).toHaveBeenCalledOnce();
  });

  it.each(["", " ", "\t\r\n"])("does not create an empty range for %j", (text) => {
    focus(text);
    expect(ranges).toEqual([]);
    expect(highlights.size).toBe(0);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    // Only the transcript moves: scrollIntoView would also scroll the page and slide the whole app up.
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 820, behavior: "auto" });
    expect(target.scrollIntoView).not.toHaveBeenCalled();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "focusMessageConsumed", nonce: 1 });
  });

  it.each([[" alpha beta ", 0, 10], ["a.b", 11, 14]])("keeps the literal nonempty match %j", (text, start, end) => {
    focus(text as string);
    expect(ranges).toMatchObject([{ start, end }]);
    expect(highlights.has("search-result-text")).toBe(true);
    expect(requestAnimationFrame).toHaveBeenCalledOnce();
  });
});
